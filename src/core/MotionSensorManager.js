// The browser supplies attitude as intrinsic Z-X'-Y'' rotations and linear
// acceleration in the phone's natural (unrotated screen) coordinate system.
const RAD = Math.PI / 180;
const MAX_SAMPLE_GAP_MS = 350;
const MAX_UNOBSERVED_ROTATION_DEG = 2;
const RECALIBRATION_GAP_MS = 2000;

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
    constructor({ onSample, onUnavailable }, target = window) {
        this.target = target;
        this.onSample = onSample;
        this.onUnavailable = onUnavailable;
        this.handleMotion = this.handleMotion.bind(this);
        this.handleOrientation = this.handleOrientation.bind(this);
        this.active = false;
    }

    async requestPermission() {
        const { DeviceMotionEvent, DeviceOrientationEvent, isSecureContext } = this.target;
        if (!isSecureContext || !DeviceMotionEvent || !DeviceOrientationEvent) return false;
        try {
            // Initiate both requests while the click's user activation is live.
            const results = await Promise.all([DeviceMotionEvent, DeviceOrientationEvent].map(api =>
                typeof api.requestPermission === 'function' ? api.requestPermission() : 'granted'
            ));
            return results.every(result => result === 'granted');
        } catch {
            return false;
        }
    }

    start(headingDegrees) {
        this.startSession(headingDegrees, false);
    }

    startInFlight() {
        // Even "absolute" browser orientation may be referenced to magnetic
        // north. Keep one local convention across providers and devices.
        this.startSession(0, true);
    }

    startSession(headingDegrees, localFrame) {
        this.stop();
        this.localFrame = localFrame;
        this.active = true;
        this.unavailable = false;
        this.lastMotion = null;
        this.accelerationSign = null;
        this.lastOrientation = null;
        this.lastPair = null;
        this.frameIsAbsolute = null;
        this.lastDataAt = this.target.performance.now();
        this.calibrate(headingDegrees);
        this.target.addEventListener('deviceorientation', this.handleOrientation);
        this.target.addEventListener('devicemotion', this.handleMotion);
        this.watchdog = this.target.setInterval(() => {
            const gap = this.target.performance.now() - this.lastDataAt;
            if (gap > MAX_SAMPLE_GAP_MS) this.interrupt();
        }, MAX_SAMPLE_GAP_MS);
    }

    // The device is rigidly mounted facing forward and the operator provides
    // the aircraft's current true heading. MARK can also be taken while moving.
    calibrate(headingDegrees) {
        this.lastPair = null;
        this.forward = null;
        this.pendingHeading = this.localFrame ? 0 : (Number.isFinite(headingDegrees) ? headingDegrees : null);
        this.yaw = null;
        const now = this.target.performance.now();
        const gyroConfirmsAttitude = this.lastMotion !== null &&
            now - this.lastMotion <= MAX_SAMPLE_GAP_MS && this.unobservedRotation <= MAX_UNOBSERVED_ROTATION_DEG;
        if (this.axes && (now - this.lastOrientation <= MAX_SAMPLE_GAP_MS || gyroConfirmsAttitude)) {
            this.alignHeading();
        }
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
        const { east, north } = this.axes;
        const [fx, fy, fz] = this.forward;
        const x = fx * east[0] + fy * east[1] + fz * east[2];
        const y = fx * north[0] + fy * north[1] + fz * north[2];
        if (Math.hypot(x, y) < 0.2) return null;
        const heading = Math.atan2(this.yaw.cos * x + this.yaw.sin * y,
            -this.yaw.sin * x + this.yaw.cos * y) / RAD;
        return (heading + 360) % 360;
    }

    // Both trend estimators already subtract the ENU bias observed in the
    // calibration pose. Convert it back to phone axes so subsequent samples
    // can compensate the change in that bias as the phone/aircraft rotates.
    setCalibrationBias(bias) {
        this.bias = null;
        if (this.localFrame || !bias || ![bias.east, bias.north, bias.up].every(Number.isFinite) ||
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

    handleOrientation(event) {
        const time = this.eventTime(event);
        if (time === null || (this.lastOrientation !== null && time < this.lastOrientation)) return;
        if (![event.alpha, event.beta, event.gamma].every(Number.isFinite)) {
            this.axes = null;
            this.signalUnavailable();
            return;
        }
        this.checkPairGap(time);
        const absolute = event.absolute === true;
        if (this.frameIsAbsolute !== null && this.frameIsAbsolute !== absolute) {
            this.loseReference();
        }
        this.frameIsAbsolute = absolute;
        this.axes = referenceAxes(event.alpha, event.beta, event.gamma);
        this.lastOrientation = time;
        this.unobservedRotation = 0;
        this.rotationSinceAttitude = [0, 0, 0];
        this.alignHeading();
    }

    handleMotion(event) {
        const time = this.eventTime(event);
        if (time === null || (this.lastMotion !== null && time <= this.lastMotion)) return;
        const previous = this.lastMotion;
        this.checkPairGap(time);
        const gap = time - this.lastDataAt;
        if (gap > MAX_SAMPLE_GAP_MS) this.interrupt();
        this.lastDataAt = time;
        this.lastMotion = time;
        const rate = event.rotationRate;
        if (!rate || ![rate.alpha, rate.beta, rate.gamma].every(Number.isFinite)) {
            this.axes = null; // No evidence the phone retained its previous attitude.
            this.signalUnavailable();
            return;
        }
        const rotationRate = Math.hypot(rate.alpha, rate.beta, rate.gamma);
        if (this.axes && time >= this.lastOrientation) {
            // Browsers may only report attitude when it changes. Integrate the
            // small signed rotations so alternating vibration doesn't look like
            // a continuous turn. Latch a significant excursion until a new
            // attitude arrives. Only the magnitude matters for this check.
            const from = Math.max(previous ?? this.lastOrientation, this.lastOrientation);
            const dt = (time - from) / 1000;
            const rotation = this.rotationSinceAttitude;
            rotation[0] += rate.alpha * dt;
            rotation[1] += rate.beta * dt;
            rotation[2] += rate.gamma * dt;
            this.unobservedRotation = Math.max(this.unobservedRotation, rotationRate * dt, Math.hypot(...rotation));
            if (this.localFrame && this.pendingHeading !== null &&
                time - this.lastOrientation <= MAX_SAMPLE_GAP_MS &&
                this.unobservedRotation <= MAX_UNOBSERVED_ROTATION_DEG) this.alignHeading();
        }
        const a = event.acceleration;
        if (!this.axes || !this.yaw || time < this.lastOrientation ||
            this.unobservedRotation > MAX_UNOBSERVED_ROTATION_DEG ||
            !a || ![a.x, a.y, a.z].every(Number.isFinite)) {
            this.signalUnavailable();
            return;
        }
        // acceleration already excludes gravity. Never substitute uncorrected
        // accelerationIncludingGravity, which projects tilt into false motion.
        const { east, north, up } = this.axes;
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
        const x = east[0] * ax + east[1] * ay + east[2] * az;
        const y = north[0] * ax + north[1] * ay + north[2] * az;
        this.unavailable = false;
        this.lastPair = time;
        this.onSample({
            east: this.yaw.cos * x + this.yaw.sin * y + (bias?.east ?? 0),
            north: -this.yaw.sin * x + this.yaw.cos * y + (bias?.north ?? 0),
            up: up[0] * ax + up[1] * ay + up[2] * az + (bias?.up ?? 0),
            heading: this.currentHeading(),
            reference: this.localFrame ? 'local' : 'true',
            timestamp: time,
            rotationRate
        });
    }

    interrupt() {
        // If a fresh attitude has already arrived on resume, keep that sample.
        if (this.lastOrientation === null ||
            this.target.performance.now() - this.lastOrientation > MAX_SAMPLE_GAP_MS) this.axes = null;
        this.checkPairGap(this.target.performance.now());
        this.signalUnavailable();
    }

    checkPairGap(time) {
        if (this.lastPair !== null && time - this.lastPair > RECALIBRATION_GAP_MS &&
            (this.localFrame || this.frameIsAbsolute === false)) this.loseReference();
    }

    loseReference() {
        this.lastPair = null;
        this.yaw = null;
        this.pendingHeading = this.localFrame ? 0 : null;
        this.signalUnavailable();
    }

    signalUnavailable() {
        if (this.unavailable) return;
        this.unavailable = true;
        this.onUnavailable();
    }

    stop() {
        if (this.active) {
            this.target.removeEventListener('deviceorientation', this.handleOrientation);
            this.target.removeEventListener('devicemotion', this.handleMotion);
            this.target.clearInterval(this.watchdog);
        }
        this.active = false;
        this.localFrame = false;
        this.bias = null;
        this.axes = null;
        this.yaw = null;
        this.pendingHeading = null;
    }
}
