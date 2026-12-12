import assert from 'node:assert/strict';
import test from 'node:test';
import { GPSVerticalVelocity } from '../src/core/GPSVerticalVelocity.js';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} vs ${b}`);
const fix = (timestamp, altitude, altitudeAccuracy = 1) =>
    ({ timestamp, altitude, altitudeAccuracy, speed: 40, heading: 150, accuracy: 80 });

function steady(rate, accuracy = 1, interval = 1000) {
    const filter = new GPSVerticalVelocity();
    for (let t = 0; t <= 6000; t += interval) filter.update(fix(t, -3 + rate * t / 1000, accuracy));
    return filter;
}

test('GPS height slopes are signed, independent of horizontal fields and require enough fresh history', () => {
    for (const rate of [-6.5, -0.1, 0, 0.1, 6.5]) {
        const filter = new GPSVerticalVelocity();
        for (const t of [0, 600, 1800, 2300, 2900]) {
            assert.equal(filter.update(fix(t, 12 + rate * t / 1000)), null);
        }
        near(filter.update(fix(3300, 12 + rate * 3.3), 3500).speed, rate);
        near(filter.getState(6300).speed, rate);
        assert.equal(filter.getState(6301), null);
        assert.equal(filter.update(fix(7000, 40)), null);
        filter.reset();
        assert.equal(filter.getState(7100), null);
    }
});

test('vertical accuracy controls confidence and the influence of a degraded fix', () => {
    const precise = steady(1).getState(6000);
    const moderate = steady(1, 5).getState(6000);
    near(precise.uncertainty, 0.5 / Math.sqrt(28));
    near(moderate.uncertainty, 2.5 / Math.sqrt(28));
    near(precise.centerTime, 3000);
    assert.equal(steady(1, 10).getState(6000), null);
    const trusted = steady(1).update(fix(7000, 5, 1));
    const degraded = steady(1).update(fix(7000, 5, 5));
    assert.ok(degraded.uncertainty > trusted.uncertainty);
    assert.ok(Math.abs(degraded.speed - 1) < Math.abs(trusted.speed - 1));
    assert.ok(steady(0, 0.1, 100).getState(6000).uncertainty >= 0.25);
    assert.ok(steady(1, 5, 100).getState(6000).uncertainty >= 2.5 / 6);
});

test('the effective time of a weighted GPS slope accounts for acceleration and irregular sampling', () => {
    const filter = new GPSVerticalVelocity();
    for (const [t, accuracy] of [[0, 1], [1.1, 2], [2, 1], [3.8, 3], [4.5, 2]]) {
        filter.update(fix(t * 1000, 200 + t + 0.1 * t ** 2, accuracy));
    }
    const state = filter.getState(4600);
    assert.ok(state.centerTime > 0 && state.centerTime < state.timestamp);
    near(state.speed, 1 + 0.2 * state.centerTime / 1000);
});

test('a one-second acceleration through a rolling GPS fit is applied once at capture', () => {
    // At 6 s a stationary receiver starts climbing, reaching 1 m/s at 7 s.
    const speed = t => Math.max(0, Math.min(1, t / 1000 - 6));
    const height = t => 0.5 * speed(t) ** 2 + Math.max(0, t / 1000 - 7);
    const filter = new GPSVerticalVelocity({
        motionBetween: (a, b) => ({
            height: height(b) - height(a) - speed(a) * (b - a) / 1000,
            speed: speed(b) - speed(a)
        })
    });
    for (let t = 0; t <= 14000; t += 1000) {
        const state = filter.update(fix(t, 100 + height(t)));
        if (t < 6000) continue;
        assert.ok(state.imu);
        near(state.speed, speed(t));
        near(state.centerTime, t);
        near(state.fitCenterTime, t - 3000);
    }
});

test('a gap within the IMU window keeps the entire GPS slope uncorrected', () => {
    const filter = new GPSVerticalVelocity({
        motionBetween: (a, b) => b === 2000 ? null : { height: b / 1000, speed: 0.5 }
    });
    for (let t = 0; t <= 6000; t += 1000) filter.update(fix(t, -3 - t / 1000));
    assert.deepEqual(filter.getState(6000), steady(-1).getState(6000));
});

test('bad altitude or vertical accuracy clears history even with excellent horizontal accuracy', () => {
    for (const invalid of [{ altitude: null }, { altitude: NaN }, { altitude: '65' },
        ...[null, undefined, NaN, 0, -4, 12, Infinity, '1'].map(altitudeAccuracy => ({ altitudeAccuracy }))]) {
        const filter = steady(1);
        assert.equal(filter.update({ ...fix(7000, 4), accuracy: 0.01, ...invalid }), null);
        assert.equal(filter.getState(7000), null);
        assert.equal(filter.update(fix(8000, 5)), null);
    }
});

test('duplicates, late callbacks and future samples cannot create or refresh a slope', () => {
    const filter = steady(1);
    const state = filter.getState(6000);
    for (const timestamp of [null, NaN, 3000, 5200, 6000, 8000]) {
        assert.equal(filter.update(fix(timestamp, 80), 7000), null);
        assert.deepEqual(filter.getState(7000), state);
    }
    assert.equal(filter.update(fix(7000, 40), 11000), null);
    assert.equal(filter.getState(11000), null);
});

test('GPS spikes, steps, unstable heights and implausible rates are withheld until the window recovers', () => {
    assert.equal(steady(20).getState(6000), null);
    const stepped = new GPSVerticalVelocity();
    for (const [i, h] of [0, 0.01, -0.02, 2, 2.01, 2, 1.98].entries()) {
        assert.equal(stepped.update(fix(i * 1000, h)), null);
    }
    const filter = steady(0);
    assert.equal(filter.update(fix(7000, -2)), null);
    assert.equal(filter.update(fix(8000, 20)), null);
    for (let t = 9000; t < 15000; t += 1000) assert.equal(filter.update(fix(t, 0)), null);
    near(filter.update(fix(15000, 0)).speed, 0);
    for (let i = 1; i <= 8; i++) {
        assert.equal(filter.update(fix(15000 + i * 1000, i % 2 ? i : -i)), null);
    }
});
