import { MotionEstimator } from './MotionEstimator.js';
import { PILOT_FORWARD_OFFSET_M } from './AircraftGeometry.js';
import { GPSVerticalVelocity, MAX_AGE_MS, usableAltitude } from './GPSVerticalVelocity.js';
import { HybridVerticalVelocity } from './HybridVerticalVelocity.js';

const PRESSURE_GAP_MS = 1200;
const WINDOW_MS = 2000;
const SCALE_HEIGHT_M = 8430; // Local standard-atmosphere approximation for small height changes.
const MAX_PRESSURE_RATE = 10; // m/s, allow rates beyond the visible scale.

// Combine two estimates for the same instant. The scalar Kalman gain here
// uses the uncertainty of each source. Re-reading the UI never updates it.
function combine(baro, gps) {
    if (!gps || !baro) return baro ?? gps;
    const difference = gps.speed - baro.speed;
    const sigma = Math.hypot(baro.uncertainty, gps.uncertainty);
    if (Math.abs(difference) > 3 * sigma) {
        // A bad pressure trend or altitude jump must not average a descent
        // into a false hover. Without a clear winner suppress the indication.
        if (gps.uncertainty * 2 < baro.uncertainty) return gps;
        if (baro.uncertainty * 2 < gps.uncertainty) return baro;
        return { observed: false, quality: 'uncertain', source: 'conflict' };
    }
    const gain = (baro.uncertainty / sigma) ** 2;
    return { speed: baro.speed + gain * difference, source: 'baro + ' + gps.source,
        imu: baro.imu || gps.imu };
}

export class VerticalTrend {
    constructor(environment = globalThis, forwardAt = null, mode = 'hybrid') {
        this.environment = environment;
        this.forwardAt = forwardAt;
        this.mode = mode;
        this.hybrid = new HybridVerticalVelocity((start, end, bias) => this.motionBetween(start, end, bias));
        this.gps = new GPSVerticalVelocity({ motionBetween: (start, end) => {
            if (!this.blocks.length || end > this.blocks.at(-1).timestamp) return null;
            // Correct the entire window with one bias. Otherwise IMU drift
            // can hide a single altitude step from the GPS consistency test.
            return this.motionBetween(start, end, this.hybrid.biasAt(this.gpsTime) ?? 0);
        } });
        this.inertial = new MotionEstimator({ vertical: true, integrateTrend: true, onAccelerationBlock: block => {
            if (this.mode === 'gps') return;
            // Preserve gentle motion. Bias correction belongs to prediction,
            // so changing the bias never edits this time-stamped history.
            this.blocks.push(block);
            while (this.blocks[0].timestamp < block.timestamp - 10000) this.blocks.shift();
            if (this.pendingHeight && this.pendingHeight.timestamp <= block.timestamp) {
                this.correctHeight(this.pendingHeight, this.gps.refit());
            }
        } });
        this.inertial.setHybrid(mode === 'hybrid');
        this.pressureRun = null;
        this.reset();
    }

    setMode(mode) {
        if (mode === this.mode) return;
        this.inertial.setHybrid(mode === 'hybrid');
        this.clearMotionHistory();
        // INS measures the tablet. Never fit a slope across a change of
        // reference, or let a delayed location sample enter INS.
        if (mode === 'ins' || this.mode === 'ins') {
            this.stopPressure();
            this.resetGPS();
        } else if (mode === 'gps') {
            // Discard estimates corrected with the former Hybrid acceleration history.
            if (this.pressureEstimate?.imu) this.clearPressureTrend();
        }
        this.mode = mode;
    }

    reset() {
        this.resetMotion();
        this.resetGPS();
        this.clearPressureTrend();
    }

    resetMotion() {
        this.inertial.reset();
        this.clearMotionHistory();
        this.lastReferenceSpeed = null;
    }

    clearMotionHistory() {
        this.blocks = [];
        this.pendingHeight = null;
        this.hybrid.reset();
        if (this.gps.estimate?.imu) this.gps.refit();
    }

    resetGPS(keepPrediction = false) {
        this.gps.reset();
        this.pendingHeight = null;
        this.directRate = null;
        if (keepPrediction && this.mode === 'hybrid') {
            this.hybrid.interrupted = true;
            return;
        }
        this.hybrid.reset();
        this.gpsTime = null;
        this.gpsAtCG = null;
    }

