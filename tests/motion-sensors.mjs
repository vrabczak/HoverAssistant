import assert from 'node:assert/strict';
import test from 'node:test';
import { MotionSensorManager } from '../src/core/MotionSensorManager.js';
import { normalizeHeading, signedAngle } from '../src/core/MagneticHeading.js';

function fixture() {
    let now = 0;
    let watchdog;
    let up;
    const target = Object.assign(new EventTarget(), {
        DeviceMotionEvent: {}, DeviceOrientationEvent: {}, isSecureContext: true,
        performance: { now: () => now, timeOrigin: 1700000000000 },
        setInterval(fn) { watchdog = fn; return 1; },
        clearInterval() { watchdog = null; }
    });
    const samples = [];
    const headings = [];
    let interruptions = 0;
    const manager = new MotionSensorManager({
        onSample: s => samples.push(s), onUnavailable: () => interruptions++,
        onHeading: (heading, reset) => headings.push({ heading, reset })
    }, target);
    function emit(type, time, values) {
        now = time;
        const event = Object.assign(new Event(type), values);
        Object.defineProperty(event, 'timeStamp', { value: time });
        target.dispatchEvent(event);
    }
    return {
        target, manager, samples, headings, interruptions: () => interruptions,
        attitude(time, alpha, beta, gamma, absolute = false, compass = {}) {
            const b = beta * Math.PI / 180, g = gamma * Math.PI / 180;
            up = [-Math.cos(b) * Math.sin(g), Math.sin(b), Math.cos(b) * Math.cos(g)];
            emit('deviceorientation', time, { alpha, beta, gamma, absolute, ...compass });
        },
        absolute(time, alpha, beta = 0, gamma = 0) {
            emit('deviceorientationabsolute', time, { alpha, beta, gamma, absolute: true });
        },
        move(time, x, y, z, rate = 0, polarity = 1) {
            const [alpha, beta, gamma] = Array.isArray(rate) ? rate : [rate, 0, 0];
            emit('devicemotion', time, {
                acceleration: { x, y, z },
                rotationRate: { alpha, beta, gamma },
                accelerationIncludingGravity: {
                    x: x + polarity * up[0] * 9.81, y: y + polarity * up[1] * 9.81,
                    z: z + polarity * up[2] * 9.81
                }
            });
        },
        tick(time) { now = time; watchdog?.(); }
    };
}

function magneticHeading(f) {
    return normalizeHeading(f.manager.compass.origin + f.headings.at(-1).heading);
}

test('only a valid magnetic reference aligns relative attitude, including a landscape mount', () => {
    const f = fixture();
    f.target.screen = { orientation: { angle: 90 } };
    f.manager.startInFlight();
    f.attitude(0, 170, 0, 0);
    f.attitude(10, 170, 0, 0, false, { webkitCompassHeading: 42, webkitCompassAccuracy: -1 });
    f.attitude(20, 170, 0, 0, false, { webkitCompassHeading: -1 });
    assert.equal(f.manager.compass.origin, null);
    f.absolute(30, 60);
    assert.ok(Math.abs(magneticHeading(f) - 30) < 1e-8);
    f.attitude(40, 160, 0, 0);
    f.absolute(50, 180); // Magnetic spike with no corresponding turn.
    assert.ok(Math.abs(magneticHeading(f) - 40) < 1e-8);
    assert.equal(f.headings.filter(h => h.reset).length, 0);
    f.manager.startINS();
    f.attitude(60, 160, 0, 0, false, { webkitCompassHeading: 340, webkitCompassAccuracy: 5 });
    assert.ok(Math.abs(magneticHeading(f) - 70) < 1e-8);
    f.manager.stop();
    f.absolute(70, 5);
    assert.equal(f.manager.axes, null);
});

test('a compass-first start transitions to relative attitude without changing the displayed direction', () => {
    const f = fixture();
    f.manager.startInFlight();
    f.absolute(0, 1);
    assert.equal(magneticHeading(f), 359);
    f.attitude(10, 80, 0, 0);
    assert.equal(magneticHeading(f), 359);
    f.move(30, 0, 0, 0, [0, 0, -75]);
    assert.ok(Math.abs(magneticHeading(f) - 0.5) < 1e-8, 'gyro crosses north between attitude events');
    f.attitude(40, 78.5, 0, 0);
    assert.ok(Math.abs(magneticHeading(f) - 0.5) < 1e-8, 'attitude cannot count the same interval again');
});

