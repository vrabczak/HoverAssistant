import { ForwardHistory, PILOT_FORWARD_OFFSET_M } from './AircraftGeometry.js';
import { CompassReference, normalizeHeading, signedAngle } from './MagneticHeading.js';

// The browser supplies attitude as intrinsic Z-X'-Y'' rotations and linear
// acceleration in the phone's natural (unrotated screen) coordinate system.
const RAD = Math.PI / 180;
const MAX_SAMPLE_GAP_MS = 350;
const MAX_UNOBSERVED_ROTATION_DEG = 2;
const RECALIBRATION_GAP_MS = 2000;
const ARM_WINDOW_MS = 80;
const MIN_ARM_WINDOW_MS = 60;
const MAX_GYRO_GAP_MS = 120;
const VELOCITY_HISTORY_MS = 4000;

function cross([ax, ay, az], [bx, by, bz]) {
    return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function azimuth(east, north) {
    return Math.hypot(east, north) < 0.2 ? null : normalizeHeading(Math.atan2(east, north) / RAD);
}

// Advance a fresh attitude by the small signed gyro rotation since that event.
// The existing 2° guard bounds the approximation for changing rotation axes.
function advance(vector, rotation) {
    const degrees = Math.hypot(...rotation);
    if (!degrees) return vector;
    const axis = rotation.map(d => d / degrees);
    const sin = Math.sin(degrees * RAD), cos = Math.cos(degrees * RAD);
    const perp = cross(axis, vector), along = dot(axis, vector);
    return vector.map((v, i) => cos * v + sin * perp[i] + (1 - cos) * along * axis[i]);
}

function referenceAxes(alpha, beta, gamma) {
    const ca = Math.cos(alpha * RAD), sa = Math.sin(alpha * RAD);
    const cb = Math.cos(beta * RAD), sb = Math.sin(beta * RAD);
    const cg = Math.cos(gamma * RAD), sg = Math.sin(gamma * RAD);
    // Rows of Rz(alpha) Rx(beta) Ry(gamma), device -> reference.
    return {
        east:  [ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg],
        north: [sa * cg + ca * sb * sg,  ca * cb, sa * sg - ca * sb * cg],
        up:    [-cb * sg, sb, cb * cg]
    };
}

export class MotionSensorManager {
    constructor({ onSample, onUnavailable, onHeading }, target = window) {
        this.target = target;
        this.onSample = onSample;
        this.onUnavailable = onUnavailable;
        this.onHeading = onHeading;
        this.forwardHistory = new ForwardHistory();
        this.armVelocities = [];
        this.handleMotion = this.handleMotion.bind(this);
        this.handleOrientation = this.handleOrientation.bind(this);
        this.handleAbsolute = this.handleAbsolute.bind(this);
        this.active = false;
        this.ins = false;
        this.motionGranted = false;
    }

    async requestPermission() {
        const { DeviceMotionEvent, DeviceOrientationEvent, isSecureContext } = this.target;
        if (!isSecureContext || !DeviceOrientationEvent) return false;
        // Request both during the gesture. Orientation alone can supply HDG.
        const [orientation, motion] = await Promise.all([DeviceOrientationEvent, DeviceMotionEvent].map(async api => {
            if (!api) return false;
            try {
                if (typeof api.requestPermission !== 'function') return true;
                const permission = api === DeviceOrientationEvent
                    ? api.requestPermission(true) : api.requestPermission();
                return await permission === 'granted';
            } catch {
                return false;
            }
        }));
        this.motionGranted = motion;
        return orientation;
    }

    start(headingDegrees = null) {
        this.startSession(headingDegrees, false);
    }

    startInFlight() {
        // Even "absolute" browser orientation may be referenced to magnetic
        // north. Keep one local convention across providers and devices.
        this.startSession(null, true);
    }

    startINS() {
        this.startSession(null, false, true);
    }

    // Change the acceleration reference without disturbing gyro or compass alignment.
    setMotionProfile(inFlight, ins) {
        this.inFlight = inFlight;
        this.ins = ins;
        this.bias = null;
        this.armSamples = [];
        this.armVelocities.length = 0;
        this.forwardHistory.clear();
    }

    startSession(headingDegrees, inFlight, ins = false) {
        this.stop();
        this.setMotionProfile(inFlight, ins);
        this.active = true;
        this.unavailable = false;
        this.lastMotion = null;
        this.accelerationSign = null;
        this.lastOrientation = null;
        this.lastAttitudeEvidence = null;
        this.frameIsAbsolute = null;
        this.lastDataAt = this.target.performance.now();
        this.calibrate(headingDegrees);
        this.target.addEventListener('deviceorientation', this.handleOrientation);
        this.target.addEventListener('deviceorientationabsolute', this.handleAbsolute);
        this.target.addEventListener('devicemotion', this.handleMotion);
        this.watchdog = this.target.setInterval(() => {
            const gap = this.target.performance.now() - this.lastDataAt;
            if (gap > MAX_SAMPLE_GAP_MS) this.interrupt();
        }, MAX_SAMPLE_GAP_MS);
    }

    // Both ground and airborne sessions can start with the mounted nose at
    // local zero. A supplied true heading aligns a ground session to north.
    calibrate(headingDegrees) {
        this.forwardHistory.clear();
        this.armVelocities.length = 0;
        this.armSamples = [];
        this.forward = null;
        this.compass = new CompassReference();
        this.absoluteFallback = false;
        this.gyroReady = false;
        this.gyroThrough = null;
        this.geographicFrame = !this.inFlight && Number.isFinite(headingDegrees);
        this.pendingHeading = this.geographicFrame ? headingDegrees : 0;
        this.yaw = null;
        const now = this.target.performance.now();
        const gyroConfirmsAttitude = this.lastMotion !== null &&
            now - this.lastMotion <= MAX_SAMPLE_GAP_MS && this.unobservedRotation <= MAX_UNOBSERVED_ROTATION_DEG;
        if (this.axes && this.unobservedRotation <= MAX_UNOBSERVED_ROTATION_DEG &&
            (now - this.lastOrientation <= MAX_SAMPLE_GAP_MS || gyroConfirmsAttitude)) {
            this.alignHeading();
            this.recordForward(now);
        }
        this.publishHeading(this.currentHeading());
    }

    alignHeading() {
        if (this.pendingHeading === null || !this.axes) return;
        const { east, north, up } = this.axes;
        // Use the visible top edge of a flat mount (portrait or landscape),
        // and the rear camera axis of an upright mount. Select only here.
        if (!this.forward) {
            const flat = Math.abs(up[2]) >= 0.5;
            const angle = (this.target.screen?.orientation?.angle ?? this.target.orientation ?? 0) * RAD;
            this.forward = flat ? [Math.sin(angle), Math.cos(angle), 0] : [0, 0, -1];
        }
        const [fx, fy, fz] = this.forward;
        const forwardEast = fx * east[0] + fy * east[1] + fz * east[2];
        const forwardNorth = fx * north[0] + fy * north[1] + fz * north[2];
        if (Math.hypot(forwardEast, forwardNorth) < 0.2) return;
        const offset = this.pendingHeading * RAD - Math.atan2(forwardEast, forwardNorth);
        this.yaw = { cos: Math.cos(offset), sin: Math.sin(offset) };
        this.pendingHeading = null;
    }

    currentHeading() {
        if (!this.axes || !this.forward || !this.yaw) return null;
        const [east, north] = this.toReference(this.forward);
        return azimuth(east, north);
    }

    adjustYaw(degrees) {
        if (!degrees) return;
        const angle = Math.atan2(this.yaw.sin, this.yaw.cos) + degrees * RAD;
        this.yaw = { cos: Math.cos(angle), sin: Math.sin(angle) };
    }

    observeCompass(event, time) {
        if (this.geographicFrame || !this.forward || !this.yaw) return;
        let magnetic;
        if (Number.isFinite(event.webkitCompassHeading)) {
            const accuracy = event.webkitCompassAccuracy;
            if (event.webkitCompassHeading < 0 || event.webkitCompassHeading >= 360 ||
                (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 30))) return;
            const screenAngle = this.target.screen?.orientation?.angle ?? this.target.orientation ?? 0;
            magnetic = normalizeHeading(event.webkitCompassHeading + screenAngle);
        } else if (event.absolute === true && [event.alpha, event.beta, event.gamma].every(Number.isFinite)) {
            const axes = referenceAxes(event.alpha, event.beta, event.gamma);
            magnetic = azimuth(dot(axes.east, this.forward), dot(axes.north, this.forward));
        } else return;
        // Correct the entire local attitude so HDG, acceleration, gyro arm and
        // GPS corrections agree. The geographic alignment stays constant.
        this.adjustYaw(this.compass.observe(magnetic, this.currentHeading(), time));
    }

    handleAbsolute(event) {
        const time = this.eventTime(event);
        if (time === null || event.absolute !== true ||
            ![event.alpha, event.beta, event.gamma].every(Number.isFinite)) return;
        if (this.lastOrientation === null || this.absoluteFallback) {
            this.handleOrientation(event, true);
            return;
        }
        // A separate compass stream must never replace a relative gyro frame.
        if (!this.axes || time < this.lastOrientation - MAX_GYRO_GAP_MS ||
            time - this.lastAttitudeEvidence > MAX_SAMPLE_GAP_MS ||
            this.unobservedRotation > MAX_UNOBSERVED_ROTATION_DEG) return;
        this.observeCompass(event, time);
        this.recordForward(time);
        this.publishHeading(this.currentHeading(), false, time);
    }

    publishHeading(heading, referenceReset = false, time = this.target.performance.now()) {
        const origin = this.compass.origin;
        if (!referenceReset && this.publishedHeading === heading && this.publishedOrigin === origin) return;
        this.publishedHeading = heading;
        this.publishedOrigin = origin;
        this.onHeading?.(heading, referenceReset, time, origin);
    }

    forwardAt(time) {
        return this.forwardHistory.at(time);
    }

    // The GPS antenna moves around the CG as the aircraft turns. Match its
    // rotational velocity in the fixed sensor frame to the time of the fix.
    rotationalVelocityAt(time) {
        if (!Number.isFinite(time)) return null;
        const history = this.armVelocities;
        const i = history.findLastIndex(sample => sample.time <= time);
        if (i < 0) return null;
        const a = history[i], b = history[i + 1];
        if (!b) return time - a.time <= ARM_WINDOW_MS ? { east: a.east, north: a.north, up: a.up } : null;
        const f = (time - a.time) / (b.time - a.time);
        return { east: a.east + f * (b.east - a.east), north: a.north + f * (b.north - a.north),
            up: a.up + f * (b.up - a.up) };
    }

    toReference(deviceVector) {
        const { east, north, up } = this.axes;
        const vector = advance(deviceVector, this.rotationSinceAttitude);
        const x = dot(east, vector), y = dot(north, vector);
        return [this.yaw.cos * x + this.yaw.sin * y, -this.yaw.sin * x + this.yaw.cos * y, dot(up, vector)];
    }

    recordForward(time) {
        // Dated aircraft poses are only for GPS and pressure corrections.
        if (this.ins || !this.axes || !this.yaw || !this.forward) return;
        const [east, north, up] = this.toReference(this.forward);
        this.forwardHistory.add(time, { east, north, up });
    }

    // At the phone v_rot = R (ω × r). Its change in a fixed frame includes
    // both angular acceleration and centripetal acceleration. Use the same
    // short interval for the measured acceleration integral and Δv_rot so
    // rapid starts and stops do not compare a delayed derivative to live data.
    accelerationAtCenter(time, deviceAcceleration, rate) {
        const acceleration = this.toReference(deviceAcceleration);
        // DeviceMotion rotationRate.alpha/beta/gamma are the signed X/Y/Z
        // gyro rates in deg/s (W3C §6.3.2, WebKit and Chromium).
        const omega = [rate.alpha * RAD, rate.beta * RAD, rate.gamma * RAD];
        const velocity = this.toReference(cross(omega, this.forward).map(v => v * PILOT_FORWARD_OFFSET_M));
        const forward = this.toReference(this.forward);
        const samples = this.armSamples;
        if (samples.length && time - samples.at(-1).time > MAX_GYRO_GAP_MS) {
            samples.length = 0;
            this.armVelocities.length = 0;
        }
        samples.push({ time, acceleration, velocity, forward });
        // Keep three intervals for the gyro consistency check on slower devices.
        // Compute acceleration over the short window independently.
        while (samples.length > 4 && samples[1].time <= time - ARM_WINDOW_MS) samples.shift();
        let start = 0;
        while (start + 1 < samples.length && samples[start + 1].time <= time - ARM_WINDOW_MS) ++start;

        const first = samples[start], span = time - first.time;
        const impulse = [0, 0, 0], travel = [0, 0, 0];
        let movingIntervals = 0;
        for (let i = 1; i < samples.length; ++i) {
            const prev = samples[i - 1], next = samples[i];
            const halfSeconds = (next.time - prev.time) / 2000;
            if (next.forward.some((v, j) => Math.abs(v - prev.forward[j]) > 0.0005) ||
                Math.hypot(...next.velocity) * halfSeconds > 0.001) ++movingIntervals;
            for (let j = 0; j < 3; ++j) {
                if (i > start) impulse[j] += (prev.acceleration[j] + next.acceleration[j]) * halfSeconds;
                travel[j] += (prev.velocity[j] + next.velocity[j]) * halfSeconds;
            }
        }
        // A provider can report finite but stuck or misoriented gyro rates.
        // Compare integrated arm travel with successive observed directions.
        // Allow orientation noise and 20 ms of relative sample timing error.
        if (movingIntervals >= 3 && time - samples[0].time >= MIN_ARM_WINDOW_MS) {
            const origin = samples[0];
            const disagreement = travel.map((v, j) => v - PILOT_FORWARD_OFFSET_M * (forward[j] - origin.forward[j]));
            const tolerance = PILOT_FORWARD_OFFSET_M * 0.8 * RAD +
                0.020 * Math.max(Math.hypot(...origin.velocity), Math.hypot(...velocity));
            if (Math.hypot(...disagreement) > tolerance) return null;
        }
        const stationaryArm = samples.every(s => s.velocity.every(v => Math.abs(v) < 1e-10));
        if (!stationaryArm && span < MIN_ARM_WINDOW_MS) return null;
        const history = this.armVelocities;
        history.push({ time, east: velocity[0], north: velocity[1], up: velocity[2] });
        while (history[0].time < time - VELOCITY_HISTORY_MS) history.shift();
        if (stationaryArm) return acceleration;
        return impulse.map((value, i) => (value - (velocity[i] - first.velocity[i])) * 1000 / span);
    }

    // Both trend estimators already subtract the reference-frame bias from the
    // calibration pose. Convert it back to phone axes so subsequent samples
    // can compensate the change in that bias as the phone/aircraft rotates.
    setCalibrationBias(bias) {
        this.bias = null;
        if (this.inFlight || !bias || ![bias.east, bias.north, bias.up].every(Number.isFinite) ||
            !this.axes || !this.yaw) return;
        const x = this.yaw.cos * bias.east - this.yaw.sin * bias.north;
        const y = this.yaw.sin * bias.east + this.yaw.cos * bias.north;
        const { east, north, up } = this.axes;
        this.bias = {
            ...bias, device: up.map((u, i) => east[i] * x + north[i] * y + u * bias.up)
        };
    }

    eventTime(event) {
        let time = event.timeStamp;
        const clock = this.target.performance;
        if (time > 1e12) time -= clock.timeOrigin; // Older epoch-based event timestamps.
        const age = clock.now() - time;
        return Number.isFinite(time) && age >= -5 && age <= MAX_SAMPLE_GAP_MS ? time : null;
    }

    handleOrientation(event, fallback = false) {
        const time = this.eventTime(event);
        if (time === null || (this.lastOrientation !== null && time < this.lastOrientation)) return;
        this.checkReferenceGap(time);
        if (![event.alpha, event.beta, event.gamma].every(Number.isFinite)) {
            this.axes = null;
            this.armSamples = [];
            this.forwardHistory.invalidate(time);
            this.publishHeading(null, false, time);
            this.signalUnavailable();
            return;
        }
        const absolute = event.absolute === true;
        const switchingToRelative = this.absoluteFallback && !fallback;
        const gyroYaw = absolute && this.frameIsAbsolute && !this.geographicFrame &&
            this.gyroReady && time - this.lastMotion <= MAX_GYRO_GAP_MS;
        if ((switchingToRelative || gyroYaw) && this.axes && this.currentHeading() !== null) {
            // Some browsers provide only magnetic attitude. Keep the yaw
            // advanced by the gyro, using the new absolute sample for tilt
            // and slow drift correction only. Also preserve yaw if the first
            // absolute event arrived before the relative stream.
            this.pendingHeading = this.currentHeading() ?? 0;
            this.yaw = null;
            this.gyroThrough = gyroYaw ? this.lastMotion : null;
        } else if (this.frameIsAbsolute !== null && this.frameIsAbsolute !== absolute) {
            this.loseReference(time);
        } else {
            this.gyroThrough = null;
        }
        this.absoluteFallback = fallback;
        this.frameIsAbsolute = absolute;
        this.axes = referenceAxes(event.alpha, event.beta, event.gamma);
        this.lastOrientation = time;
        this.lastAttitudeEvidence = time;
        this.unobservedRotation = 0;
        this.rotationSinceAttitude = [0, 0, 0];
        this.alignHeading();
        this.observeCompass(event, time);
        this.recordForward(time);
        this.publishHeading(this.currentHeading(), false, time);
    }

    handleMotion(event) {
        const time = this.eventTime(event);
        if (time === null || (this.lastMotion !== null && time <= this.lastMotion)) return;
        const previous = this.lastMotion;
        this.checkReferenceGap(time);
        const gap = time - this.lastDataAt;
        if (gap > MAX_SAMPLE_GAP_MS) this.interrupt();
        this.lastDataAt = time;
        this.lastMotion = time;
        const rate = event.rotationRate;
        if (!rate || ![rate.alpha, rate.beta, rate.gamma].every(Number.isFinite)) {
            this.gyroReady = false;
            this.gyroThrough = null;
            // A recent orientation still supplies HDG. A fresh attitude is
            // required before this gyro can confirm it for motion again.
            this.unobservedRotation = Infinity;
            this.armSamples = [];
            if (this.lastOrientation === null || time - this.lastOrientation > MAX_SAMPLE_GAP_MS) {
                this.axes = null;
                this.forwardHistory.invalidate(time);
                this.publishHeading(null, false, time);
            }
            this.signalUnavailable();
            return;
        }
        this.gyroReady = previous !== null && time - previous <= MAX_GYRO_GAP_MS;
        const rotationRate = Math.hypot(rate.alpha, rate.beta, rate.gamma);
        if (this.axes && time >= this.lastOrientation) {
            if (this.gyroThrough !== null && this.gyroReady && this.forward && this.yaw) {
                // Account for the part of this rate interval before the most
                // recent absolute tilt sample. Relative attitude already
                // contains this turn and must never receive it a second time.
                const seconds = Math.max(0, this.lastOrientation - this.gyroThrough) / 1000;
                const turned = advance(this.forward, [rate.alpha * seconds, rate.beta * seconds, rate.gamma * seconds]);
                const { east, north } = this.axes;
                const before = azimuth(dot(east, this.forward), dot(north, this.forward));
                const after = azimuth(dot(east, turned), dot(north, turned));
                if (before !== null && after !== null) this.adjustYaw(signedAngle(after - before));
            }
            this.gyroThrough = null;
            // Browsers may only report attitude when it changes. Integrate the
            // small signed rotations so alternating vibration doesn't look like
            // a continuous turn. Latch a significant excursion until a new
            // attitude arrives. The signed vector advances the attitude used
            // for the arm and acceleration between orientation events.
            const from = Math.max(previous ?? this.lastOrientation, this.lastOrientation);
            const dt = (time - from) / 1000;
            const rotation = this.rotationSinceAttitude;
            rotation[0] += rate.alpha * dt;
            rotation[1] += rate.beta * dt;
            rotation[2] += rate.gamma * dt;
            this.unobservedRotation = Math.max(this.unobservedRotation, rotationRate * dt, Math.hypot(...rotation));
            if (this.unobservedRotation <= MAX_UNOBSERVED_ROTATION_DEG) {
                this.lastAttitudeEvidence = time;
                this.recordForward(time);
                this.publishHeading(this.currentHeading(), false, time);
            } else {
                this.forwardHistory.invalidate(time);
                this.publishHeading(null, false, time);
            }
        }
        const a = event.acceleration;
        if (!this.axes || !this.yaw || time < this.lastOrientation ||
            this.unobservedRotation > MAX_UNOBSERVED_ROTATION_DEG ||
            !a || ![a.x, a.y, a.z].every(Number.isFinite)) {
            this.armSamples = [];
            this.signalUnavailable();
            return;
        }
        // acceleration already excludes gravity. Never substitute uncorrected
        // accelerationIncludingGravity, which projects tilt into false motion.
        const { up } = this.axes;
        // Core Motion reports the opposite accelerometer convention to Android.
        // The signed gravity component (total minus linear, projected onto up)
        // distinguishes them without guessing from OS or browser identifiers.
        const total = event.accelerationIncludingGravity;
        if (total && [total.x, total.y, total.z].every(Number.isFinite)) {
            const gx = total.x - a.x, gy = total.y - a.y, gz = total.z - a.z;
            const gravityUp = up[0] * gx + up[1] * gy + up[2] * gz;
            const norm = Math.hypot(gx, gy, gz);
            if (norm < 7 || norm > 12.5 || Math.abs(gravityUp) < 0.92 * norm ||
                (this.accelerationSign !== null && this.accelerationSign !== Math.sign(gravityUp))) {
                this.armSamples = [];
                this.signalUnavailable();
                return;
            }
            this.accelerationSign = Math.sign(gravityUp);
        }
        const sign = this.accelerationSign;
        if (sign === null) {
            this.signalUnavailable();
            return;
        }
        const bias = this.bias;
        const ax = sign * a.x - (bias?.device[0] ?? 0);
        const ay = sign * a.y - (bias?.device[1] ?? 0);
        const az = sign * a.z - (bias?.device[2] ?? 0);
        const acceleration = [ax, ay, az];
        const corrected = this.ins ? this.toReference(acceleration) : this.accelerationAtCenter(time, acceleration, rate);
        if (!corrected) {
            this.signalUnavailable();
            return;
        }
        this.unavailable = false;
        this.onSample({
            east: corrected[0] + (bias?.east ?? 0),
            north: corrected[1] + (bias?.north ?? 0),
            up: corrected[2] + (bias?.up ?? 0),
            heading: this.currentHeading(),
            reference: this.geographicFrame ? 'true' : 'local',
            timestamp: time,
            rotationRate
        });
    }

    interrupt() {
        // If a fresh attitude has already arrived on resume, keep that sample.
        const now = this.target.performance.now();
        this.armSamples = [];
        if (this.lastOrientation === null ||
            now - this.lastOrientation > MAX_SAMPLE_GAP_MS) {
            this.axes = null;
            this.forwardHistory.invalidate(now);
            this.publishHeading(null);
        }
        this.checkReferenceGap(now);
        this.signalUnavailable();
    }

    checkReferenceGap(time) {
        if (this.lastAttitudeEvidence !== null && time - this.lastAttitudeEvidence > RECALIBRATION_GAP_MS &&
            (this.inFlight || this.ins || this.frameIsAbsolute === false)) this.loseReference(time);
    }

    loseReference(time) {
        this.lastAttitudeEvidence = null;
        this.armSamples = [];
        this.forwardHistory.clear();
        this.frameIsAbsolute = null;
        this.compass = new CompassReference();
        this.absoluteFallback = false;
        this.gyroReady = false;
        this.gyroThrough = null;
        this.axes = null;
        this.yaw = null;
        // A new local frame can still track turns. Its acceleration cannot
        // carry the former geographic calibration or its ENU bias.
        this.inFlight = !this.ins;
        // Recheck the new provider's gravity convention before using its
        // samples for a fresh INS calibration.
        if (this.ins) this.accelerationSign = null;
        this.geographicFrame = false;
        this.pendingHeading = 0;
        this.bias = null;
        this.publishHeading(null, true, time);
        this.signalUnavailable();
    }

    signalUnavailable() {
        this.armVelocities.length = 0;
        if (this.unavailable) return;
        this.unavailable = true;
        this.onUnavailable();
    }

    stop() {
        if (this.active) {
            this.target.removeEventListener('deviceorientation', this.handleOrientation);
            this.target.removeEventListener('deviceorientationabsolute', this.handleAbsolute);
            this.target.removeEventListener('devicemotion', this.handleMotion);
            this.target.clearInterval(this.watchdog);
        }
        this.active = false;
        this.forwardHistory.clear();
        this.armVelocities.length = 0;
        this.armSamples = [];
        this.inFlight = false;
        this.ins = false;
        this.geographicFrame = false;
        this.bias = null;
        this.axes = null;
        this.yaw = null;
        this.pendingHeading = null;
        this.publishedHeading = null;
        this.publishedOrigin = null;
    }
}
