import assert from 'node:assert/strict';
import test from 'node:test';
import { fromLocalMeters, LocalPosition, toLocalMeters } from '../src/core/LocalPosition.js';
import { GPSManager } from '../src/core/GPSManager.js';
import { HoverAssistant } from '../src/core/HoverAssistant.js';
import { DisplayManager } from '../src/core/DisplayManager.js';
import { GPSVelocityTracker, HorizontalVelocity } from '../src/core/HorizontalVelocity.js';
import { VerticalTrend } from '../src/core/VerticalTrend.js';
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
    app.vertical = new VerticalTrend();
    app.gpsVelocity = new GPSVelocityTracker();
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
        mode: 'hybrid', velocity: new HorizontalVelocity(), gpsVelocity: new GPSVelocityTracker(),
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

function session(t) {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    t.mock.method(Date, 'now', () => performance.timeOrigin + time);
    t.mock.method(HoverAssistant.prototype, 'init', () => {});
    globalThis.document = { hidden: false };
    globalThis.window = Object.assign(new EventTarget(), {
        isSecureContext: true, performance, DeviceOrientationEvent: {}, DeviceMotionEvent: {},
        setInterval() {}, clearInterval() {}
    });
    t.after(() => { delete globalThis.window; delete globalThis.document; });
    const app = new HoverAssistant(), writes = [];
    app.gpsManager = new GPSManager();
    const gpsStart = t.mock.method(app.gpsManager, 'start', async function () {
        this.isTracking = true;
    });
    app.settingsManager = { addEventListener() {}, updateSetting: (...args) => writes.push(args) };
    app.themeManager = { addEventListener() {} };
    app.displayManager = { setInFlightFrame() {}, setMotionTrend(trend) { this.trend = trend; }, updatePosition() {} };
    app.uiManager = {
        isInitialized: true, addEventListener() {}, resetCoordinates() {}, updateButtonText() {},
        disableMarkButton() {}, enableMarkButton() {}, updateGPSStatus(status) { this.gps = status; },
        updateMenu(mode, tracking) { this.menu = { mode, tracking }; },
        updateHeading(heading, offset, compassReady) { this.hdg = { heading, offset, compassReady }; },
        showTrends(h, v, status) { this.status = status; this.horizontal = h; this.vertical = v; }
    };
    app.setupEventListeners();
    const pose = (alpha, magnetic) => app.motion.handleOrientation({
        timeStamp: time, alpha, beta: 0, gamma: 0, webkitCompassHeading: magnetic, webkitCompassAccuracy: 5
    });
    return { app, writes, pose, gpsStart, advance(ms) { time += ms; } };
}

test('GPS is the default and keeps the reported speed and track through one position jump and HDG change', async t => {
    const { app, advance, pose, gpsStart } = session(t);
    assert.equal(app.mode, 'gps');
    await app.startSession();
    assert.equal(gpsStart.mock.callCount(), 1);
    assert.deepEqual(app.uiManager.menu, { mode: 'gps', tracking: true });
    pose(0, 0);
    const report = (east, speed, heading) => {
        advance(1000);
        app.gpsManager.emit('position', { ...fix(east, 0, Date.now()), speed, heading });
        app.refresh();
        return app.displayManager.trend;
    };
    const first = report(0, 1.2, 90);
    assert.equal(first.speed, 1.2);
    assert.ok(first.active && Math.abs(first.east - 1.2) < 1e-8 && Math.abs(first.north) < 1e-8);
    app.setAircraftHeading(30);
    assert.deepEqual(app.uiManager.hdg, { heading: 30, offset: 30, compassReady: true });
    const next = report(-10, 1.2, 90);
    assert.equal(next.east, first.east);
    assert.equal(app.uiManager.horizontal.speed, 1.2);
    assert.equal(report(-10, 0.7, null).active, false);
    assert.equal(app.uiManager.horizontal.speed, 0.7);
    assert.equal(report(-8, 0, null).speed, 0);
    assert.ok(!report(8, null, null)?.active);
    assert.ok(!Number.isFinite(app.uiManager.horizontal?.speed), 'unavailable speed must not read as zero');
    assert.equal(report(8, 1, 0).north, 1);
    advance(3100);
    app.refresh();
    assert.ok(!app.displayManager.trend?.active);
    assert.ok(!Number.isFinite(app.uiManager.horizontal?.speed));
});

