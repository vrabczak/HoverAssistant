import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MotionEstimator } from '../src/core/MotionEstimator.js';

function simulation(step = 20, options) {
    const filter = new MotionEstimator(options);
    let time = 0;
    return {
        filter,
        get time() { return time; },
        get state() { return filter.getState(time); },
        run(duration, signal = () => [0, 0]) {
            const end = time + duration;
            const states = [];
            while (time < end) {
                time = Math.min(end, time + step);
                const [east, north, rotationRate = 0] = signal(time / 1000);
                states.push(filter.updateMotion({ timestamp: time, east, north, rotationRate }));
            }
            return states;
        },
        fix(east, north, accuracy = 0.3) {
            return filter.updatePosition({ timestamp: time, east, north, accuracy });
        }
    };
}

test('horizontal acceleration starts the trend, steady travel coasts, opposing acceleration arrests it', () => {
    for (const step of [10, 20, 40]) {
        const sim = simulation(step);
        sim.run(1120);
        sim.run(1400, () => [0.6, 0.8]);
        assert.ok(sim.state.active);
        assert.ok(Math.abs(sim.state.speed - 1.4) < 0.2);
        assert.ok(Math.abs(sim.state.east / sim.state.north - 0.75) < 0.001);
        const speed = sim.state.speed;
        sim.run(1400);
        assert.ok(Math.abs(sim.state.speed - speed) < 0.15);
        sim.run(1400, () => [-0.6, -0.8]);
        sim.run(500);
        assert.equal(sim.state.active, false);
    }
});

test('INS calibrates in under a second and confirms a gentle start between one and two seconds', () => {
    for (const step of [10, 20, 40, 60, 100]) {
        for (const offset of [0, 60, 100, 120, 180]) {
            const sim = simulation(step);
            sim.filter.startCalibration(sim.time, { ins: true });
            const idle = t => 0.02 + 0.012 * Math.sin(2 * Math.PI * 4.5 * t);
            const stationary = sim.run(900, t => [idle(t), 0.01]);
            assert.equal(sim.state.calibration, 'calibrated', `${step} ms sensor interval`);
            assert.ok(stationary.every(state => !state.active));
            sim.run(3300 + offset, t => [idle(t), 0.01]);

            const start = sim.time / 1000;
            const ramp = t => [idle(t) + 0.035 + 0.14 * (t - start), 0.01];
            assert.ok(sim.run(900, ramp).every(s => !s.active));
            const launch = sim.run(900, ramp);
            const detected = launch.some(state => state.active && state.acceleration?.east >= 0.05);
            assert.ok(detected, `gentle start at ${step} ms sensor interval with ${offset} ms offset`);
        }
    }
});

test('INS resolves a gentle start across the Mi-8 rotor speed range with sample jitter', () => {
    for (const [hz, ratio] of [[50, 0.95], [50, 0.975], [50, 1], [60, 1], [60, 1.035], [60, 1.05]]) {
        const filter = new MotionEstimator();
        filter.startCalibration(0, { ins: true });
        let state, detected = false;
        for (let i = 0; i <= 6 * hz; i++) {
            // Jitter the sample times, keeping both tones tied to elapsed time.
            const timestamp = i * 1000 / hz + 0.6 * Math.sin(i * 1.7);
            const phase = 2 * Math.PI * (192 / 60) * ratio * timestamp / 1000;
            const push = timestamp >= 4000 && timestamp < 5500 ? 0.2 : 0;
            state = filter.updateMotion({
                timestamp, rotationRate: 0,
                east: 0.02 + push + 0.3 * Math.sin(phase) + 1.2 * Math.sin(5 * phase),
                north: -0.04 + 0.18 * Math.cos(phase) + 0.6 * Math.cos(5 * phase)
            });
            if (timestamp >= 1000) assert.equal(state.calibration, 'calibrated', `${hz} Hz`);
            if (timestamp < 5000) assert.equal(state.active, false);
            else if (push && state.active && state.acceleration?.east > 0.1) detected = true;
        }
        assert.ok(detected, `missed start at ${hz} Hz, ${ratio * 192} rpm`);
        assert.ok(Math.abs(state.east - 0.3) < 0.06 && Math.abs(state.north) < 0.04);
    }
});