    updateGPS(fix, timestamp, armUp) {
        const now = this.environment.performance.now();
        if (this.mode === 'ins' || !Number.isFinite(timestamp) || timestamp > now ||
            now - timestamp > MAX_AGE_MS || (this.gpsTime !== null && timestamp <= this.gpsTime)) return;
        this.gpsTime = timestamp;
        const up = this.forwardAt?.(timestamp)?.up;
        const atCG = Number.isFinite(up) && Math.abs(up) <= 1 + 1e-10;
        if (atCG !== this.gpsAtCG) {
            this.gps.reset();
            this.hybrid.reset();
        }
        this.gpsAtCG = atCG;
        const altitude = Number.isFinite(fix.altitude)
            ? fix.altitude - (atCG ? PILOT_FORWARD_OFFSET_M * up : 0) : null;
        const height = { altitude, altitudeAccuracy: fix.altitudeAccuracy, timestamp };
        const slope = this.gps.update(height, now);
        this.pendingHeight = null;
        if (!usableAltitude(altitude, fix.altitudeAccuracy)) {
            this.hybrid.interrupted = true;
        } else if (this.mode === 'hybrid' && this.blocks.length) {
            // Wait for the block containing capture time before committing the
            // posterior. A partial interval would look like a change of bias.
            if (this.blocks.at(-1).timestamp < timestamp) this.pendingHeight = height;
            else this.correctHeight(height, slope);
        }

        // A native host may supply GNSS antenna velocity and its own accuracy.
        // Keep a height history for fallback, but never count both as independent.
        const { verticalSpeed: speed, verticalSpeedAccuracy: accuracy } = fix;
        this.directRate = Number.isFinite(speed) && Math.abs(speed) <= 15 &&
            Number.isFinite(accuracy) && accuracy > 0 && accuracy <= 0.85
            ? { speed: speed - (Number.isFinite(armUp) ? armUp : 0), timestamp,
                uncertainty: Math.max(0.04, accuracy), source: 'GNSS' } : null;
        if (this.directRate || slope) this.lastReferenceSpeed = (this.directRate ?? slope).speed;
    }

    correctHeight(height, slope) {
        this.pendingHeight = null;
        // On reacquisition a bounded prediction can bridge the time needed
        // to rebuild a complete height window. Never admit a rejected fit.
        if (slope || (this.gps.warmingUp && height.altitudeAccuracy <= 5)) {
            this.hybrid.correct(height, slope, !this.inertial.inFlight);
        }
        if (this.hybrid.anchor && this.hybrid.anchor.timestamp !== height.timestamp) {
            this.hybrid.interrupted = true;
            // A rejected step must not re-enter as the oldest sample of a
            // later slope, especially after the last bias estimate expires.
            if (!this.gps.warmingUp || height.altitudeAccuracy <= 5) this.gps.reset();
        }
    }

    clearPressureTrend() {
        this.pressureSamples = [];
        this.pressureEstimate = null;
        this.pressureCandidate = null;
    }

    startCalibration(now, options) {
        this.clearMotionHistory();
        this.lastReferenceSpeed = null;
        if (options?.ins) this.resetGPS();
        // Repeated INS calibration attempts must not starve a working
        // barometer. A mode change already clears the pressure reference.
        if (!options?.ins || !this.inertial.ins) this.clearPressureTrend();
        this.inertial.startCalibration(now, options);
        return this.getState(now);
    }

    startInFlight(now = this.environment.performance.now()) {
        this.clearMotionHistory();
        this.lastReferenceSpeed = null;
        this.inertial.startInFlight(now);
        this.clearPressureTrend();
        return this.getState(now);
    }

    updateMotion({ up, rotationRate, timestamp }) {
        // The scalar estimator uses its first component for signed vertical velocity.
        const state = this.inertial.updateMotion({ east: up, north: 0, timestamp, rotationRate });
        if (state.quality !== 'good' && this.blocks.length) this.clearMotionHistory();
        return this.getState(timestamp);
    }

    // Integrate only contiguous, validated blocks. Starting at zero gives
    // the change in speed and the curvature of a height trace. Missing IMU
    // data leaves the independent pressure and GNSS measurements usable.
    motionBetween(start, end, bias = this.hybrid.biasAt(end)) {
        if (!this.blocks.length || start < this.blocks[0].timestamp - this.blocks[0].ms ||
            end - this.blocks.at(-1).timestamp > 180) return null;
        let speed = 0, height = 0, variance = 0;
        for (const b of this.blocks) {
            if (b.timestamp <= start) continue;
            const dt = (Math.min(b.timestamp, end) - Math.max(start, b.timestamp - b.ms)) / 1000;
            if (dt <= 0) break;
            // With pressure alone there may be no independent estimate of
            // the accelerometer offset. Keep the conservative guard there.
            const unknownBias = bias == null && this.inertial.inFlight;
            const up = unknownBias && Math.abs(b.east) < Math.max(0.15, b.noise * 0.35)
                ? 0 : b.east - (bias ?? 0);
            height += (speed + 0.5 * up * dt) * dt;
            speed += up * dt;
            variance += (dt * b.noise) ** 2;
        }
        return { speed, height, variance };
    }

