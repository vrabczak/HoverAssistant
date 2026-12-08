import assert from 'node:assert/strict';
import test from 'node:test';
import { VerticalTrend } from '../src/core/VerticalTrend.js';

function fixture(withPressure = true) {
    let time = 0, success, failure, cleared = 0;
    const timeOrigin = 1700000000000;
    const navigator = withPressure ? { barometer: {
        watchPressure(onSample, onError) { success = onSample; failure = onError; return 0; },
        clearWatch(id) { assert.equal(id, 0); cleared++; }
    } } : {};
    const trend = new VerticalTrend({ performance: { now: () => time, timeOrigin }, navigator });
    const pressure = (value, stamp = timeOrigin + time, unit = 'hPa') =>
        success?.({ val: value, timestamp: stamp, unit });
    return {
        trend, time: () => time, cleared: () => cleared, fail: () => failure(), pressure,
        run(duration, up = 0, baroHeight = null) {
            const end = time + duration;
            while (time < end) {
                time += 20;
                trend.updateMotion({ timestamp: time, up, rotationRate: 0 });
                if (time % 200 === 0 && baroHeight) pressure(1000 * Math.exp(-baroHeight(time) / 8430));
            }
            return trend.getState(time);
        }
    };
}

test('ordinary web runtime uses signed IMU velocity and rejects stale motion', () => {
    const f = fixture(false);
    assert.equal(f.trend.startPressure(), false);
    f.trend.startCalibration(0);
    assert.equal(f.run(4000).calibration, 'calibrated');
    let state = f.run(1200, -0.5);
    assert.ok(state.active && state.speed < -0.25);
    assert.equal(state.source, 'IMU');
    state = f.trend.getState(f.time() + 2000);
    assert.equal(state.active, false);
    assert.equal(state.quality, 'stale');
    f.trend.reset();
    assert.equal(f.trend.getState(f.time()).active, false);
});

for (const direction of [-1, 1]) {
    test(`barometer sustains inertially confirmed direction ${direction} after acceleration ends`, () => {
        const f = fixture();
        assert.equal(f.trend.startPressure(), true);
        f.trend.startCalibration(0);
        f.run(4000, 0, () => 0);
        f.run(1000, direction * 0.6, t => direction * 0.3 * ((t - 4000) / 1000) ** 2);
        const height = t => direction * (0.3 + 0.6 * (t - 5000) / 1000);
        const state = f.run(17000, 0, height);
        assert.equal(state.source, 'IMU + baro');
        assert.ok(Math.abs(state.speed - direction * 0.6) < 0.12);
        assert.equal(f.run(1800).source, 'IMU'); // Expired pressure.
        f.trend.stopPressure();
        assert.equal(f.cleared(), 1);
        f.pressure(950); // Queued event after stopping the watch.
        assert.equal(f.trend.getState(f.time()).source, 'IMU');
    });
}

test('pressure ramps and isolated cabin pressure steps cannot initiate an inertial trend', () => {
    const f = fixture();
    f.trend.startPressure();
    f.run(4000, 0, t => 0.4 * t / 1000);
    assert.equal(f.trend.getState(f.time()).active, false);
    assert.equal(f.run(4000, 0, t => t < 6000 ? 1.6 : 8).active, false);
    f.pressure(101300, undefined, 'Pa');
    f.pressure(1000, -5000);
    f.pressure(1000, 1700001000000);
    assert.equal(f.trend.getState(f.time()).source, 'IMU');
    f.fail();
    assert.equal(f.cleared(), 1);
});

test('airborne IMU reports only recent signed changes in vertical velocity', () => {
    const f = fixture(false);
    f.trend.startCalibration(0);
    f.run(4000, 0.2);
    f.trend.startInFlight(f.time());
    assert.equal(f.trend.inertial.profile, null);
    let s = f.run(4800);
    assert.equal(s.calibration, 'in-flight');
    assert.equal(s.relative, true);
    assert.equal(s.observed, false);
    s = f.run(1400, -0.8);
    assert.ok(s.relative && s.observed && s.active && s.speed < -0.9);
    assert.equal(f.run(4000).observed, false);
});

for (const rate of [-6.5, -1.2, 0, 1.2, 6.5]) {
    test(`airborne constant pressure-derived vertical speed of ${rate} m/s has an independent baseline`, () => {
        const f = fixture();
        f.trend.startInFlight(0);
        f.trend.startPressure();
        const height = t => t * rate / 1000;
        const early = f.run(2000, 0, height);
        assert.equal(early.observed, false);
        const supported = f.run(2400, 0, height);
        assert.equal(supported.source, 'IMU + baro');
        assert.equal(supported.relative, false);
        assert.equal(supported.observed, true);
        assert.ok(Math.abs(supported.speed - rate) < 0.01);
        const noPressure = f.run(1500);
        assert.equal(noPressure.relative, true);
        assert.equal(noPressure.observed, false);
    });
}

test('one pressure spike or step cannot produce an airborne climb or descent', () => {
    for (const height of [t => t === 6000 ? 0.65 : 0, t => t >= 6000 ? 0.9 : 0,
        t => t === 6000 ? 12 : 0]) {
        const f = fixture();
        f.trend.startInFlight(0);
        f.trend.startPressure();
        for (let i = 0; i < 50; i++) {
            const state = f.run(200, 0, height);
            assert.equal(state.active, false);
        }
    }
});