test('Hybrid ground calibration rejects the rotor tone but does not fit an undersampled blade tone', () => {
    for (const step of [20, 25, 40]) {
        const blocks = [];
        const sim = simulation(step, { onAccelerationBlock: b => blocks.push(b) });
        sim.filter.setHybrid(true);
        sim.filter.startCalibration(0);
        sim.run(8000, t => [0.3 * Math.sin(2 * Math.PI * 3.2 * t) + 0.5 * Math.cos(2 * Math.PI * 16 * t), 0]);
        assert.equal(sim.state.calibration, 'calibrated');
        assert.ok(blocks.length > 10);
        const residual = blocks.reduce((sum, b) => sum + b.noise, 0) / blocks.length;
        if (step === 40) assert.ok(residual > 0.2, '25 Hz sampling cannot resolve 16 Hz');
        else assert.ok(residual < 1e-6);
    }
});

test('INS rejects excessive vibration even at the blade passage frequency', () => {
    const sim = simulation();
    sim.filter.startCalibration(sim.time, { ins: true });
    sim.run(1200);
    sim.run(1300, () => [0.6, 0]);
    assert.ok(sim.state.active);
    sim.run(1000, t => [5 * Math.sin(2 * Math.PI * 16 * t), 0]);
    assert.equal(sim.state.quality, 'uncertain');
    assert.equal(sim.state.active, false);
});

test('short opposing thigh impulses never move the marker or overwrite a coasting INS speed', () => {
    for (const step of [10, 20, 40]) {
        for (const duration of [200, 400, 480]) {
            const sim = simulation(step);
            sim.filter.startCalibration(0, { ins: true });
            sim.run(1800);
            for (const moving of [false, true]) {
                if (moving) {
                    sim.run(1400, () => [0, 0.4]);
                    sim.run(500);
                    assert.ok(sim.state.north > 0.5);
                }
                const initial = sim.state;
                const shift = [
                    ...sim.run(duration, () => [1.2, 0.6]),
                    ...sim.run(duration, () => [-1.1, -0.5]),
                    ...sim.run(1300)
                ];
                for (const state of shift) {
                    assert.equal(state.quality, 'good');
                    assert.equal(state.active, initial.active);
                    assert.ok(Math.hypot(state.east - initial.east, state.north - initial.north) < 0.04);
                    assert.deepEqual(state.acceleration, { east: 0, north: 0 });
                }
            }
        }
    }
});

test('a gap or a mode change discards pending Hybrid motion', () => {
    const blocks = [];
    const sim = simulation(20, { onAccelerationBlock: b => blocks.push(b) });
    sim.filter.setHybrid(true);
    sim.filter.startInFlight(0);
    sim.run(1400);
    sim.run(700, () => [0.8, 0]);
    sim.filter.updateMotion({ timestamp: sim.time + 400, east: 0, north: 0, rotationRate: 0 });
    sim.run(2000);
    sim.run(700, () => [0, 0.8]);
    sim.filter.setHybrid(false);
    sim.run(1600);
    assert.ok(blocks.every(b => b.east === 0 && b.north === 0));
});

test('INS mode detects a slow five-metre walk from rest without a GPS fix', () => {
    for (const step of [10, 20, 40, 60]) {
        const sim = simulation(step);
        sim.filter.startCalibration(sim.time, { ins: true });
        const atRest = () => [0.02, 0.01];
        assert.ok(sim.run(4200, atRest).every(s => !s.active));
        assert.equal(sim.state.calibration, 'calibrated');

        const start = sim.time / 1000;
        const speed = 0.65;
        const ramp = 1.5;
        const cruiseEnd = 5 / speed;
        const end = cruiseEnd + ramp;
        const walk = t => {
            const elapsed = t - start;
            const acceleration = elapsed < ramp ? speed / ramp : elapsed < cruiseEnd ? 0 : -speed / ramp;
            const sway = Math.max(0, Math.min(1, elapsed / 0.8, (end - elapsed) / 0.8));
            return [0.02 + acceleration + sway * 0.42 * Math.sin(2 * Math.PI * 1.4 * elapsed),
                0.01 + sway * 0.25 * Math.cos(2 * Math.PI * 0.7 * elapsed)];
        };
        const startStates = sim.run(1500, walk);
        assert.ok(startStates.some(s => s.acceleration?.east > 0.25 && s.east > 0.10));
        const cruise = sim.run(5600, walk).slice(Math.ceil(200 / step));
        assert.ok(cruise.every(s => s.east > 0.4 && s.speed < 0.95));
        sim.run(Math.round(end * 1000) - 7100, walk);
        sim.run(400, atRest);
        assert.ok(sim.state.speed < 0.22, `${step} ms samples left ${sim.state.speed} m/s after stopping`);
        assert.deepEqual(sim.state.acceleration, { east: 0, north: 0 });
    }
});