    startPressure() {
        if (this.pressureRun) return true;
        // cordova-plugin-barometer is an optional host bridge. Android's pressure
        // sensor reports hPa. A missing bridge leaves the other sources available.
        const provider = this.environment.navigator?.barometer;
        if (typeof provider?.watchPressure !== 'function' || typeof provider.clearWatch !== 'function') return false;
        const run = { provider };
        this.pressureRun = run;
        try {
            run.id = provider.watchPressure(reading => {
                if (this.pressureRun === run) this.acceptPressure(reading);
            }, () => {
                if (this.pressureRun === run) this.stopPressure();
            }, { frequency: 200 });
            // Some bridges report an error synchronously before returning a watch ID.
            if (this.pressureRun !== run && run.id != null) provider.clearWatch(run.id);
        } catch {
            this.stopPressure();
        }
        return this.pressureRun === run;
    }

    stopPressure() {
        const run = this.pressureRun;
        this.pressureRun = null;
        this.clearPressureTrend();
        if (run?.id != null) {
            try { run.provider.clearWatch(run.id); } catch { /* The host may already have removed it. */ }
        }
    }

    acceptPressure(reading) {
        const clock = this.environment.performance;
        const now = clock.now();
        let time = reading?.timestamp;
        if (time > 1e12) time -= clock.timeOrigin;
        if (!Number.isFinite(time) || time > now + 5 || now - time > PRESSURE_GAP_MS) return;
        const previous = this.pressureSamples.at(-1);
        if (previous && time <= previous.time) return;
        const value = reading?.val;
        const forwardUp = this.mode === 'ins' ? null : this.forwardAt?.(time)?.up;
        const atCG = Number.isFinite(forwardUp);
        if (!Number.isFinite(value) || value < 300 || value > 1100 ||
            (reading.unit != null && !['hPa', 'mbar'].includes(reading.unit)) ||
            (forwardUp != null && (!atCG || Math.abs(forwardUp) > 1 + 1e-10)) ||
            (previous && previous.atCG !== atCG)) {
            this.clearPressureTrend();
            return;
        }
        // The tablet rises when the nose pitches up. Translate its pressure height
        // to the CG before estimating a slope. 1000 hPa is an arbitrary datum.
        const height = SCALE_HEIGHT_M * Math.log(1000 / value) - (atCG ? PILOT_FORWARD_OFFSET_M * forwardUp : 0);
        if (previous) {
            const elapsed = (time - previous.time) / 1000;
            const change = height - previous.height;
            // Discard abrupt cabin pressure steps and start a new local baseline.
            if (elapsed * 1000 > PRESSURE_GAP_MS || Math.abs(change) > 0.35 + MAX_PRESSURE_RATE * elapsed) {
                this.clearPressureTrend();
            }
        }
        this.pressureSamples.push({ time, height, atCG });
        // A 1 Hz provider needs three samples even with some timing jitter.
        while (this.pressureSamples.length > 3 && time - this.pressureSamples[0].time > WINDOW_MS) {
            this.pressureSamples.shift();
        }
        // Estimate a local slope and require a smooth pressure history. A single
        // sample (or a single jump) cannot establish a vertical trend.
        const samples = this.pressureSamples;
        if (samples.length < 3 || time - samples[0].time < 1500) return;
        if (this.mode === 'hybrid' && this.pressureEstimate?.confirmed) {
            const a = samples.at(-3), b = samples.at(-2), c = samples.at(-1);
            const before = (b.height - a.height) * 1000 / (b.time - a.time);
            const after = (c.height - b.height) * 1000 / (c.time - b.time);
            this.inertial.confirmVertical((after - before) * 2000 / (c.time - a.time), time);
        }
        // Remove the displacement due to acceleration before fitting a line.
        // Its slope then represents speed at the start of the window. Restore
        // the accumulated impulse exactly once to get the rate at capture.
        const start = samples[0].time;
        const bias = this.hybrid.biasAt(time) ?? null;
        const motion = this.motionBetween(start, time, bias);
        const heights = samples.map(s => s.height - (motion ? this.motionBetween(start, s.time, bias).height : 0));
        const meanTime = samples.reduce((sum, s) => sum + (s.time - time) / 1000, 0) / samples.length;
        const meanHeight = heights.reduce((sum, h) => sum + h, 0) / samples.length;
        let variance = 0, covariance = 0, heightVariance = 0;
        for (const [i, sample] of samples.entries()) {
            const dt = (sample.time - time) / 1000 - meanTime;
            const dh = heights[i] - meanHeight;
            variance += dt * dt;
            covariance += dt * dh;
            heightVariance += dh * dh;
        }
        const slope = covariance / variance;
        const speed = slope + (motion?.speed ?? 0);
        const residual = Math.sqrt(Math.max(0, heightVariance - slope * covariance) / samples.length);
        if (Math.abs(speed) > MAX_PRESSURE_RATE || residual > 0.2) {
            this.pressureEstimate = null;
            this.pressureCandidate = null;
            return;
        }
        this.pressureEstimate = { timestamp: time, speed, source: 'baro', imu: Boolean(motion),
            uncertainty: Math.max(0.06, residual / Math.sqrt(variance)) };
        if (this.inertial.inFlight || this.inertial.ins || this.inertial.calibration === 'calibrated') {
            // Confirm the pressure rate across two independent windows. One transient
            // near either end of a fit can resemble a climb or descent in that fit.
            const candidate = this.pressureCandidate;
            const impulse = candidate && this.motionBetween(candidate.time, time);
            if (!candidate || Math.abs(candidate.speed + (impulse?.speed ?? 0) - speed) >
                Math.max(0.14, Math.abs(speed) * 0.25)) {
                this.pressureCandidate = { time, speed };
            } else if (start > candidate.time) {
                this.pressureCandidate = { time, speed, confirmed: true };
            }
            this.pressureEstimate.confirmed = this.pressureCandidate.confirmed;
            if (this.pressureEstimate.confirmed) this.lastReferenceSpeed = speed;
        }
    }

