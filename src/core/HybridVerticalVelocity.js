import { heightSigma, MAX_AGE_MS, MAX_VERTICAL_BIAS } from './GPSVerticalVelocity.js';

// Height (m), speed (m/s, positive up) and residual accelerometer bias
// (m/s²). Keep the posterior at GPS capture time. A late location callback
// can then be applied without counting the following acceleration twice.
const MAX_PREDICTION_MS = 5000;

export class HybridVerticalVelocity {
    constructor(motionBetween) {
        this.motionBetween = motionBetween;
        this.reset();
    }

    reset() {
        this.anchor = null;
        this.interrupted = false;
    }

    biasAt(time) {
        const a = this.anchor;
        if (a && time >= a.timestamp && time - a.timestamp <= MAX_PREDICTION_MS) return a.bias;
    }

    correct({ timestamp, altitude, altitudeAccuracy }, slope, calibrated) {
        const prior = this.anchor;
        if (prior && timestamp <= prior.timestamp) return;
        const sigma = heightSigma(altitudeAccuracy);
        const prediction = this.predict(timestamp);
        if (!prediction) {
            this.anchor = null;
            // A single position cannot establish an initial speed. Seed from
            // the validated height fit, with its own time and uncertainty.
            if (!slope?.imu) return;
            const bias = calibrated ? 0 : slope.initialBias;
            const dt = (timestamp - slope.fitCenterTime) / 1000;
            const speed = slope.speed + (slope.initialBias - bias) * dt;
            const bb = (calibrated ? 0.025 : 0.10) ** 2;
            this.anchor = {
                timestamp, altitude, speed, bias, corrections: 0,
                hh: sigma ** 2, hv: 0, hb: 0,
                vv: slope.uncertainty ** 2 + dt * dt * bb, vb: -dt * bb, bb
            };
            this.interrupted = false;
            return;
        }

        // The fit uses overlapping windows. Once initialized, only assimilate
        // the new altitude, never the same slope repeatedly as fresh evidence.
        const p = prediction;
        const error = altitude - p.altitude;
        const variance = p.hh + sigma ** 2;
        // A newly reacquired fix has no neighboring fixes to reject a step.
        const limit = slope ? Math.min(5, 3 * Math.sqrt(variance)) : Math.min(1, 1.5 * sigma);
        if (Math.abs(error) > limit) return;
        const kh = p.hh / variance, kv = p.hv / variance, kb = p.hb / variance;
        const bias = p.bias + kb * error;
        const speed = p.speed + kv * error;
        if (Math.abs(bias) > MAX_VERTICAL_BIAS || Math.abs(speed) > 12) return;
        this.anchor = {
            timestamp, altitude: p.altitude + kh * error, speed, bias,
            corrections: prior.corrections + 1,
            hh: (1 - kh) * p.hh, hv: (1 - kh) * p.hv, hb: (1 - kh) * p.hb,
            vv: p.vv - kv * p.hv, vb: p.vb - kv * p.hb, bb: p.bb - kb * p.hb
        };
        this.interrupted = false;
    }

    predict(now) {
        const a = this.anchor;
        if (!a || now < a.timestamp || now - a.timestamp > MAX_PREDICTION_MS) return null;
        const motion = this.motionBetween(a.timestamp, now, a.bias);
        if (!motion) return null;
        const dt = (now - a.timestamp) / 1000, half = dt * dt / 2;
        // P' = F P Fᵀ + Q, with F = [[1, dt, -dt²/2], [0, 1, -dt], [0, 0, 1]].
        // Model floors and bias random walk are tuning values. Measured
        // vibration increases the prediction uncertainty between fixes.
        const q = 0.035 ** 2 * dt + motion.variance;
        return {
            altitude: a.altitude + dt * a.speed + motion.height,
            speed: a.speed + motion.speed, bias: a.bias,
            hh: a.hh + 2 * dt * a.hv + dt * dt * a.vv - 2 * half * (a.hb + dt * a.vb)
                + half * half * a.bb + q * dt * dt / 3,
            hv: a.hv + dt * (a.vv - a.hb) - 3 * half * a.vb + dt * half * a.bb + q * dt / 2,
            hb: a.hb + dt * a.vb - half * a.bb,
            vv: a.vv - 2 * dt * a.vb + dt * dt * a.bb + q,
            vb: a.vb - dt * a.bb, bb: a.bb + 0.006 ** 2 * dt
        };
    }

    getState(now) {
        const p = this.predict(now);
        if (!p || Math.abs(p.speed) > 12) return null;
        const fresh = !this.interrupted && now - this.anchor.timestamp <= MAX_AGE_MS;
        const uncertainty = Math.sqrt(Math.max(0.08 ** 2, p.vv));
        if (!fresh && (this.anchor.corrections < 2 || uncertainty > 0.4)) return null;
        if (uncertainty > 0.85) return null;
        return { speed: p.speed, uncertainty, imu: true, source: 'GPS alt', coasting: !fresh };
    }
}