test('INS estimates ignore position fixes, including their timestamps, throughout the session', () => {
    const sim = simulation();
    sim.filter.startCalibration(sim.time, { ins: true });
    const unrelatedFix = { timestamp: 1700000000000, east: -200, north: 0, accuracy: 0.1 };
    sim.run(400);
    assert.deepEqual(sim.filter.updatePosition(unrelatedFix), sim.state);
    assert.equal(sim.state.calibration, 'collecting');
    sim.run(600);
    assert.equal(sim.state.calibration, 'calibrated');
    sim.run(1300, () => [0.6, 0]);
    assert.ok(sim.state.active);
    const before = sim.state;
    assert.deepEqual(sim.filter.updatePosition(unrelatedFix), before);
    sim.fix(0, 0, 0.1);
    sim.run(3000);
    const coasting = sim.state;
    assert.deepEqual(sim.fix(-10, 0, 0.1), coasting);
    assert.equal(sim.filter.positionAnchor, null);

    // Let an unobserved speed fade, then start moving again in the same session.
    sim.run(60000);
    assert.equal(sim.state.active, false);
    assert.equal(sim.state.calibration, 'calibrated');
    sim.run(1300, () => [0, -0.15]);
    assert.ok(sim.state.north < -0.1);
});

test('INS and aircraft ground calibration profiles stay separate', () => {
    const sim = simulation();
    for (const ins of [false, true, false]) {
        sim.filter.startCalibration(sim.time, { ins });
        assert.equal(sim.filter.profile, null);
        sim.run(4000);
        assert.equal(sim.state.calibration, 'calibrated');
    }
});

test('INS integrates locally and resumes forwarding acceleration only after returning to flight', () => {
    const blocks = [];
    const sim = simulation(20, { onAccelerationBlock: block => blocks.push(block) });
    sim.filter.startCalibration(sim.time, { ins: true });
    sim.run(1000);
    sim.run(1300, () => [0.2, 0]);
    assert.ok(sim.state.east > 0.15);
    assert.equal(blocks.length, 0);
    sim.filter.startInFlight(sim.time);
    assert.equal(sim.state.active, false);
    sim.run(1000, () => [0.2, 0]);
    assert.ok(blocks.length > 0);
    assert.ok(blocks.every(block => Math.abs(block.east - 0.2) < 1e-8));
});

test('position noise and a sustained course with quiet IMU cannot start a vector', () => {
    const sim = simulation();
    for (let i = 0; i < 30; i++) {
        sim.run(1000);
        const state = sim.fix(i * 4 + Math.sin(i), Math.cos(i));
        assert.equal(state.active, false);
        assert.equal(state.speed, 0);
    }
});

test('position corrections never rotate a vector and cannot sustain it indefinitely', () => {
    const sim = simulation();
    sim.run(840);
    sim.run(1400, () => [1, 0]);
    for (let i = 0; i < 15; i++) {
        sim.run(1000);
        sim.fix(i * 1.4, i < 3 ? 5 : 0);
        assert.equal(sim.state.north, 0);
    }
    assert.equal(sim.state.active, false);
});

test('GPS can constrain excessive speed, wrong-direction fixes cannot turn the arrow', () => {
    const sim = simulation();
    sim.run(840);
    sim.run(1400, () => [1, 0]);
    sim.fix(0, 0, 0.1);
    sim.run(3000);
    const before = sim.state.speed;
    sim.fix(0, 20, 0.1);
    assert.ok(sim.state.speed < before && sim.state.east > 0);
    assert.equal(sim.state.north, 0);
});

test('short impulses and normal rotor-like oscillation do not trigger the trend', () => {
    const sim = simulation();
    sim.run(1000);
    const bump = sim.run(60, () => [3, 0]);
    const vibration = sim.run(6000, t => [1.1 * Math.sin(2 * Math.PI * 4.5 * t),
        0.6 * Math.cos(2 * Math.PI * 9 * t)]);
    assert.ok([...bump, ...vibration].every(s => !s.active));
    sim.run(20, () => [18, 0]);
    assert.equal(sim.state.quality, 'uncertain');
});