for (const mode of ['gps', 'hybrid']) {
    test(`${mode} arrow follows sideways and backward travel when the reported track stays forward`, async t => {
        const { app, advance, pose } = session(t);
        document.getElementById = () => null;
        const display = app.displayManager = new DisplayManager();
        await app.setMode(mode);
        await app.startSession();
        const speed = 1.4;
        let east = 0, north = 0;
        // The phone keeps pointing east (084.5° magnetic) throughout all four legs.
        for (const [leg, de, dn, dx, dy] of [
            ['forward', 1, 0, 0, -1], ['right', 0, -1, 1, 0],
            ['backward', -1, 0, 0, 1], ['left', 0, 1, -1, 0]
        ]) {
            for (let second = 0; second < 8; second++) {
                for (let i = 0; i < 50; i++) {
                    advance(20);
                    pose(0, 84.5);
                    app.motion.handleMotion({
                        timeStamp: performance.now(), acceleration: { x: 0, y: 0, z: 0 },
                        accelerationIncludingGravity: { x: 0, y: 0, z: 9.81 },
                        rotationRate: { alpha: 0, beta: 0, gamma: 0 }
                    });
                }
                east += de * speed;
                north += dn * speed;
                app.gpsManager.onPositionSuccess({ timestamp: Date.now(),
                    coords: { ...fromLocalMeters(origin, east, north), speed, heading: 90, accuracy: 3 } });
                app.refresh();
            }
            assert.equal(app.indicatedHeading(), 84.5);
            assert.match(app.uiManager.status, mode === 'hybrid' ? /^Hybrid/ : /^GPS/);
            const arrow = display.motionTrend;
            assert.ok(arrow?.geographic && Math.abs(arrow.speed - speed) < 0.05, leg);
            const { x, y } = display.toScreenVector(arrow.east, arrow.north, display.mapHeading);
            assert.ok(Math.hypot(x - dx * speed, y - dy * speed) < 0.1, `${leg} arrow at (${x}, ${y})`);
        }
    });
}

async function motionWithSteadyGPS(t, mode, eastAcceleration, speed = 0) {
    const { app, advance, pose } = session(t);
    await app.setMode(mode);
    await app.startSession();
    const arrows = new Map();
    // Five seconds of steady fixes. The next two fixes repeat that speed,
    // including while the IMU confirms movement.
    for (let ms = -4980; ms <= 2400; ms += 20) {
        advance(20);
        pose(0, 354.5); // True north.
        const acceleration = { x: eastAcceleration(ms), y: 0, z: 0 };
        app.motion.handleMotion({ timeStamp: performance.now(), acceleration,
            accelerationIncludingGravity: { ...acceleration, z: 9.81 },
            rotationRate: { alpha: 0, beta: 0, gamma: 0 } });
        if (ms % 1000 === 0) app.gpsManager.emit('position', {
            ...fix(ms * speed / 1000, 0, Date.now()), speed, heading: speed ? 90 : null
        });
        if (ms >= 0 && ms % 100 === 0) {
            app.refresh();
            arrows.set(ms, app.displayManager.trend);
        }
    }
    return arrows;
}