test('slow drift across magnetic north is corrected at different sample rates without moving the magnetic origin', () => {
    for (const interval of [20, 100, 200]) {
        const f = fixture();
        f.manager.startInFlight();
        const compass = { webkitCompassHeading: 359, webkitCompassAccuracy: 4 };
        for (let t = 0; t <= 60000; t += interval) {
            // A relative yaw error of 0.1 degree per second for 30 s, then steady.
            f.attitude(t, 100 - Math.min(t, 30000) / 10000, 0, 0, false, compass);
            assert.equal(f.manager.compass.origin, 359);
            if (t === 30000) assert.ok(Math.abs(signedAngle(magneticHeading(f) - 359)) < 0.65);
        }
        assert.ok(Math.abs(signedAngle(magneticHeading(f) - 359)) < 0.01);
    }
});

test('absolute-only devices track a gyro turn through a magnetic spike', () => {
    const f = fixture();
    f.manager.startINS();
    for (let t = 0; t <= 1040; t += 20) {
        const angle = Math.max(0, t - 40) * 0.02;
        f.attitude(t, t === 500 ? 170 : 350 - angle, 0, 0, true);
        f.move(t, 0, 0, 0, [0, 0, t <= 40 ? 0 : -20]);
        assert.ok(Math.abs(magneticHeading(f) - 10 - angle) < 0.1, 'turn at ' + t);
    }
});

