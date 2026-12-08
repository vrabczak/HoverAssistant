import assert from 'node:assert/strict';
import test from 'node:test';
import { VerticalTrend } from '../src/core/VerticalTrend.js';
import { PILOT_FORWARD_OFFSET_M } from '../src/core/AircraftGeometry.js';

function fixture(withPressure = true, forwardAt = () => ({ up: 0 })) {
    let time = 0, success, failure, cleared = 0;
    const timeOrigin = 1700000000000;
    const navigator = withPressure ? { barometer: {
        watchPressure(onSample, onError) { success = onSample; failure = onError; return 0; },
        clearWatch(id) { assert.equal(id, 0); cleared++; }
    } } : {};
    const trend = new VerticalTrend({ performance: { now: () => time, timeOrigin }, navigator }, forwardAt);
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

test('pitch about the CG contributes no pressure-derived climb and preserves a real climb or descent', () => {
    const pitchUp = t => Math.sin((t / 1000 - 2) * 0.1);
    for (const cgRate of [0, -0.75, 0.75]) {
        const f = fixture(true, t => ({ up: pitchUp(t) }));
        f.trend.startInFlight(0);
        f.trend.startPressure();
        const state = f.run(4800, 0, t => cgRate * t / 1000 + PILOT_FORWARD_OFFSET_M * pitchUp(t));
        assert.equal(state.source, 'IMU + baro');
        assert.equal(state.active, cgRate !== 0);
        assert.ok(Math.abs(state.speed - cgRate) < 0.01);
    }
});

test('pressure compensation uses capture time and discards a pressure baseline across an attitude gap', () => {
    const times = [];
    let attitudeAvailable = true;
    const pitchUp = t => 0.3 * Math.sin(t / 1000);
    const f = fixture(true, t => {
        times.push(t);
        return attitudeAvailable ? { up: pitchUp(t) } : null;
    });
    f.trend.startInFlight(0);
    f.trend.startPressure();
    const height = t => t / 1000 + PILOT_FORWARD_OFFSET_M * pitchUp(t);
    const confirmed = f.run(4400, 0, height);
    assert.equal(confirmed.source, 'IMU + baro');

    f.run(600);
    f.pressure(1000 * Math.exp(-height(4600) / 8430), 4600);
    assert.equal(times.at(-1), 4600);
    assert.ok(Math.abs(f.trend.pressureSamples.at(-1).height - 4.6) < 1e-8);

    attitudeAvailable = false;
    assert.equal(f.run(200, 0, height).source, 'IMU');
    attitudeAvailable = true;
    assert.equal(f.run(1800, 0, height).source, 'IMU');
    assert.equal(f.run(2600, 0, height).source, 'IMU + baro');
});
