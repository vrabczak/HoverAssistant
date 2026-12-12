import assert from 'node:assert/strict';
import test from 'node:test';
import { VerticalTrend } from '../src/core/VerticalTrend.js';

// Airborne PWA session with 50 Hz motion and 1 Hz browser altitude fixes.
// Integrate the true trajectory separately so sensor bias never enters GPS.
function flight({ speed = 0, bias = 0, calibrated = false, report = () => ({}) } = {}) {
    let time = 0, altitude = 300;
    const trend = new VerticalTrend({ performance: { now: () => time } }, () => ({ up: 0 }), 'hybrid');
    if (calibrated) trend.startCalibration(0);
    else trend.startInFlight();
    return function fly(ms, acceleration = 0, gps = true, check = null) {
        const end = time + ms;
        while (time < end) {
            time += 20;
            altitude += speed * 0.02 + acceleration * 0.02 ** 2 / 2;
            speed += acceleration * 0.02;
            const offset = typeof bias === 'function' ? bias(time) : bias;
            trend.updateMotion({ timestamp: time, up: acceleration + offset, rotationRate: 0 });
            if (gps && time % 1000 === 0) trend.updateGPS({ altitude, altitudeAccuracy: 1, ...report(time, altitude) }, time);
            if (check && time % 100 === 0) check(trend.getState(), speed, time);
        }
        return trend.getState();
    };
}

function visible(s) {
    return s.quality === 'good' && s.observed && !s.relative && Number.isFinite(s.speed);
}

function near(tolerance) {
    return (s, speed, time) => {
        assert.ok(visible(s), `Missing absolute rate at ${time} ms`);
        assert.ok(Math.abs(s.speed - speed) < tolerance,
            `At ${time} ms expected ${speed.toFixed(3)} m/s, got ${s.speed.toFixed(3)} m/s`);
    };
}

for (const bias of [0, 0.10]) {
    test(`Hybrid tracks a gentle descent, steady travel and braking with ${bias} m/s² bias`, () => {
        const fly = flight({ bias });
        fly(12000);
        const early = fly(800, -0.10);
        assert.ok(visible(early) && early.speed < -0.025 && early.speed > -0.15,
            `Must detect descent before the next altitude fix, got ${early.speed} m/s`);
        // After five seconds the true descent is 0.5 m/s, about 98 ft/min.
        fly(4200, -0.10, true, near(0.10));
        fly(6000, 0, true, near(0.08));
        fly(5000, 0.10, true, near(0.10));
        fly(6000, 0, true, near(0.08));
    });
}

for (const speed of [0, -0.5]) {
    test(`Hybrid limits drift in steady flight at ${speed} m/s despite a +0.10 m/s² offset`, () => {
        const fly = flight({ speed, bias: 0.10 });
        fly(12000);
        fly(30000, 0, true, near(0.08));
    });
}

test('GPS corrections limit drift as accelerometer bias changes after initialization', () => {
    const fly = flight({
        speed: -0.5,
        // Gradual warming drift, alternating vibration and small GPS height errors.
        bias: t => Math.max(0, t - 12000) / 1000000 + (t % 40 ? 0.1 : -0.1),
        report: (t, h) => ({ altitude: h + 0.08 * Math.sin(t / 1000) })
    });
    fly(12000);
    // Uncorrected integration of the changing bias would add 0.8 m/s.
    fly(40000, 0, true, near(0.10));
});

test('strong vibration invalidates a calibrated standalone rate until a new reference arrives', () => {
    let shaking = false;
    const fly = flight({ calibrated: true, bias: t => shaking ? (t % 40 ? 2 : -2) : 0 });
    fly(5000, 0, false);
    assert.ok(visible(fly(5000, -0.10, false)));
    shaking = true;
    assert.ok(!visible(fly(1000, 0, false)));
    shaking = false;
    assert.ok(!visible(fly(3000, 0, false)), 'quiet acceleration alone cannot restore the baseline');
    fly(8000);
    fly(3000, 0, true, near(0.08));
});

test('Hybrid carries a known descent through a missed GPS update and recovers without a spike', () => {
    const fly = flight({ speed: -0.5, bias: 0.10 });
    fly(12000);
    // At 3.8 s the last height fix has expired. Only continuous IMU can bridge it.
    const prediction = fly(3800, 0, false, near(0.12));
    assert.equal(prediction.source, 'IMU prediction');
    fly(8200, 0, true, near(0.12));
});

test('a single GPS height spike cannot masquerade as acceleration or bias after a hover', () => {
    for (const gap of [0, 3000]) {
        const fly = flight({ bias: 0.1, report: (time, h) => ({ altitude: time === 13000 + gap ? h + 2 : h }) });
        fly(12000);
        fly(gap, 0, false);
        fly(10000, 0, true, near(0.05));
    }
});

test('rejected fixes cannot extend the five-second prediction limit', () => {
    const fly = flight({ speed: -0.5, report: time => ({ altitudeAccuracy: time <= 12000 ? 1 : 50 }) });
    fly(12000);
    const prediction = fly(4000);
    assert.equal(prediction.source, 'IMU prediction');
    assert.ok(visible(prediction) && Math.abs(prediction.speed + 0.5) < 0.01);
    assert.ok(!visible(fly(1100)));
});

test('after calibration, braking a slow descent without GPS does not create a false climb', () => {
    const fly = flight({ calibrated: true, bias: 0.1 });
    fly(5000, 0, false);
    fly(5000, -0.10, false, near(0.08));
    fly(6000, 0, false, near(0.08));
    fly(5000, 0.10, false, near(0.08));
    fly(2000, 0, false, near(0.04));
    fly(5000, -0.10, false);
    assert.ok(!visible(fly(13000, 0, false)), 'a calibrated estimate also expires instead of fading towards zero');
});

test('late GPS timestamps, sensor interruption and a mode switch cannot replay an old impulse', () => {
    let time = 0;
    const trend = new VerticalTrend({ performance: { now: () => time } });
    trend.startInFlight();
    for (time = 20; time <= 16000; time += 20) {
        trend.updateMotion({ timestamp: time, up: time > 12000 && time <= 14000 ? -0.1 : 0, rotationRate: 0 });
        if (time % 1000 === 400) {
            const t = (time - 400 - 12000) / 1000;
            const altitude = 200 - 0.05 * Math.max(0, Math.min(2, t)) ** 2 - 0.2 * Math.max(0, t - 2);
            trend.updateGPS({ altitude, altitudeAccuracy: 1 }, time - 400);
        }
    }
    const s = trend.getState();
    assert.ok(visible(s) && Math.abs(s.speed + 0.2) < 0.02);
    assert.deepEqual(trend.getState(), s, 'reading the output does not update the filter');
    trend.resetGPS(true);
    assert.equal(trend.getState().source, 'IMU prediction');
    time += 300;
    trend.updateMotion({ timestamp: time, up: 0, rotationRate: 0 });
    assert.ok(!visible(trend.getState()));
    trend.setMode('gps');
    assert.ok(!visible(trend.getState()));
});

test('Hybrid hides an unknown airborne rate and expires a long GPS outage', () => {
    const fly = flight({ speed: -0.5 });
    const hidden = (s, speed, time) => assert.ok(!visible(s), `Unexpected rate at ${time} ms`);
    fly(3000, 0, false, hidden);
    fly(1000, -0.5, false, hidden);
    fly(12000);
    fly(1000, 0, true, near(0.08));
    fly(14000, 0, false);
    fly(1000, 0, false, hidden);
    fly(10000);
    fly(1000, 0, true, near(0.08));
});