for (const mode of ['gps', 'hybrid']) {
    test(`${mode} speed during a sustained start under rotor vibration while GPS still reports zero`, async t => {
        const arrows = await motionWithSteadyGPS(t, mode, ms => {
            const phase = 2 * Math.PI * 3.2 * ms / 1000;
            return 0.3 * Math.sin(phase) + 1.2 * Math.sin(5 * phase) + (ms > 0 ? 0.8 : 0);
        });
        assert.equal(arrows.get(0).active, false);
        if (mode === 'gps') {
            for (const arrow of arrows.values()) assert.ok(!arrow.active && arrow.speed === 0);
        } else {
            for (const [ms, arrow] of arrows) {
                if (ms <= 1000) assert.equal(arrow.active, false);
                if (ms < 1500) continue;
                assert.ok(arrow.active && Math.hypot(arrow.east - 0.8 * ms / 1000, arrow.north) < 0.2,
                    `at ${ms} ms got ${arrow.east} east and ${arrow.north} north`);
            }
        }
    });
}

test('Hybrid detects a start as rotor speed sweeps from −5% to +5% with GPS at zero', async t => {
    const arrows = await motionWithSteadyGPS(t, 'hybrid', ms => {
        const seconds = (ms + 5000) / 1000;
        // Integrate the linear frequency ramp over the 7.4 s run for continuous rotor phase.
        const phase = 2 * Math.PI * 3.2 * (0.95 * seconds + 0.1 * seconds ** 2 / (2 * 7.4));
        const vibration = 0.3 * Math.sin(phase) + 1.2 * Math.sin(5 * phase);
        return vibration + 0.02 * Math.sin(87 * seconds) + (ms > 0 ? 0.8 : 0);
    });
    for (const [ms, arrow] of arrows) {
        if (ms <= 1000) assert.equal(arrow.active, false);
        if (ms < 1500) continue;
        assert.ok(arrow.active && Math.hypot(arrow.east - 0.8 * ms / 1000, arrow.north) < 0.2,
            `at ${ms} ms got ${arrow.east} east and ${arrow.north} north`);
    }
});

for (const speed of [0, 1.2]) {
    test(`Hybrid rejects a leg shift under rotor vibration while GPS reports ${speed} m/s`, async t => {
        const arrows = await motionWithSteadyGPS(t, 'hybrid', ms => {
            const phase = 2 * Math.PI * 3.2 * ms / 1000;
            const shift = ms > 0 && ms < 900 ? 1.5 * Math.sin(2 * Math.PI * ms / 900) : 0;
            return 0.105 + 0.3 * Math.sin(phase) + 0.8 * Math.cos(5 * phase) + shift;
        }, speed);
        for (const [ms, arrow] of arrows) {
            assert.equal(arrow.active, speed > 0, `leg shift at ${ms} ms`);
            assert.ok(Math.abs(arrow.speed - speed) < 0.12);
            assert.deepEqual(arrow.acceleration, { east: 0, north: 0 });
        }
    });
}

test('GPS altitude survives denied motion permission and clears on poor accuracy, errors or entry to INS', async t => {
    const { app, advance } = session(t);
    delete window.DeviceOrientationEvent;
    await app.startSession();
    assert.equal(app.motionLive, false);
    const report = (altitudeAccuracy, extra = {}) => {
        advance(1000);
        app.gpsManager.onPositionSuccess({ timestamp: Date.now(),
            coords: { ...origin, accuracy: 0.1, altitude: 500 - performance.now() / 1000, altitudeAccuracy, ...extra } });
        app.refresh();
    };
    for (let i = 0; i < 6; i++) report(1);
    assert.equal(app.uiManager.vertical.source, 'GPS alt');
    assert.ok(Math.abs(app.uiManager.vertical.speed + 1) < 1e-6);
    report(null);
    assert.equal(app.uiManager.vertical.observed, false);
    report(null, { verticalSpeed: -2.54, verticalSpeedAccuracy: 0.08 });
    assert.equal(app.uiManager.vertical.speed, -2.54);
    app.showStaleFix('error');
    app.refresh();
    assert.equal(app.uiManager.vertical.observed, false);
    report(1, { verticalSpeed: -1, verticalSpeedAccuracy: 0.08 });
    await app.setMode('ins');
    assert.equal(app.vertical.directRate, null);
    assert.equal(app.gpsManager.isActive(), false);
});

