import assert from 'node:assert/strict';
import test from 'node:test';
import { fromLocalMeters, LocalPosition, toLocalMeters } from '../src/core/LocalPosition.js';
import { GPSManager } from '../src/core/GPSManager.js';
import { HoverAssistant } from '../src/core/HoverAssistant.js';
import { ForwardHistory, PILOT_FORWARD_OFFSET_M } from '../src/core/AircraftGeometry.js';

const origin = { latitude: 50, longitude: 14, timestamp: 1000, accuracy: 5 };
const fix = (east, north, timestamp) => ({
    ...origin, ...fromLocalMeters(origin, east, north), timestamp
});

test('a five-metre GPS jump makes only a bounded position correction', () => {
    const position = new LocalPosition();
    position.correct(origin, true);
    const measured = position.correct(fix(5, 0, 2000), true);
    assert.ok(Math.abs(measured.east - 5) < 1e-6);
    assert.ok(position.east > 0 && position.east <= 0.6);
    const before = position.getPosition();
    assert.equal(position.correct(fix(-50, 0, 1999), true), null);
    assert.equal(position.correct({ ...origin, latitude: NaN }, true), null);
    assert.deepEqual(position.getPosition(), before);
});

test('a current velocity predicts position between fixes without integrating across gaps', () => {
    const position = new LocalPosition();
    position.correct(origin, true);
    const trend = { east: 1, north: -2, active: true, quality: 'good' };
    for (let t = 0; t <= 1000; t += 20) position.predict(trend, t);
    position.predict(trend, 6000);
    position.predict({ ...trend, quality: 'uncertain' }, 6020);
    assert.ok(Math.abs(position.east - 1) < 1e-8);
    assert.ok(Math.abs(position.north + 2) < 1e-8);
    const offset = toLocalMeters(origin, position.getPosition());
    assert.ok(Math.abs(offset.east - 1) < 1e-6 && Math.abs(offset.north + 2) < 1e-6);
});

test('local coordinates cross the 180-degree meridian at metre scale', () => {
    const nearDateLine = { latitude: -30, longitude: 179.99999 };
    const result = fromLocalMeters(nearDateLine, 10, 3);
    assert.ok(result.longitude < -179);
    const offset = toLocalMeters(nearDateLine, result);
    assert.ok(Math.abs(offset.east - 10) < 1e-6 && Math.abs(offset.north - 3) < 1e-6);
});

test('bearing to the mark subtracts the fixed east declination and wraps through north', () => {
    const app = Object.create(HoverAssistant.prototype);
    const current = { latitude: 0, longitude: 0 };
    for (const [latitude, longitude, magnetic] of [[0.001, 0, 354.5], [0, 0.001, 84.5], [0, -0.001, 264.5]]) {
        assert.equal(app.calculateBearing(current, { latitude, longitude }), magnetic);
    }
});

test('mark refreshes a stale fix without silently moving the reference to a later time', async () => {
    const app = Object.create(HoverAssistant.prototype);
    app.position = new LocalPosition();
    app.position.correct({ ...origin, timestamp: Date.now() - 15000 }, false);
    app.gpsManager = { isActive: () => true,
        getCurrentPosition: async () => fix(0, 0, Date.now()) };
    app.displayManager = { setMarkedPosition() {}, updatePosition() {} };
    app.uiManager = { disableMarkButton() {}, enableMarkButton() {}, updateButtonText() {},
        updateGPSStatus() {}, updateCoordinates() {} };
    await app.onMarkPosition();
    assert.equal(app.markedPosition, undefined);
    assert.equal(app.needsFix, false);
    await app.onMarkPosition();
    assert.ok(app.markedPosition && Date.now() - app.markedPosition.timestamp < 1000);
});