test('severe vibration discards an existing trend; turns alone provide no translation', () => {
    const sim = simulation();
    sim.run(1000, () => [1, 0]);
    assert.ok(sim.state.active);
    sim.run(1000, t => [5 * Math.sin(2 * Math.PI * 7 * t), 0]);
    assert.equal(sim.state.quality, 'uncertain');
    assert.equal(sim.state.active, false);
    sim.run(2000, () => [0, 0, 40]);
    assert.equal(sim.state.active, false);
});

test('calibration measures earth-axis bias and rotor noise and survives resetting the trend', () => {
    const sim = simulation();
    const resting = t => [0.2 + 0.5 * Math.sin(t * 2 * Math.PI * 9), 0.04];
    sim.filter.startCalibration(sim.time);
    sim.run(1700, resting);
    assert.equal(sim.state.quality, 'calibrating');
    assert.ok(sim.state.calibrationProgress > 0.4 && sim.state.calibrationProgress < 0.6);
    sim.run(2300, resting);
    assert.equal(sim.state.calibration, 'calibrated');
    sim.filter.reset();
    const states = sim.run(3500, resting);
    assert.ok(states.every(s => !s.active));
    assert.equal(sim.state.calibration, 'calibrated');
    sim.run(2000, t => [resting(t)[0], 0.8]);
    assert.ok(sim.state.north > 1.2 && Math.abs(sim.state.east) < 0.15);
});

test('moving during a requested calibration and an incomplete stream report failure', () => {
    const sim = simulation();
    sim.filter.startCalibration(sim.time);
    sim.run(4200, () => [0.6, 0]);
    assert.equal(sim.state.calibration, 'failed');
    sim.filter.startCalibration(sim.time);
    sim.run(500, () => [0, 0, 45]);
    assert.equal(sim.state.calibration, 'failed');
    sim.filter.startCalibration(sim.time);
    assert.equal(sim.filter.getState(sim.time + 8000).calibration, 'failed');
});

test('a dropout hides the trend and resuming cannot integrate across the gap', () => {
    const sim = simulation();
    sim.run(1200, () => [2, 0]);
    assert.ok(sim.state.active);
    const stale = sim.filter.getState(sim.time + 700);
    assert.equal(stale.quality, 'stale');
    assert.equal(stale.active, false);
    const resumed = sim.filter.updateMotion({timestamp: sim.time + 1500, east: 1, north: 0});
    assert.equal(resumed.quality, 'uncertain');
    assert.equal(resumed.active, false);
});

test('speed above the display limit remains in the estimate throughout braking', () => {
    for (const airborne of [false, true]) {
        const sim = simulation();
        if (airborne) sim.filter.startInFlight(sim.time);
        else sim.filter.startCalibration(sim.time);
        sim.run(4200);
        sim.run(16800, () => [-0.48, 0.64]);
        assert.ok(Math.abs(sim.state.speed - 13.44) < 0.15);
        assert.ok(Math.abs(sim.state.east / sim.state.north + 0.75) < 1e-8);
        sim.run(2520, () => [0.48, -0.64]);
        assert.ok(Math.abs(sim.state.speed - 11.424) < 0.15);
        sim.run(3500, () => [0.48, -0.64]);
        assert.ok(Math.abs(sim.state.speed - 8.624) < 0.15);
    }
});

test('airborne start discards ground bias and quiet motion or GPS cannot establish a speed', () => {
    const sim = simulation();
    sim.filter.startCalibration(sim.time);
    sim.run(4000, () => [0.2, 0]);
    assert.ok(sim.filter.profile.east > 0.19);
    const start = sim.filter.startInFlight(sim.time);
    assert.equal(start.calibration, 'in-flight');
    assert.equal(start.relative, true);
    assert.equal(start.observed, false);
    assert.equal(sim.filter.profile, null);
    for (let i = 0; i < 6; i++) {
        sim.run(1000, () => [0.07, 0]);
        const state = sim.fix(3 * i, 0);
        assert.equal(state.quality, 'good');
        assert.equal(state.observed, false);
        assert.equal(state.active, false);
    }
    sim.run(160, () => [2, 0]);
    sim.run(800);
    assert.equal(sim.state.observed, false);
});

