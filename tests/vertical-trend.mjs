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

test('a calibrated IMU without an absolute source uses signed velocity and rejects stale motion', () => {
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

for (const rate of [-6.5, -1.2, -0.10, 0, 0.10, 1.2, 6.5]) {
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

test('GPS mode weights the current vertical accuracy, keeps baro on GPS loss and ignores IMU impulses', () => {
    function descent(accuracy) {
        const f = fixture();
        f.trend.setMode('gps');
        f.trend.startInFlight();
        f.trend.startPressure();
        for (let i = 0; i <= 6; i++) {
            if (i) f.run(1000, 0.5, t => -t / 1000);
            f.trend.updateGPS({ altitude: 100 - 1.4 * i, altitudeAccuracy: accuracy,
                speed: 40, accuracy: 0.01 }, f.time());
        }
        return f;
    }
    const precise = descent(1), coarse = descent(5), poor = descent(20);
    const a = precise.trend.getState(), b = coarse.trend.getState();
    assert.equal(a.source, 'baro + GPS alt');
    assert.ok(-1.4 < a.speed && a.speed < b.speed && b.speed < -1);
    assert.equal(poor.trend.getState().source, 'baro');
    precise.trend.resetGPS();
    assert.ok(Math.abs(precise.trend.getState().speed + 1) < 1e-8);
    assert.equal(precise.run(1300, 1).observed, false);
});

test('a direct GNSS rate has independent accuracy, pitch compensation and conflict checks', () => {
    const f = fixture();
    f.trend.startInFlight();
    f.trend.startPressure();
    const direct = (speed, accuracy) => {
        f.run(200, 0, t => -t / 1000);
        f.trend.updateGPS({ verticalSpeed: speed + 0.4, verticalSpeedAccuracy: accuracy }, f.time(), 0.4);
        return f.trend.getState();
    };
    const first = direct(-1.2, 0.05);
    assert.ok(Math.abs(first.speed + 1.2) < 1e-8);
    assert.equal(first.relative, false);
    f.run(4200, 0, t => -t / 1000);
    const blended = direct(-1.1, 0.05);
    assert.match(blended.source, /baro \+ GNSS/);
    assert.ok(blended.speed > -1.1 && blended.speed < -1.05);
    const conflict = direct(1, 0.05);
    assert.equal(conflict.quality, 'uncertain');
    assert.equal(conflict.observed, false);
    for (const bad of [null, 0, -0.1, 5, NaN]) assert.equal(direct(2, bad).source, 'IMU + baro');
    direct(-1, 0.04);
    f.fail();
    assert.equal(f.trend.getState().source, 'IMU + GNSS');
    assert.equal(f.run(3020).observed, false);
});

test('a slow pressure stream also works in GPS without orientation, acceleration or a GPS fix', () => {
    let time = 0;
    const trend = new VerticalTrend({ performance: { now: () => time } }, () => null, 'gps');
    trend.startInFlight();
    for (; time <= 7350; time += 1050) {
        trend.acceptPressure({ timestamp: time, val: 1000 * Math.exp(2.54 * time / 8430000) });
    }
    const s = trend.getState(7350);
    assert.equal(s.source, 'baro');
    assert.ok(Math.abs(s.speed + 2.54) < 1e-8);
    assert.equal(trend.getState(8600).observed, false);
});

test('GPS altitude removes pitch at capture time and restarts the fit after losing attitude', () => {
    let pose = true;
    const f = fixture(false, time => pose ? { up: time / 10000 } : null);
    f.trend.setMode('gps');
    f.trend.startInFlight();
    for (let i = 0; i <= 6; i++) {
        f.run(1000);
        const time = f.time() - 250;
        const altitude = 100 - 0.1 * time / 1000 + PILOT_FORWARD_OFFSET_M * time / 10000;
        f.trend.updateGPS({ altitude, altitudeAccuracy: 1 }, time);
    }
    assert.ok(Math.abs(f.trend.getState().speed + 0.1) < 1e-6);
    pose = false;
    f.run(1000);
    f.trend.updateGPS({ altitude: 102.4, altitudeAccuracy: 1 }, f.time());
    assert.equal(f.trend.getState().observed, false);
});

test('Hybrid responds to a descent and braking without counting the same impulse twice', () => {
    const f = fixture();
    f.trend.startInFlight();
    f.trend.startPressure();
    f.run(5000, 0, () => 0);
    const drop = t => -0.5 * ((t - 5000) / 1000) ** 2;
    const early = f.run(500, -1, drop);
    assert.ok(early.speed < -0.3 && !early.relative);
    f.run(500, -1, drop);
    let s = f.run(3000, 0, t => -0.5 - (t - 6000) / 1000);
    assert.ok(Math.abs(s.speed + 1) < 0.03 && !s.relative);
    f.run(1000, 1, t => -4 + 0.5 * ((10000 - t) / 1000) ** 2);
    s = f.run(1000, 0, () => -4);
    assert.ok(s.observed && !s.relative && Math.abs(s.speed) < 0.03);
});

test('a small uncalibrated offset does not create climb from constant heights', () => {
    const f = fixture();
    f.trend.startInFlight();
    f.trend.startPressure();
    for (let i = 0; i < 10; i++) {
        f.run(1000, 0.1, () => 0);
        f.trend.updateGPS({ altitude: 100, altitudeAccuracy: 1 }, f.time());
    }
    const s = f.trend.getState();
    assert.match(s.source, /IMU \+ baro \+ GPS alt/);
    assert.ok(Math.abs(s.speed) < 0.001);
});

for (const [mode, withPressure] of [['ins', false], ['ins', true], ['hybrid', false], ['hybrid', true]]) {
    test(`${mode} ignores a short vertical leg movement ${withPressure ? 'with' : 'without'} steady pressure`, () => {
        const f = fixture(withPressure);
        f.trend.setMode(mode);
        f.trend.startCalibration(0, { ins: mode === 'ins' });
        assert.equal(f.trend.startPressure(), withPressure);
        const level = () => 0;
        const initial = f.run(8500, 0, level);
        assert.equal(initial.calibration, 'calibrated');
        if (withPressure) assert.match(initial.source, /baro/);

        // Check every sample through the movement and the next pressure window.
        for (let ms = 0; ms < 3000; ms += 20) {
            const up = ms < 800 ? 1.5 * Math.sin(2 * Math.PI * ms / 800) : 0;
            const state = f.run(20, up, level);
            assert.ok(state.observed && !state.active && Math.abs(state.speed) < 0.03,
                `unexpected vertical speed ${state.speed} m/s at ${ms + 20} ms`);
        }
    });
}

test('INS includes the first second of sustained descent when it confirms motion without pressure', () => {
    const f = fixture(false);
    f.trend.setMode('ins');
    f.trend.startCalibration(0, { ins: true });
    assert.equal(f.run(1200).calibration, 'calibrated');
    assert.equal(f.run(800, -0.5).active, false);
    const descent = f.run(500, -0.5);
    assert.equal(descent.source, 'IMU');
    assert.ok(descent.observed && descent.active && Math.abs(descent.speed + 0.65) < 0.1);
});

test('loss of pressure during a steady INS descent never substitutes an unobserved zero', () => {
    const f = fixture();
    f.trend.setMode('ins');
    f.trend.startCalibration(0, { ins: true });
    f.trend.startPressure();
    const descent = f.run(6000, 0, t => -2.54 * t / 1000);
    assert.ok(descent.observed && Math.abs(descent.speed + 2.54) < 0.001);
    assert.equal(f.run(1400).observed, false);
    f.trend.startCalibration(f.time(), { ins: true });
    assert.equal(f.run(1200).observed, true);
});