    project(rate, now) {
        if (!rate) return null;
        const start = rate.centerTime ?? rate.timestamp;
        const motion = this.motionBetween(start, now);
        const age = (now - (rate.fitCenterTime ?? start)) / 1000;
        return { speed: rate.speed + (motion?.speed ?? 0), imu: rate.imu || Boolean(motion),
            source: rate.source ?? 'GPS alt',
            uncertainty: Math.hypot(rate.uncertainty, age * (motion ? 0.04 : 0.10)) };
    }

    getState(now = this.environment.performance.now()) {
        const imu = this.inertial.getState(now);
        const baro = this.pressureEstimate;
        const pressure = baro && now >= baro.timestamp && now - baro.timestamp <= PRESSURE_GAP_MS &&
            baro.confirmed ? baro : null;
        const direct = this.directRate && now >= this.directRate.timestamp &&
            now - this.directRate.timestamp <= MAX_AGE_MS ? this.directRate : null;
        const slope = this.gps.getState(now);
        const prediction = this.hybrid.getState(now);
        let gps = prediction;
        if (direct) gps = this.project(direct, now);
        else if (!prediction || (prediction.coasting && pressure)) gps = this.project(slope, now);
        const rate = combine(this.project(pressure, now), gps);
        const calibration = { calibration: imu.calibration, calibrationProgress: imu.calibrationProgress };
        if (!rate) {
            if (this.mode === 'gps') return { ...calibration, observed: false, active: false, quality: 'waiting' };
            // A calibrated accelerometer can be quiet during a steady descent.
            // If its estimate disagrees with the lost reference, a return to
            // zero would be misleading. A new measurement or calibration
            // establishes the baseline again.
            const last = this.lastReferenceSpeed;
            const consistent = last === null || Math.abs(last) < 0.05 ||
                Math.abs(last - imu.east) <= 0.4 * Math.abs(last);
            const observed = imu.observed && (imu.relative || (consistent && !this.hybrid.anchor));
            return { ...calibration, speed: imu.east, active: observed && imu.active, quality: imu.quality,
                source: 'IMU', relative: imu.relative, observed };
        }
        if (rate.observed === false) return { ...calibration, ...rate, active: false, relative: false };
        const source = rate.coasting ? 'IMU prediction' : (rate.imu ? 'IMU + ' : '') + rate.source;
        return { ...calibration, speed: rate.speed, active: Math.abs(rate.speed) >= 0.03,
            quality: 'good', source, relative: false, observed: true };
    }
}