test('airborne impulse is a recent delta-v, independent of GPS and hidden when evidence expires', () => {
    const sim = simulation();
    sim.filter.startInFlight(sim.time);
    sim.run(1400, () => [0, -0.8]);
    const change = sim.state;
    assert.equal(change.relative, true);
    assert.ok(change.observed && change.active && change.north < -0.9);
    sim.fix(0, 0);
    sim.run(1000);
    const beforeFix = sim.state;
    const afterFix = sim.fix(0, 8);
    assert.equal(afterFix.relative, true);
    assert.equal(afterFix.north, beforeFix.north);
    sim.run(3500);
    assert.equal(sim.state.observed, false);
    assert.equal(sim.state.active, false);
    sim.run(1400, () => [0, 0.8]);
    assert.ok(sim.state.observed && sim.state.relative);
    assert.ok(Math.abs(sim.state.north) < 0.15);
    assert.equal(sim.filter.getState(sim.time + 800).observed, false);
    sim.filter.reset();
    assert.equal(sim.state.relative, true);
    assert.equal(sim.state.observed, false);
    sim.filter.startCalibration(sim.time);
    sim.run(4000);
    assert.equal(sim.state.relative, false);
    assert.equal(sim.state.observed, true);
});

test('acceleration is independent of velocity while accelerating, coasting, and braking', () => {
    const sim = simulation();
    sim.filter.startInFlight(sim.time);
    assert.equal(sim.state.acceleration, null);
    sim.run(700);
    assert.equal(sim.state.observed, false);
    assert.deepEqual(sim.state.acceleration, { east: 0, north: 0 });
    const initial = sim.run(700, () => [0.8, 0.6]);
    assert.ok(initial.some(s => s.acceleration?.east > 0.5 && !s.active));
    sim.run(1300, () => [0.8, 0.6]);
    assert.ok(Math.abs(sim.state.acceleration.east - 0.8) < 1e-8);
    assert.ok(Math.abs(sim.state.acceleration.north - 0.6) < 1e-8);
    sim.run(700);
    assert.ok(sim.state.active);
    assert.deepEqual(sim.state.acceleration, { east: 0, north: 0 });
    sim.run(700, () => [-0.8, -0.6]);
    assert.ok(sim.state.east > 0 && sim.state.north > 0);
    assert.ok(sim.state.acceleration.east < -0.7 && sim.state.acceleration.north < -0.5);
    assert.deepEqual(sim.fix(200, 400).acceleration, sim.state.acceleration);
});

test('short jolts and vibration cannot displace the acceleration marker', () => {
    for (const phase of [0, 60, 120]) {
        const sim = simulation();
        sim.run(720 + phase);
        const jolt = sim.run(80, () => [1.5, 0.5]);
        const settling = sim.run(700);
        const vibration = sim.run(5000, t => [1.1 * Math.sin(2 * Math.PI * 4.5 * t),
            0.6 * Math.cos(2 * Math.PI * 9 * t)]);
        for (const state of [...jolt, ...settling, ...vibration]) {
            assert.deepEqual(state.acceleration, { east: 0, north: 0 });
        }
    }
});

test('acceleration honors calibrated bias and clears on noise, dropout, recalibration and reset', () => {
    const sim = simulation();
    const bias = () => [0.2, -0.15];
    sim.filter.startCalibration(sim.time);
    assert.ok(sim.run(2400, bias).every(s => s.acceleration === null));
    sim.run(1600, bias);
    assert.deepEqual(sim.state.acceleration, { east: 0, north: 0 });
    sim.run(1000, () => [0.7, -0.35]);
    assert.ok(Math.abs(sim.state.acceleration.east - 0.5) < 1e-8);
    assert.ok(Math.abs(sim.state.acceleration.north + 0.2) < 1e-8);
    sim.run(1000, t => [5 * Math.sin(2 * Math.PI * 7 * t), 0]);
    assert.equal(sim.state.acceleration, null);
    sim.run(1500, bias);
    assert.deepEqual(sim.state.acceleration, { east: 0, north: 0 });
    assert.equal(sim.filter.getState(sim.time + 800).acceleration, null);
    assert.equal(sim.filter.updateMotion({ timestamp: sim.time + 800, east: 1, north: 0 }).acceleration, null);
    assert.equal(sim.filter.startCalibration(sim.time + 800).acceleration, null);
    sim.filter.reset();
    assert.equal(sim.state.acceleration, null);
});
