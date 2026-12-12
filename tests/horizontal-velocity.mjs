import assert from 'node:assert/strict';
import test from 'node:test';
import { gpsVelocity, HorizontalVelocity } from '../src/core/HorizontalVelocity.js';
import { MotionEstimator } from '../src/core/MotionEstimator.js';

const near = (a, b, tolerance = 1e-8) => assert.ok(Math.abs(a - b) <= tolerance, `${a} vs ${b}`);

test('GPS speed and true track are independent of device heading and coordinate changes', () => {
    const fix = { timestamp: 5000, speed: 1.2 };
    for (const [heading, x, y] of [[0, 0, 1], [90, 1, 0], [180, 0, -1], [270, -1, 0]]) {
        const state = gpsVelocity({ ...fix, heading }, 5100);
        assert.ok(state.active && state.geographic);
        near(state.east, x * fix.speed);
        near(state.north, y * fix.speed);
    }
    for (const heading of [null, undefined, NaN, -1, 360, Infinity, '0']) {
        const state = gpsVelocity({ ...fix, heading }, 5200);
        assert.equal(state.speed, 1.2);
        assert.equal(state.active, false);
        assert.equal(state.east, null);
        assert.equal(state.north, null);
    }
    const stopped = gpsVelocity({ ...fix, speed: 0 }, 5100);
    assert.equal(stopped.speed, 0);
    assert.equal(stopped.active, false);
    assert.deepEqual([stopped.east, stopped.north], [0, 0]);
    for (const speed of [null, NaN, undefined, -1, Infinity, '1']) {
        assert.equal(gpsVelocity({ ...fix, speed, heading: 120 }, 5200), null);
    }
    assert.equal(gpsVelocity(fix, 8001), null);
    assert.equal(gpsVelocity(fix, 0), null);
});

test('aircraft motion alone never starts a velocity, but the circle responds to 0.2 m/s²', () => {
    const filter = new HorizontalVelocity();
    const motion = new MotionEstimator({ onAccelerationBlock: b => filter.addAcceleration(b) });
    motion.startInFlight(0);
    for (let t = 0; t <= 5000; t += 20) {
        const state = motion.updateMotion({ timestamp: t, east: 0.2, north: 0, rotationRate: 0 });
        assert.equal(state.active, false);
        assert.equal(filter.getState(t), null);
    }
    near(motion.getState(5000).acceleration.east, 0.2);
});

test('a gradual launch from zero reaches 1 m/s using GPS and IMU despite a persistent acceleration bias', () => {
    const filter = new HorizontalVelocity();
    const motion = new MotionEstimator({ onAccelerationBlock: b => filter.addAcceleration(b) });
    motion.startInFlight(0);
    filter.correct(0, 0, 0);
    assert.equal(filter.getState(0).active, false);
    for (let t = 0; t <= 5000; t += 20) {
        motion.updateMotion({ timestamp: t, east: 0.28, north: -0.04, rotationRate: 0 });
        if (t && t % 1000 === 0) filter.correct(t, t / 5000, 0);
    }
    const state = filter.getState(5000);
    assert.ok(state.active);
    near(state.east, 1, 0.04);
    near(state.north, 0, 0.02);
    for (let t = 5020; t <= 15000; t += 20) {
        motion.updateMotion({ timestamp: t, east: 0.08, north: -0.04, rotationRate: 0 });
        if (t % 1000 === 0) filter.correct(t, 1, 0);
    }
    near(filter.getState(15000).speed, 1, 0.01);
    assert.equal(filter.getState(18001), null);
    filter.correct(18500, 0, -2);
    near(filter.getState(18500).north, -2);
    filter.reset();
    assert.equal(filter.getState(18500), null);
});

test('a delayed fix in the middle of a block counts each acceleration interval only once', () => {
    const filter = new HorizontalVelocity();
    for (let timestamp = 100; timestamp <= 2000; timestamp += 100) {
        filter.addAcceleration({ timestamp, ms: 100, east: 0, north: 1, noise: 0 });
    }
    filter.correct(550, 0, 0.55);
    near(filter.getState(2000).north, 2);
    filter.correct(1150, 0, 1.15);
    const state = filter.getState(2000);
    near(state.north, 2);
    filter.correct(1150, 0, 99);
    filter.correct(100, 10, 0);
    assert.deepEqual(filter.getState(2000), state);
});

test('a GPS correction blends with inertial prediction and suppresses implausible or uncertain directions', () => {
    const filter = new HorizontalVelocity();
    filter.correct(0, 0.1, 0);
    assert.equal(filter.getState(0).active, false);
    filter.correct(1000, 1, 0);
    const state = filter.getState(1000);
    assert.ok(state.active && state.east > 0.1 && state.east < 1);
    filter.correct(2000, -20, 10);
    assert.equal(filter.getState(2000), null);
    filter.correct(2500, 1, 0);
    assert.ok(filter.getState(2500).east > 0);
    filter.correct(3000, 0, -5);
    filter.correct(3500, 0, -5.2);
    near(filter.getState(3500).north, -5.2);
});
