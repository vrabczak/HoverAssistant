import assert from 'node:assert/strict';
import test from 'node:test';
import { fromLocalMeters, LocalPosition, toLocalMeters } from '../src/core/LocalPosition.js';
import { GPSManager } from '../src/core/GPSManager.js';
import { HoverAssistant } from '../src/core/HoverAssistant.js';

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