function assertAxes(s, east, north, up) {
    for (const [actual, expected] of [[s.east, east], [s.north, north], [s.up, up]]) {
        assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} differs from ${expected}`);
    }
}

test('permission requested for both APIs in the original gesture; denied/unavailable is optional', async () => {
    const { target, manager } = fixture();
    const calls = [];
    target.DeviceMotionEvent.requestPermission = () => { calls.push('motion'); return Promise.resolve('granted'); };
    target.DeviceOrientationEvent.requestPermission = () => { calls.push('attitude'); return Promise.resolve('denied'); };
    const result = manager.requestPermission();
    assert.deepEqual(calls, ['attitude', 'motion']);
    assert.equal(await result, false);
    target.DeviceOrientationEvent = {};
    assert.equal(await manager.requestPermission(), true);
    target.DeviceMotionEvent.requestPermission = () => Promise.reject(new Error('Motion denied'));
    assert.equal(await manager.requestPermission(), true);
    target.DeviceMotionEvent = undefined;
    assert.equal(await manager.requestPermission(), true);
    target.isSecureContext = false;
    assert.equal(await manager.requestPermission(), false);
});

test('flat: selected heading calibrates yaw; subsequent yaw rotates horizontal axes', () => {
    const f = fixture();
    f.manager.start(90);
    f.attitude(0, 123, 0, 0);
    f.move(10, 0, 2, 3);
    assertAxes(f.samples.at(-1), 2, 0, 3);
    f.attitude(20, 213, 0, 0);
    f.move(30, 0, 2, 3);
    assertAxes(f.samples.at(-1), 0, 2, 3);
    assert.equal(f.samples.at(-1).timestamp, 30);
    assert.equal(f.samples.at(-1).rotationRate, 0);
});

test('INS mode tracks the handset without inventing motion during a wrist turn', () => {
    const f = fixture();
    f.manager.startINS();
    for (let time = 0; time <= 1000; time += 20) {
        const angle = 20 * (time / 1000) ** 2;
        const angularRate = 40 * time / 1000;
        f.attitude(time, angle, 0, 0);
        f.move(time, 0, 0, 0, [0, 0, angularRate]);
        assertAxes(f.samples.at(-1), 0, 0, 0);
    }
    assert.equal(f.samples.length, 51);
    assert.equal(f.manager.rotationalVelocityAt(1000), null);
    f.attitude(1020, 30, 0, 0);
    f.move(1020, 0, 0.3, 0);
    assertAxes(f.samples.at(-1), -0.15, 0.3 * Math.cos(Math.PI / 6), 0);
});

test('switching INS on and off clears aircraft history while retaining compass and gyro alignment', () => {
    const f = fixture();
    f.manager.startInFlight();
    f.attitude(0, 130, 0, 0, false, { webkitCompassHeading: 320 });
    f.move(20, 0, 0, 0);
    assert.ok(f.manager.rotationalVelocityAt(20));
    assert.ok(f.manager.forwardAt(20));
    f.manager.setMotionProfile(false, true);
    assert.equal(f.manager.forwardAt(20), null);
    assert.equal(f.manager.rotationalVelocityAt(20), null);
    f.attitude(40, 100, 0, 0);
    f.move(60, 0, 0, 0);
    assert.ok(Math.abs(magneticHeading(f) - 350) < 1e-8);
    assert.equal(f.manager.forwardAt(60), null);
    assert.equal(f.manager.rotationalVelocityAt(60), null);
    f.manager.setMotionProfile(true, false);
    f.attitude(80, 80, 0, 0);
    f.move(100, 0, 0, 0);
    assert.ok(Math.abs(magneticHeading(f) - 10) < 1e-8);
    assert.ok(f.manager.forwardAt(100));
    assert.ok(f.manager.rotationalVelocityAt(100));
    assert.equal(f.headings.filter(h => h.reset).length, 0);
});

test('INS mode recovers a local frame after a long interruption and a provider change', () => {
    const f = fixture();
    f.manager.startINS();
    f.attitude(0, 40, 0, 0);
    f.move(20, 0.1, 0, 0);
    f.manager.setCalibrationBias(f.samples.at(-1));
    f.tick(30000);
    assert.equal(f.manager.active, true);
    assert.equal(f.interruptions(), 1);
    f.attitude(30010, 170, 0, 0, true);
    f.move(30020, 0, -0.5, 0, [0, 0, 10], -1);
    const sample = f.samples.at(-1);
    assert.equal(sample.timestamp, 30020);
    assert.equal(sample.reference, 'local');
    assert.equal(f.manager.inFlight, false);
    assert.equal(f.manager.ins, true);
    assert.equal(f.manager.forwardAt(30020), null);
    assert.equal(f.headings.filter(h => h.reset).length, 1);
    // The gyro advances the orientation 0.1° since the last attitude event.
    const angle = 0.1 * Math.PI / 180;
    assertAxes(sample, -0.5 * Math.sin(angle), 0.5 * Math.cos(angle), 0);

    f.manager.stop();
    f.attitude(30030, 200, 0, 0);
    f.move(30040, 1, 0, 0);
    assert.equal(f.samples.length, 2);
    assert.equal(f.manager.ins, false);
});

test('upright camera mount, roll and pitch, with signed acceleration in all three axes', () => {
    const f = fixture();
    f.manager.start(0);
    f.attitude(0, 17, 90, 0);
    f.move(10, -1, 2, -3);
    assertAxes(f.samples.at(-1), -1, 3, 2);
    f.attitude(20, 17, 30, 60);
    f.move(30, 1, 0, 0);
    assertAxes(f.samples.at(-1), 0.5, Math.sin(Math.PI / 3) * 0.5, -0.75);
});

test('rejects missing gyro/linear acceleration; stable attitude can outlive attitude events', () => {
    const f = fixture();
    f.manager.start(0);
    f.attitude(0, 0, 0, 0);
    for (let t = 20; t <= 2200; t += 20) f.move(t, 0, 0, 0, [0, t % 40 ? 2 : -2, 0]);
    assert.equal(f.samples.length, 110);
    f.manager.calibrate(180);
    f.move(2220, 0, 1, 0);
    assertAxes(f.samples.at(-1), 0, -1, 0);
    f.move(2240, 0, 1, 0, 150);
    f.move(2260, 0, 1, 0, 150);
    assert.equal(f.samples.length, 111);
    assert.equal(f.interruptions(), 1);
    f.attitude(2270, 5, 0, 0);
    f.move(2280, 1, 0, 0, null);
    f.attitude(2290, 5, 0, 0);
    f.move(2300, 1, null, 0);
    assert.equal(f.samples.length, 111);
    f.move(2320, 1, 0, 0);
    assert.equal(f.samples.length, 112);
});

test('flat and upright landscape mounts, Core Motion polarity, gravity consistency', () => {
    const f = fixture();
    f.target.screen = { orientation: { angle: 90 } };
    f.manager.start(0);
    f.attitude(0, 0, 0, 0);
    f.move(10, -2, 0, 3, 0, -1);
    assertAxes(f.samples.at(-1), 0, 2, -3);
    f.move(20, -2, 0, 3, 0, 1);
    assert.equal(f.samples.length, 1);
    f.manager.start(0);
    f.attitude(30, 0, 0, -90); // upright with +Y horizontal and rear camera forward
    f.move(40, 2, 0, -3);
    assertAxes(f.samples.at(-1), 0, 3, 2);
});

test('a ground reference loss starts a local frame until a fresh ground calibration', () => {
    const f = fixture();
    f.manager.start(0);
    f.attitude(0, 0, 0, 0);
    f.move(10, 1, 0, 0);
    f.tick(2500);
    f.attitude(2510, 200, 0, 0);
    f.move(2520, 1, 0, 0);
    assert.deepEqual(f.samples.map(s => s.reference), ['true', 'local']);
    f.manager.start(0);
    f.attitude(2525, 200, 0, 0);
    f.move(2530, 1, 0, 0);
    assert.equal(f.samples.at(-1).reference, 'true');
    f.attitude(2540, 205, 0, 0, true);
    f.move(2550, 1, 0, 0);
    assert.equal(f.samples.at(-1).reference, 'local');
    assert.equal(f.headings.filter(h => h.reset).length, 2);
    f.manager.stop();
    f.attitude(2560, 5, 0, 0);
    f.move(2570, 1, 0, 0);
    assert.equal(f.samples.length, 4);
});

test('body-fixed bias stays constant for estimators after yaw, pitch and roll', () => {
    const f = fixture();
    f.manager.start(37);
    f.attitude(0, 77, 29, -17);
    f.move(10, -0.2, 0.04, -0.12, 0, -1);
    const bias = f.samples.at(-1);
    f.manager.setCalibrationBias(bias);
    f.attitude(20, 257, 29, -17);
    f.move(30, -0.2, 0.04, -0.12, 0, -1);
    assertAxes(f.samples.at(-1), bias.east, bias.north, bias.up);
    f.attitude(40, 100, -65, 50);
    f.move(50, -0.2, 0.04, -0.12, 0, -1);
    assertAxes(f.samples.at(-1), bias.east, bias.north, bias.up);
    f.manager.setCalibrationBias(null);
    f.move(60, -0.2, 0.04, -0.12, 0, -1);
    assert.ok(Math.abs(f.samples.at(-1).up - bias.up) > 0.1);
});

test('ground calibration in local axes starts at zero and compensates device bias', () => {
    const f = fixture();
    f.manager.start();
    f.attitude(0, 130, 0, 0, true);
    f.move(20, 0.1, 0.2, 0);
    const bias = f.samples.at(-1);
    assert.equal(bias.reference, 'local');
    assert.ok(Math.abs(bias.heading) < 1e-8);
    f.manager.setCalibrationBias(bias);
    f.attitude(40, 40, 0, 0, true);
    f.move(60, 0.1, 0.2, 0);
    const turned = f.samples.at(-1);
    assert.equal(turned.reference, 'local');
    assert.ok(Math.abs(turned.heading - 90) < 1e-8);
    assertAxes(turned, bias.east, bias.north, bias.up);
});

test('a stream of null gyro events cannot preserve relative alignment across an outage', () => {
    const f = fixture();
    f.manager.start(45);
    f.attitude(0, 0, 0, 0);
    f.move(20, 1, 0, 0);
    for (let t = 40; t < 3000; t += 20) f.move(t, 1, 0, 0, null);
    f.attitude(3000, 20, 0, 0);
    f.move(3020, 1, 0, 0);
    assert.deepEqual(f.samples.map(s => s.reference), ['true', 'local']);
    assert.ok(Math.abs(f.samples.at(-1).heading) < 1e-8);
    assert.equal(f.headings.filter(h => h.reset).length, 1);
});

test('flat heading follows attitude without acceleration or gyro and survives motion outages', () => {
    const f = fixture();
    f.target.screen = { orientation: { angle: 90 } };
    f.manager.startInFlight();
    f.attitude(0, 100, 0, 0);
    assert.ok(Math.abs(f.headings.at(-1).heading) < 1e-8);
    // Motions have no usable gyro or acceleration. Fresh orientations still
    // span the two-second outage and keep the original relative reference.
    for (let t = 100; t <= 3000; t += 100) {
        f.attitude(t, 100 - t / 100, 0, 0);
        f.move(t + 10, null, null, null, null);
    }
    assert.equal(f.samples.length, 0);
    assert.equal(f.headings.filter(h => h.reset).length, 0);
    assert.ok(Math.abs(f.headings.at(-1).heading - 30) < 1e-8);
    f.tick(3400);
    assert.deepEqual(f.headings.at(-1), { heading: null, reset: false });
    f.attitude(3500, 60, 0, 0);
    assert.ok(Math.abs(f.headings.at(-1).heading - 40) < 1e-8);
    f.tick(6000);
    f.attitude(6010, 172, 0, 0, true);
    assert.equal(f.headings.filter(h => h.reset).length, 1);
    assert.ok(Math.abs(f.headings.at(-1).heading) < 1e-8);
});

test('unobserved rotation hides HDG until the next attitude in the same frame', () => {
    const f = fixture();
    f.manager.start(355);
    f.attitude(0, 20, 0, 0);
    f.move(50, 0, 0, 0, 80);
    assert.deepEqual(f.headings.at(-1), { heading: null, reset: false });
    f.attitude(75, 10, 0, 0);
    assert.ok(Math.abs(f.headings.at(-1).heading - 5) < 1e-8);
    assert.equal(f.headings.filter(h => h.reset).length, 0);
});

test('flat and upright mounts report the aligned heading during a pure turn', () => {
    for (const pitch of [0, 90]) {
        const f = fixture();
        f.manager.start(37);
        f.attitude(0, 20, pitch, 0);
        f.move(20, 0, 0, 0);
        assert.ok(Math.abs(f.samples.at(-1).heading - 37) < 1e-8);
        f.attitude(40, 110, pitch, 0); // positive alpha is a counterclockwise world rotation
        f.move(60, 0, 0, 0);
        assert.ok(Math.abs(f.samples.at(-1).heading - 307) < 1e-8);
        assertAxes(f.samples.at(-1), 0, 0, 0);
        f.attitude(80, 110, 90 - pitch, 0);
        f.move(100, 0, 0, 0);
        assert.equal(f.samples.at(-1).heading, null);
    }
});

test('airborne session starts on the nose without a manual heading or a stationary sample', () => {
    for (const absolute of [false, true]) {
        const f = fixture();
        f.manager.startInFlight();
        f.attitude(0, 130, 0, 0, absolute);
        f.move(20, 1, 2, 0);
        assertAxes(f.samples.at(-1), 1, 2, 0);
        assert.equal(f.samples.at(-1).reference, 'local');
        assert.ok(Math.abs(f.samples.at(-1).heading) < 1e-8);
        f.manager.setCalibrationBias(f.samples.at(-1)); // Airborne samples cannot calibrate bias.
        f.attitude(40, 40, 0, 0, absolute);
        f.move(60, 0, 2, 0);
        assertAxes(f.samples.at(-1), 2, 0, 0);
        assert.ok(Math.abs(f.samples.at(-1).heading - 90) < 1e-8);
        f.manager.start(37);
        f.attitude(80, 40, 0, 0, absolute);
        f.move(100, 0, 2, 0);
        assert.equal(f.samples.at(-1).reference, 'true');
        assert.ok(Math.abs(f.samples.at(-1).heading - 37) < 1e-8);
    }
});

test('airborne local axes re-anchor after a gap, null gyro stream or provider change', () => {
    for (const failure of ['gap', 'null', 'frame']) {
        const f = fixture();
        f.manager.startInFlight();
        f.attitude(0, 0, 90, 0);
        f.move(20, 0, 0, 0);
        f.attitude(40, 280, 90, 0);
        f.move(60, 0, 0, -1);
        assert.ok(Math.abs(f.samples.at(-1).heading - 80) < 1e-8);
        if (failure === 'null') {
            for (let t = 80; t < 3000; t += 20) f.move(t, 0, 0, -1, null);
        } else if (failure === 'gap') {
            f.tick(2600);
        }
        const t = failure === 'frame' ? 100 : 3000;
        f.attitude(t, 197, 90, 0, failure === 'frame');
        assert.ok(f.interruptions() >= 1);
        f.move(t + 20, 0, 0, -1);
        assert.equal(f.samples.at(-1).timestamp, t + 20);
        assert.ok(Math.abs(f.samples.at(-1).heading) < 1e-8);
        assertAxes(f.samples.at(-1), 0, 1, 0);
    }
});

test('four-metre pilot arm removes yaw and pitch accelerations while preserving actual translation', () => {
    const rad = Math.PI / 180;
    for (const axis of ['pitch', 'yaw']) {
        for (const polarity of [1, -1]) {
            const f = fixture();
            f.manager.startInFlight();
            // A smooth turn about the CG, including acceleration and braking.
            // The CG concurrently accelerates along three fixed world axes.
            const total = 2.4, peakRate = 0.65, east = 0.61, north = -0.27, up = 0.34;
            for (let ms = 0; ms <= 2600; ms += 20) {
                const t = Math.max(0, Math.min(total, (ms - 100) / 1000));
                const phase = 2 * Math.PI * t / total;
                const angle = peakRate * (t - total * Math.sin(phase) / (2 * Math.PI)) / 2;
                const omega = peakRate * (1 - Math.cos(phase)) / 2;
                const angularAcceleration = peakRate * Math.PI / total * Math.sin(phase);
                const c = Math.cos(angle), s = Math.sin(angle), radial = -4 * omega ** 2;
                if (axis === 'pitch') {
                    f.attitude(ms, 0, angle / rad, 0);
                    f.move(ms, polarity * east, polarity * (c * north + s * up + radial),
                        polarity * (-s * north + c * up + 4 * angularAcceleration), [omega / rad, 0, 0], polarity);
                } else {
                    f.attitude(ms, angle / rad, 0, 0);
                    f.move(ms, polarity * (c * east + s * north - 4 * angularAcceleration),
                        polarity * (-s * east + c * north + radial), polarity * up, [0, 0, omega / rad], polarity);
                }
                const sample = f.samples.at(-1);
                assert.equal(sample?.timestamp, ms);
                const armUp = f.manager.rotationalVelocityAt(ms).up;
                assert.ok(Math.abs(armUp - (axis === 'pitch' ? 4 * omega * c : 0)) < 1e-6);
                const error = Math.hypot(sample.east - east, sample.north - north, sample.up - up);
                assert.ok(error < 0.003, `${axis} acceleration error of ${error} at ${ms} ms`);
            }
        }
    }
});

test('steady yaw in a banked landscape mount removes radial acceleration and restarts after a rate gap', () => {
    const f = fixture(), rad = Math.PI / 180;
    f.target.screen = { orientation: { angle: 90 } };
    f.manager.startInFlight();
    const roll = 20 * rad, omega = 0.5;
    // Rz(yaw) Ry(roll). The rotation axis in device coordinates is
    // (-sin roll, 0, cos roll); the landscape nose and pilot arm point along +X.
    const s = Math.sin(roll), c = Math.cos(roll);
    const rates = [-s * omega / rad, 0, c * omega / rad];
    function turn(ms) {
        f.attitude(ms, (ms / 1000) * omega / rad, 0, 20);
        f.move(ms, -4 * c * c * omega ** 2, 0, -4 * s * c * omega ** 2, rates);
    }
    for (let time = 0; time <= 1000; time += 20) {
        turn(time);
        if (time < 60) assert.equal(f.samples.length, 0);
        else {
            const sample = f.samples.at(-1);
            assert.equal(sample.timestamp, time);
            assert.ok(Math.hypot(sample.east, sample.north, sample.up) < 0.001);
        }
    }
    f.move(1020, 1, 0, 0, null);
    turn(1040);
    assert.equal(f.samples.at(-1).timestamp, 1000);
    for (let time = 1060; time <= 1120; time += 20) turn(time);
    assert.equal(f.samples.at(-1).timestamp, 1120);
    turn(1600);
    assert.equal(f.samples.at(-1).timestamp, 1120);
});

test('GPS fixes use signed arm velocity at measurement time, including between gyro samples', () => {
    const f = fixture();
    f.manager.startInFlight();
    const omega = 0.5, rate = omega * 180 / Math.PI;
    for (let ms = 0; ms <= 4500; ms += 20) {
        f.attitude(ms, 53 + rate * ms / 1000, 0, 0);
        f.move(ms, 0, -4 * omega ** 2, 0, [0, 0, rate]);
    }
    // The local forward unit vector is (-sin(yaw), cos(yaw)).
    for (const ms of [1500, 1510, 4500]) {
        const { east, north } = f.manager.rotationalVelocityAt(ms);
        const yaw = omega * ms / 1000;
        assert.ok(Math.abs(east + 4 * omega * Math.cos(yaw)) < 0.0001);
        assert.ok(Math.abs(north + 4 * omega * Math.sin(yaw)) < 0.0001);
    }
    assert.equal(f.manager.rotationalVelocityAt(300), null);
    assert.equal(f.manager.rotationalVelocityAt(NaN), null);
    assert.deepEqual(f.manager.rotationalVelocityAt(4520), f.manager.rotationalVelocityAt(4500));
    assert.equal(f.manager.rotationalVelocityAt(4600), null);
    f.move(4520, 0, 0, 0, null);
    assert.equal(f.manager.rotationalVelocityAt(4500), null);
    f.attitude(4540, 90, 0, 0);
    f.move(4540, 0, 0, 0);
    assert.equal(f.manager.rotationalVelocityAt(4520), null);
    const stopped = f.manager.rotationalVelocityAt(4540);
    assert.equal(Math.hypot(stopped.east, stopped.north), 0);
    f.attitude(4560, 90, 0, 0, true);
    assert.equal(f.manager.rotationalVelocityAt(4540), null);
    f.move(4560, 0, 0, 0);
    assert.ok(f.manager.rotationalVelocityAt(4560));
    f.manager.stop();
    assert.equal(f.manager.rotationalVelocityAt(4560), null);
});

test('forward history follows pitch, retains dated observations and rejects a lost frame', () => {
    const f = fixture();
    f.manager.startInFlight();
    f.attitude(0, 23, 0, 0);
    f.attitude(50, 23, 30, 0);
    const initial = f.manager.forwardAt(0), pitched = f.manager.forwardAt(50);
    assertAxes(initial, 0, 1, 0);
    assertAxes(pitched, 0, Math.cos(Math.PI / 6), 0.5);
    assert.ok(Math.abs(f.manager.forwardAt(25).up - Math.sin(Math.PI / 12)) < 1e-8);
    f.move(100, 0, 0, 0, 80);
    assert.equal(f.manager.forwardAt(100), null);
    f.attitude(120, 25, 30, 0, true);
    assert.equal(f.manager.forwardAt(50), null);
    assert.ok(f.manager.forwardAt(120));
});

test('a smooth turn reported by attitude with a stuck gyro cannot drive an inertial trend', () => {
    for (const interval of [20, 50, 100]) {
        const f = fixture();
        f.manager.startInFlight();
        for (let t = 0; t <= 1000; t += interval) {
            f.attitude(t, 30 * t / 1000, 0, 0);
            f.move(t, 0, -4 * (Math.PI / 6) ** 2, 0);
        }
        assert.ok(f.samples.at(-1).timestamp <= 2 * interval);
        assert.ok(f.interruptions() > 0);
        // A subsequent steady pose and valid motion resume normally.
        for (let t = 1000 + interval; t <= 1600; t += interval) {
            f.attitude(t, 30, 0, 0);
            f.move(t, 0, 0, 0);
        }
        assert.equal(f.samples.at(-1).timestamp, 1600);
        assertAxes(f.samples.at(-1), 0, 0, 0);
    }
});