test('all modes use pressure, INS ignores location and closed pressure watches never deliver late rates', async t => {
    const { app, advance, gpsStart, pose } = session(t);
    const watches = [], stopped = [];
    app.vertical.environment = { performance, navigator: { barometer: {
        watchPressure(callback) { watches.push(callback); return watches.length - 1; },
        clearWatch(id) { stopped.push(id); }
    } } };
    const stream = (rate, gps) => {
        for (let i = 1; i <= 350; i++) {
            advance(20);
            pose(0, 0);
            const timestamp = performance.now();
            app.onMotionSample({ timestamp, east: 0, north: 0, up: 0, rotationRate: 0 });
            if (i % 10 === 0) watches.at(-1)({ timestamp, val: 1000 * Math.exp(-rate * i * 0.02 / 8430) });
            if (i % 50 === 0 && gps) app.gpsManager.emit('position', {
                ...fix(0, 0, Date.now()), altitude: 90 + rate * i * 0.02, altitudeAccuracy: 1
            });
        }
        app.refresh();
        assert.ok(Math.abs(app.uiManager.vertical.speed - rate) < 1e-6);
        return app.uiManager.vertical.source;
    };
    await app.startSession();
    assert.equal(stream(-1, true), 'baro + GPS alt');
    app.showStaleFix('error');
    app.refresh();
    assert.equal(app.uiManager.vertical.source, 'baro');
    await app.setMode('ins');
    assert.equal(stream(-0.1, true), 'IMU + baro');
    assert.equal(app.position.fix, null);
    assert.equal(gpsStart.mock.callCount(), 1);
    await app.setMode('hybrid');
    assert.equal(stream(0.5, true), 'IMU + baro + GPS alt');
    assert.equal(gpsStart.mock.callCount(), 2);
    assert.deepEqual(stopped, [0, 1]);
    app.pause();
    watches.at(-1)({ timestamp: performance.now(), val: 1010 });
    assert.deepEqual(stopped, [0, 1, 2]);
    assert.equal(app.vertical.pressureSamples.length, 0);
    assert.equal(app.vertical.getState().observed, false);
});

test('one pilot correction survives gyro drift correction, velocity mode changes and a new compass frame', async t => {
    const { app, writes, pose, advance } = session(t);
    await app.startSession();
    pose(120, 355);
    assert.equal(app.indicatedHeading(), 355);
    app.setAircraftHeading(5);
    assert.equal(app.manualOffset, 10);
    advance(20);
    pose(100, 15);
    assert.equal(app.indicatedHeading(), 25);
    await app.setMode('hybrid');
    const alignment = app.alignments.at(-1);
    for (let time = 40; time <= 30000; time += 20) {
        advance(20);
        pose(96, 15);
    }
    assert.ok(Math.abs(app.indicatedHeading() - 25) < 0.05, 'drift corrected before pilot offset');
    assert.equal(app.alignments.at(-1), alignment, 'continuous corrections keep the same Kalman frame');
    await app.calibrate();
    assert.ok(Math.abs(app.indicatedHeading() - 25) < 0.05, 'calibration leaves heading unchanged');
    assert.equal(app.horizontal.getState().calibration, 'collecting');
    await app.setMode('gps');
    assert.equal(app.manualOffset, 10);
    assert.deepEqual(writes.filter(([, key]) => key === 'headingOffset'), [['ui', 'headingOffset', 10]],
        'only a pilot action saves the offset');
    await app.setMode('ins');
    assert.ok(Math.abs(app.indicatedHeading() - 25) < 0.05, 'switching to INS preserves heading');
    advance(20);
    pose(76, 35);
    assert.ok(Math.abs(app.indicatedHeading() - 45) < 0.05, 'INS tracks the next turn in the same frame');
    await app.calibrate();
    assert.ok(Math.abs(app.indicatedHeading() - 45) < 0.05, 'INS calibration preserves heading');
    await app.setMode('hybrid');
    assert.ok(Math.abs(app.indicatedHeading() - 45) < 0.05, 'returning from INS preserves heading');
    app.stopMotion();
    await app.startMotion();
    advance(20);
    pose(240, 80);
    assert.equal(app.indicatedHeading(), 90);
    advance(20);
    pose(220, 100);
    assert.ok(Math.abs(app.indicatedHeading() - 110) < 1e-8);
    app.resetHeadingOffset();
    assert.ok(Math.abs(app.indicatedHeading() - 100) < 1e-8);
    assert.equal(writes.at(-1)[2], 0);
    app.motion.stop();
});

