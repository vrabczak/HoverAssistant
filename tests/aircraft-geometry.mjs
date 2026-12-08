import assert from 'node:assert/strict';
import test from 'node:test';
import { ForwardHistory, PILOT_FORWARD_OFFSET_M } from '../src/core/AircraftGeometry.js';
import { MotionSensorManager } from '../src/core/MotionSensorManager.js';
import { MotionEstimator } from '../src/core/MotionEstimator.js';

test('time-matched nose direction crosses north and does not interpolate across a sensor outage', () => {
    const poses = new ForwardHistory();
    const direction = angle => ({ east: Math.sin(angle), north: Math.cos(angle), up: 0 });
    poses.add(100, direction(-0.15));
    poses.add(120, direction(0.15));
    assert.deepEqual(poses.at(110), { east: 0, north: 1, up: 0 });
    assert.equal(poses.at(90), null);
    poses.invalidate(130);
    poses.add(160, direction(0.8));
    assert.equal(poses.at(145), null);
    assert.equal(poses.at(260), null);
    poses.clear();
    assert.equal(poses.at(120), null);
});

// Generate the physical position of the sensor. Differentiate it to obtain
// what the tablet would measure, independently of the onboard correction.
const RAD = Math.PI / 180;
const unitAxes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const dot = (a, b) => a.reduce((sum, component, i) => sum + component * b[i], 0);

function attitude(t) {
    const u = Math.max(0, Math.min(1, (t - 5) / 4));
    const s = u ** 3 * (10 - 15 * u + 6 * u ** 2);
    return { alpha: -90 * s, beta: 12 * Math.sin(2 * Math.PI * s), gamma: 8 * Math.sin(2 * Math.PI * s) };
}

function worldAxes(t) {
    const { alpha, beta, gamma } = attitude(t);
    const [a, b, g] = [alpha, beta, gamma].map(deg => deg * RAD);
    return unitAxes.map(([x, y, z]) => {
        const x1 = x * Math.cos(g) + z * Math.sin(g), z1 = -x * Math.sin(g) + z * Math.cos(g);
        const y2 = y * Math.cos(b) - z1 * Math.sin(b), z2 = y * Math.sin(b) + z1 * Math.cos(b);
        return [x1 * Math.cos(a) - y2 * Math.sin(a), x1 * Math.sin(a) + y2 * Math.cos(a), z2];
    });
}

function flyTurn(eastAcceleration) {
    let ms = 0;
    const env = Object.assign(new EventTarget(), {
        performance: { now: () => ms }, setInterval() {}, clearInterval() {}
    });
    const estimator = new MotionEstimator();
    estimator.startCalibration(0);
    let peakError = 0, peakIndicatedAcceleration = 0, peakSpeed = 0, turnSamples = 0;
    const sensor = new MotionSensorManager({
        onUnavailable() {},
        onSample(sample) {
            const state = estimator.updateMotion(sample);
            if (ms >= 5200 && ms <= 8900) turnSamples++;
            // A stationary CG must stay quiet through both ends of the turn.
            // For real translation, measure inside the constant-acceleration interval.
            if (eastAcceleration > 0 && (ms < 5200 || ms > 8900)) return;
            peakError = Math.max(peakError, Math.hypot(sample.east - eastAcceleration, sample.north, sample.up));
            peakIndicatedAcceleration = Math.max(peakIndicatedAcceleration,
                Math.hypot(state.acceleration?.east ?? 0, state.acceleration?.north ?? 0));
            peakSpeed = Math.max(peakSpeed, state.speed);
        }
    }, env);
    sensor.start(0);
    const step = 0.0001;
    for (ms = 0; ms <= 11000; ms += 20) {
        const t = ms / 1000;
        const axes = worldAxes(t), before = worldAxes(t - step), after = worldAxes(t + step);
        const derivatives = after.map((axis, i) => axis.map((component, j) => (component - before[i][j]) / (2 * step)));
        const rate = [dot(axes[2], derivatives[1]), dot(axes[0], derivatives[2]), dot(axes[1], derivatives[0])];
        // The modeled pilot seat is four metres from the center, along device +Y.
        const accel = axes[1].map((component, i) => 4 * (after[1][i] - 2 * component + before[1][i]) / step ** 2);
        if (t >= 5 && t <= 9) accel[0] += eastAcceleration;
        const [x, y, z] = axes.map(axis => dot(axis, accel));
        sensor.handleOrientation({ timeStamp: ms, ...attitude(t) });
        sensor.handleMotion({ timeStamp: ms, acceleration: { x, y, z },
            accelerationIncludingGravity: { x: x + 9.81 * axes[0][2], y: y + 9.81 * axes[1][2], z: z + 9.81 * axes[2][2] },
            rotationRate: { alpha: rate[0] / RAD, beta: rate[1] / RAD, gamma: rate[2] / RAD } });
    }
    sensor.stop();
    return { peakError, peakIndicatedAcceleration, peakSpeed, turnSamples };
}

test('four-metre forward offset removes a simultaneous yaw, pitch and roll while preserving translation', () => {
    assert.equal(PILOT_FORWARD_OFFSET_M, 4);
    for (const translation of [0, 0.8]) {
        const flight = flyTurn(translation);
        assert.ok(flight.turnSamples >= 175, JSON.stringify(flight));
        assert.ok(flight.peakError < 0.08, JSON.stringify(flight));
        assert.ok(Math.abs(flight.peakIndicatedAcceleration - translation) < 0.08, JSON.stringify(flight));
        if (translation === 0) assert.equal(flight.peakSpeed, 0);
        else assert.ok(flight.peakSpeed > 2.7 && flight.peakSpeed < 3.3, JSON.stringify(flight));
    }
});
