import { MotionEstimator } from './MotionEstimator.js';
import { PILOT_FORWARD_OFFSET_M } from './AircraftGeometry.js';

const PRESSURE_GAP_MS = 1200;
const WINDOW_MS = 2000;
const SCALE_HEIGHT_M = 8430; // Local standard-atmosphere approximation for small height changes.
const MAX_PRESSURE_RATE = 10; // Allow continuous climbs past the ±5 m/s display scale.

export class VerticalTrend {
    constructor(environment = globalThis, forwardAt = null) {
        this.environment = environment;
        this.forwardAt = forwardAt;
        this.inertial = new MotionEstimator();
        this.pressureRun = null;
        this.reset();
    }

    reset() {
        this.inertial.reset();
        this.clearPressureTrend();
    }

    clearPressureTrend() {
        this.pressureSamples = [];
        this.pressureEstimate = null;
        this.flightPressureCandidate = null;
        this.supportedSpeed = null;
        this.pressureReference = null;
        this.inertial.updatePosition({}); // Discard the previous relative-height anchor.
    }

    startCalibration(now, options) {
        this.clearPressureTrend();
        this.inertial.startCalibration(now, options);
        return this.getState(now);
    }

    startInFlight(now = this.environment.performance.now()) {
        this.inertial.startInFlight(now);
        this.clearPressureTrend();
        return this.getState(now);
    }

    updateMotion({ up, rotationRate, timestamp }) {
        // The scalar estimator uses its first component for signed vertical velocity.
        const state = this.inertial.updateMotion({ east: up, north: 0, timestamp, rotationRate });
        if (state.quality !== 'good' ||
            (state.active && this.supportedSpeed !== null && state.east * this.supportedSpeed < 0)) {
            this.supportedSpeed = null;
        }
        return this.getState(timestamp);
    }

    startPressure() {
        if (this.pressureRun) return true;
        // cordova-plugin-barometer is an optional host bridge. Android's pressure
        // sensor reports hPa. Browsers without this bridge continue with IMU only.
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
        const forwardUp = this.forwardAt?.(time)?.up;
        if (!Number.isFinite(value) || value < 300 || value > 1100 ||
            (reading.unit != null && !['hPa', 'mbar'].includes(reading.unit)) ||
            !Number.isFinite(forwardUp) || Math.abs(forwardUp) > 1 + 1e-10) {
            this.clearPressureTrend();
            return;
        }
        // The tablet rises when the nose pitches up. Translate its pressure height
        // to the CG before estimating a slope. 1000 hPa is an arbitrary datum.
        const height = SCALE_HEIGHT_M * Math.log(1000 / value) - PILOT_FORWARD_OFFSET_M * forwardUp;
        if (previous) {
            const elapsed = (time - previous.time) / 1000;
            const change = height - previous.height;
            // Discard abrupt cabin pressure steps and start a new local baseline.
            if (elapsed * 1000 > PRESSURE_GAP_MS || Math.abs(change) > 0.35 + MAX_PRESSURE_RATE * elapsed) {
                this.clearPressureTrend();
            }
        }
        this.pressureSamples.push({ time, height });
        while (this.pressureSamples.length && time - this.pressureSamples[0].time > WINDOW_MS) {
            this.pressureSamples.shift();
        }
        // Estimate a local slope and require a smooth pressure history. A single
        // sample (or a single jump) cannot establish a vertical trend.
        const samples = this.pressureSamples;
        if (samples.length < 4 || time - samples[0].time < 1500) return;
        const meanTime = samples.reduce((sum, s) => sum + (s.time - time) / 1000, 0) / samples.length;
        const meanHeight = samples.reduce((sum, s) => sum + s.height, 0) / samples.length;
        let variance = 0, covariance = 0, heightVariance = 0;
        for (const sample of samples) {
            const dt = (sample.time - time) / 1000 - meanTime;
            const dh = sample.height - meanHeight;
            variance += dt * dt;
            covariance += dt * dh;
            heightVariance += dh * dh;
        }
        const speed = covariance / variance;
        const residual = Math.sqrt(Math.max(0, heightVariance - speed * covariance) / samples.length);
        if (Math.abs(speed) > MAX_PRESSURE_RATE || residual > 0.2) {
            this.pressureEstimate = null;
            this.supportedSpeed = null;
            this.flightPressureCandidate = null;
            return;
        }
        this.pressureEstimate = { time, speed };
        if (this.inertial.inFlight) {
            // Confirm the pressure rate across two independent windows. One transient
            // near either end of a fit can resemble a climb or descent in that fit.
            const rate = Math.abs(speed) < 0.12 ? 0 : speed;
            const candidate = this.flightPressureCandidate;
            if (!candidate || Math.sign(candidate.rate) !== Math.sign(rate) ||
                Math.abs(candidate.rate - rate) > Math.max(0.16, Math.abs(rate) * 0.4)) {
                this.flightPressureCandidate = { time, rate };
            } else if (time - candidate.time > WINDOW_MS) {
                this.pressureEstimate.confirmed = true;
                this.pressureEstimate.speed = rate;
                candidate.rate = rate;
            }
            return;
        }
        this.pressureReference ??= height;
        this.inertial.updatePosition({
            timestamp: time, east: height - this.pressureReference,
            north: 0, accuracy: Math.max(0.35, 3 * residual)
        });
        const imu = this.inertial.getState(now);
        const agrees = v => v !== null && v * speed > 0 &&
            Math.abs(speed - v) <= Math.max(0.20, Math.abs(v) * 0.55);
        if (imu.active && agrees(imu.east)) this.supportedSpeed = imu.east;
        if (imu.quality !== 'good' || !agrees(this.supportedSpeed) || Math.abs(speed) < 0.12) {
            this.supportedSpeed = null;
        }
    }

    getState(now = this.environment.performance.now()) {
        const imu = this.inertial.getState(now);
        const baro = this.pressureEstimate;
        let speed = imu.east;
        let source = 'IMU';
        let relative = imu.relative;
        let observed = imu.observed;
        if (imu.quality === 'good' && baro && now >= baro.time && now - baro.time <= PRESSURE_GAP_MS &&
            (baro.confirmed || this.supportedSpeed !== null)) {
            // After an airborne start the pressure slope measures an absolute rate,
            // while the IMU measures a change in rate. They cannot be averaged.
            speed = imu.active && !imu.relative ? 0.55 * baro.speed + 0.45 * imu.east : baro.speed;
            source = 'IMU + baro';
            relative = false;
            observed = true;
        }
        return {
            active: Math.abs(speed) >= 0.12, speed, quality: imu.quality,
            calibration: imu.calibration, calibrationProgress: imu.calibrationProgress, source, relative, observed
        };
    }
}