function aircraft(t) {
    let time = 50000;
    t.mock.method(performance, 'now', () => time);
    t.mock.method(Date, 'now', () => performance.timeOrigin + time);
    const poses = new ForwardHistory();
    const trend = { east: 0, north: 1, active: true, quality: 'good', calibration: 'calibrated' };
    const app = Object.assign(Object.create(HoverAssistant.prototype), {
        mode: 'hybrid', velocity: new HorizontalVelocity(), gpsVelocity: new GPSVelocityTracker(),
        motionLive: true, measuredHeading: null, pendingHeading: null, headingOffset: null, biasApplied: true,
        motion: { forwardAt: stamp => poses.at(stamp), rotationalVelocityAt: () => ({ east: 0, north: 0 }), stop() {} },
        horizontal: { updateMotion: () => trend, getState: () => trend, reset() {} },
        vertical: { updateMotion: () => trend, updateGPS() {}, resetMotion() {}, stopPressure() {} }, position: new LocalPosition(),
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
        gps(east, north, stamp = Date.now(), altitude = 100, velocity = {}) {
            app.onPositionUpdate({ ...fix(east, north, stamp), altitude, ...velocity });
        }
    };
}

test('magnetic alignment rotates the tablet velocity correction and resets the GPS filter on realignment', t => {
    const sim = aircraft(t), { app } = sim;
    sim.pose(0);
    app.setAircraftHeading(84.5); // 90° true
    app.motion.rotationalVelocityAt = () => ({ east: 0, north: 0.5 });
    sim.gps(4, 0, Date.now(), 100, { speed: 1.5, heading: 90 });
    app.onMotionSample({ timestamp: performance.now() });
    sim.later();
    app.onMotionSample({ timestamp: performance.now() });
    assert.ok(Math.abs(app.cgPosition.east - 0.1) < 1e-8 && Math.abs(app.cgPosition.north) < 1e-8);
    assert.equal(app.position.east, 0);
    sim.pose(0);
    sim.gps(8, 0, Date.now(), 100, { speed: 1.5, heading: 90 });
    const velocity = app.velocity.getState(performance.now());
    assert.ok(Math.abs(velocity.east - 1) < 1e-6 && Math.abs(velocity.north) < 1e-6);
    sim.later();
    app.setAircraftHeading(174.5); // 180° true
    assert.equal(app.velocity.getState(performance.now()), null);
    sim.pose(0);
    sim.gps(0, -4, Date.now(), 100, { speed: 1.5, heading: 180 });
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

async function checkTurningVelocity(t, mode, cgEast, stuckTrack = false) {
    const { app, advance, pose } = session(t);
    await app.setMode(mode);
    await app.startSession();
    app.setAircraftHeading(84.5); // Nose initially points east.
    const omega = 0.4, degrees = 180 / Math.PI, arm = PILOT_FORWARD_OFFSET_M;
    for (let ms = 0; ms <= 5000; ms += 20) {
        if (ms) advance(20);
        pose(omega * ms / 1000 * degrees);
        const acceleration = { x: 0, y: -arm * omega ** 2, z: 0 };
        app.motion.handleMotion({ timeStamp: performance.now(), acceleration,
            accelerationIncludingGravity: { ...acceleration, z: 9.81 },
            rotationRate: { alpha: 0, beta: 0, gamma: omega * degrees } });
        if (ms === 0 || ms % 1000) continue;
        // The tablet travels around the CG at 1.6 m/s, plus any translation of the CG.
        const delay = 250, seconds = (ms - delay) / 1000, angle = omega * seconds;
        const east = cgEast - arm * omega * Math.sin(angle), north = arm * omega * Math.cos(angle);
        app.onPositionUpdate({
            ...fix(cgEast * seconds + arm * Math.cos(angle), arm * Math.sin(angle), Date.now() - delay),
            speed: Math.hypot(east, north),
            heading: (360 + (stuckTrack ? 90 - angle * degrees : Math.atan2(east, north) * degrees)) % 360
        });
        app.refresh();
        if (stuckTrack) {
            if (ms >= 4000) {
                assert.ok(!app.displayManager.trend?.active, 'a suspect track cannot establish CG translation');
                assert.equal(app.velocity.getState(performance.now()), null);
            }
            continue;
        }
        if (app.hybrid) assert.match(app.uiManager.status, /^Hybrid/);
        const arrow = app.displayManager.trend;
        assert.ok(Math.abs(app.uiManager.horizontal.speed - Math.abs(cgEast)) < 0.001);
        assert.ok(Math.hypot(arrow.east - cgEast, arrow.north) < 0.001);
        assert.equal(arrow.active, cgEast !== 0);
    }
    app.motion.stop();
}

for (const mode of ['gps', 'hybrid']) {
    test(`${mode} removes the moving antenna's velocity during pure yaw with delayed fixes`,
        t => checkTurningVelocity(t, mode, 0));
    test(`${mode} preserves westward CG velocity during yaw with delayed fixes`,
        t => checkTurningVelocity(t, mode, -1.2));
    test(`${mode} suppresses a track that follows the nose during pure yaw`,
        t => checkTurningVelocity(t, mode, 0, true));
}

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

test('INS survives missing sensors, repeated calibration timeouts and late location events', async t => {
    const { app, advance, gpsStart } = session(t);
    delete window.DeviceMotionEvent;
    const mark = app.markedPosition = { ...origin, reference: 'phone' };
    await app.setMode('ins');
    assert.equal(app.ins, true);
    assert.equal(app.trackingRequested, false);
    assert.equal(app.motion.active, false);
    await app.startSession();
    assert.equal(gpsStart.mock.callCount(), 0);
    assert.equal(app.motionLive, false);
    assert.match(app.uiManager.status, /motion access unavailable/);
    window.DeviceMotionEvent = {};
    await app.calibrate();
    app.onMotionUnavailable();
    for (let i = 0; i < 10; ++i) {
        advance(30000);
        app.refresh();
        assert.equal(app.motionLive, true);
        assert.equal(app.inFlight, false);
        assert.match(app.uiManager.status, /waiting for sensors/);
    }

    app.gpsManager.emit('connected', { accuracy: 1 });
    app.gpsManager.emit('position', fix(200, 200, Date.now()));
    app.gpsManager.emit('error', new Error('delayed location error'));
    await app.onMarkPosition();
    assert.equal(app.position.fix, null);
    assert.equal(app.currentPosition, null);
    assert.equal(app.markedPosition, mark);
    assert.equal(app.uiManager.gps, 'paused');

    function sample(up) {
        advance(20);
        const time = performance.now();
        app.onMotionSample({ timestamp: time, east: 0, north: 0, up, rotationRate: 0 });
        if (time % 100 === 0) app.refresh();
    }
    for (let i = 0; i < 100; ++i) sample(1.5); // Only vertical calibration fails.
    assert.equal(app.biasApplied, false);
    for (let i = 0; i < 60; ++i) sample(0);
    assert.ok(app.biasApplied);
    assert.match(app.uiManager.status, /INS ready/);
    await app.setMode('gps');
    assert.equal(app.ins, false);
    assert.equal(app.motion.ins, false);
    assert.equal(app.motionLive, true);
    assert.equal(gpsStart.mock.callCount(), 1);
    assert.equal(app.gpsManager.isActive(), true);
});