test('the most recent pilot entry anchors the next attitude and survives a brief interruption', () => {
    const app = Object.assign(Object.create(HoverAssistant.prototype), {
        motionLive: true, measuredHeading: null, pendingHeading: null, headingOffset: null,
        horizontal: { updatePosition() {}, startInFlight() {} }, vertical: { startInFlight() {} },
        position: new LocalPosition(), displayManager: { setInFlightFrame() {} }
    });
    app.setAircraftHeading(270);
    app.setAircraftHeading(350);
    app.onSensorHeading(113);
    assert.equal(app.indicatedHeading(), 350);
    app.onSensorHeading(133);
    assert.equal(app.indicatedHeading(), 10);
    app.onSensorHeading(null);
    assert.equal(app.indicatedHeading(), null);
    app.onSensorHeading(130);
    assert.equal(app.indicatedHeading(), 7);
    app.onSensorHeading(null, true);
    app.onSensorHeading(0);
    assert.equal(app.indicatedHeading(), null, 'A new sensor coordinate system needs a new HDG');
    app.setAircraftHeading(360);
    app.onSensorHeading(359);
    assert.equal(app.indicatedHeading(), 359);
});

function aircraft(t) {
    let time = 50000;
    t.mock.method(performance, 'now', () => time);
    t.mock.method(Date, 'now', () => performance.timeOrigin + time);
    const poses = new ForwardHistory();
    const trend = { east: 0, north: 1, active: true, quality: 'good', calibration: 'calibrated' };
    const app = Object.assign(Object.create(HoverAssistant.prototype), {
        motionLive: true, measuredHeading: null, pendingHeading: null, headingOffset: null, biasApplied: true,
        motion: { forwardAt: stamp => poses.at(stamp), stop() {} },
        horizontal: { updateMotion: () => trend, getState: () => trend, reset() {}, updatePosition(p) { this.anchor = p; } },
        vertical: { updateMotion: () => trend, reset() {}, stopPressure() {} }, position: new LocalPosition(),
        displayManager: { setInFlightFrame() {}, setMotionTrend() {}, setMarkedPosition() {}, updatePosition() {} },
        uiManager: { updateGPSStatus(s, a, ref) { this.reference = ref; }, enableMarkButton() {},
            resetCoordinates() { this.distance = null; }, updateCoordinates(d) { this.distance = d; } }
    });
    return { app, later(ms = 100) { time += ms; },
        pose(yaw, pitch = 0) {
            const y = yaw * Math.PI / 180, p = pitch * Math.PI / 180;
            poses.add(time, { east: Math.sin(y) * Math.cos(p), north: Math.cos(y) * Math.cos(p), up: Math.sin(p) });
            app.onSensorHeading(yaw, false, time);
            return Date.now();
        },
        gps(east, north, stamp = Date.now(), altitude = 100) {
            app.onPositionUpdate({ ...fix(east, north, stamp), altitude });
        }
    };
}

test('magnetic alignment rotates CG predictions and GPS velocity constraints into the correct axes', t => {
    const sim = aircraft(t), { app } = sim;
    sim.pose(0);
    app.setAircraftHeading(84.5); // 90° true
    sim.gps(4, 0);
    app.onMotionSample({ timestamp: performance.now() });
    sim.later();
    app.onMotionSample({ timestamp: performance.now() });
    assert.ok(Math.abs(app.cgPosition.east - 0.1) < 1e-8 && Math.abs(app.cgPosition.north) < 1e-8);
    assert.equal(app.position.east, 0);
    sim.pose(0);
    sim.gps(8, 0);
    assert.ok(Math.abs(app.horizontal.anchor.east) < 1e-6 && Math.abs(app.horizontal.anchor.north - 4) < 1e-6);
    sim.later();
    app.setAircraftHeading(174.5); // 180° true
    assert.deepEqual(app.horizontal.anchor, {});
    sim.pose(0);
    sim.gps(0, -4);
    app.onMotionSample({ timestamp: performance.now() });
    sim.later();
    app.onMotionSample({ timestamp: performance.now() });
    assert.ok(Math.abs(app.cgPosition.north + 0.1) < 1e-8);
    app.onSensorHeading(null);
    const after = app.cgPosition.getPosition();
    app.onMotionSample({ timestamp: performance.now() });
    sim.later();
    app.onMotionSample({ timestamp: performance.now() });
    assert.deepEqual(app.cgPosition.getPosition(), after);
});

test('a CG mark stays fixed during yaw, pitch and roll, including GPS delivered after another attitude', async t => {
    const sim = aircraft(t), { app } = sim, arm = PILOT_FORWARD_OFFSET_M;
    sim.pose(0);
    app.setAircraftHeading(354.5); // True north
    sim.gps(0, arm);
    await app.onMarkPosition();
    assert.equal(app.markedPosition.reference, 'cg');
    sim.later();
    const turned = sim.pose(90);
    sim.later();
    sim.pose(90, 60);
    sim.gps(arm, 0, turned);
    assert.ok(app.uiManager.distance < 1e-5);
    sim.gps(arm / 2, 0, Date.now(), 100 + arm * Math.sin(Math.PI / 3));
    assert.ok(app.uiManager.distance < 1e-5);
    assert.ok(Math.abs(app.currentPosition.altitude - 100) < 1e-8);
    sim.later();
    sim.pose(90, 60); // A pure roll about the longitudinal lever arm preserves its world projection.
    sim.gps(arm / 2, 0, Date.now(), 100 + arm * Math.sin(Math.PI / 3));
    assert.ok(app.uiManager.distance < 1e-5);
    assert.equal(app.uiManager.reference, 'CG');
});

test('phone and CG marks preserve their physical point across unavailable attitude and changes of alignment', async t => {
    const sim = aircraft(t), { app } = sim;
    sim.pose(0);
    sim.gps(0, 4);
    await app.onMarkPosition();
    assert.equal(app.markedPosition.reference, 'phone');
    sim.later();
    app.setAircraftHeading(354.5);
    sim.pose(90);
    sim.gps(4, 0);
    assert.equal(app.uiManager.reference, 'tablet');
    assert.ok(app.uiManager.distance > 0.01);
    await app.onMarkPosition();
    assert.equal(app.uiManager.reference, 'CG');
    const mark = app.markedPosition;
    sim.later();
    const previous = sim.pose(90);
    sim.later();
    app.setAircraftHeading(174.5);
    // This older fix still belongs to the alignment active when GPS sampled it.
    sim.gps(4, 0, previous);
    assert.ok(Math.hypot(...Object.values(toLocalMeters(origin, app.cgPosition.getPosition()))) < 1e-5);
    assert.equal(app.uiManager.reference, 'CG unavailable');
    sim.pose(90);
    sim.gps(0, -4);
    assert.equal(app.uiManager.reference, 'CG');
    assert.ok(app.uiManager.distance < 1e-5);
    sim.later(1000); // No attitude near the new GPS fix.
    sim.gps(0, -4);
    assert.equal(app.uiManager.reference, 'CG unavailable');
    assert.equal(app.uiManager.distance, null);
    assert.equal(app.markedPosition, mark);
    sim.later();
    sim.pose(90);
    sim.gps(3, -4);
    assert.ok(Math.abs(app.uiManager.distance - 3) < 0.02);
    app.stopMotion('Motion off');
    assert.equal(app.uiManager.reference, 'CG unavailable');
    assert.equal(app.uiManager.distance, null);
    app.setAircraftHeading(270);
    assert.equal(app.currentPosition, null, 'CG compensation also requires tablet attitude');
    sim.later();
    sim.pose(90);
    sim.gps(3, -4);
    assert.equal(app.currentPosition, null);
    await app.onMarkPosition();
    assert.equal(app.markedPosition.reference, 'phone');
    assert.equal(app.uiManager.reference, 'tablet');
});

test('first fix is delivered and a paused permission request cannot create a late watcher', async () => {
    const gps = new GPSManager();
    const first = { coords: origin, timestamp: 1000 };
    let respond, watchCount = 0, stopCount = 0, watchCallback;
    const restore = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { geolocation: {
        getCurrentPosition(success) { respond = success; },
        watchPosition(success) { watchCallback = success; return ++watchCount; },
        clearWatch() { stopCount++; }
    } } });
    const positions = [];
    gps.addEventListener('position', event => positions.push(event.detail.timestamp));
    try {
        const interrupted = gps.start();
        gps.stop();
        respond(first);
        await interrupted;
        assert.equal(watchCount, 0);
        const resumed = gps.start();
        respond(first);
        await resumed;
        assert.deepEqual(positions, [1000]);
        assert.equal(watchCount, 1);
        gps.stop();
        watchCallback({ ...first, timestamp: 2000 });
        assert.deepEqual(positions, [1000]);
        assert.equal(stopCount, 1);
    } finally {
        if (restore) Object.defineProperty(globalThis, 'navigator', restore);
        else delete globalThis.navigator;
    }
});
