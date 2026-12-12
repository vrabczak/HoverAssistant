// Geolocation exposes height and its vertical accuracy, but no vertical
// Doppler velocity. Estimate the signed rate from a short history of heights
// in one reference frame. All timestamps use the same monotonic clock in ms.
const WINDOW_MS = 6000;
export const MAX_AGE_MS = 3000;
export const MAX_VERTICAL_BIAS = 0.35; // m/s², also the ground calibration limit
const MAX_ACCURACY_M = 10;
const MAX_UNCERTAINTY = 0.85; // m/s, a tuning limit for accepting a GPS trend

export function usableAltitude(altitude, accuracy) {
    return Number.isFinite(altitude) && Number.isFinite(accuracy) && accuracy > 0 && accuracy <= MAX_ACCURACY_M;
}

export function heightSigma(accuracy) {
    // Approximate a 95% height accuracy by two standard deviations.
    return Math.max(0.4, accuracy / 2);
}

export class GPSVerticalVelocity {
    constructor({ motionBetween = null } = {}) {
        this.motionBetween = motionBetween;
        this.reset();
    }

    reset() {
        this.samples = [];
        this.estimate = null;
    }

    update(fix, now = fix?.timestamp) {
        const { altitude, altitudeAccuracy, timestamp } = fix ?? {};
        const last = this.samples.at(-1);
        if (!Number.isFinite(now) || !Number.isFinite(timestamp) ||
            timestamp > now || now - timestamp > MAX_AGE_MS ||
            (last && timestamp <= last.timestamp)) return null;
        if (!usableAltitude(altitude, altitudeAccuracy)) {
            this.reset();
            return null;
        }
        if (last && timestamp - last.timestamp > MAX_AGE_MS) this.reset();
        const sigma = heightSigma(altitudeAccuracy);
        this.samples.push({ timestamp, altitude, weight: 1 / sigma ** 2 });
        while (timestamp - this.samples[0].timestamp > WINDOW_MS) this.samples.shift();
        return this.refit();
    }

    refit() {
        const last = this.samples.at(-1);
        if (!last) return null;
        this.estimate = this.fit(last.timestamp, 1 / Math.sqrt(last.weight));
        return this.estimate;
    }

    get warmingUp() {
        return this.samples.length < 4 || this.samples.at(-1).timestamp - this.samples[0].timestamp < 3000;
    }

    fit(timestamp, sigma) {
        if (this.warmingUp) return null;
        const start = this.samples[0].timestamp;
        const duration = (timestamp - start) / 1000;

        // A short impulse can span just one GPS interval. Remove its height
        // contribution before the fit and step checks, then restore its speed
        // once at the last fix. Use the original heights across any IMU gap.
        const motion = this.motionBetween && this.samples.map((s, i) =>
            i === 0 ? { height: 0 } : this.motionBetween(start, s.timestamp));
        const corrected = motion?.every(m => Number.isFinite(m?.height)) && Number.isFinite(motion.at(-1).speed);
        const samples = corrected ? this.samples.map((s, i) =>
            ({ ...s, altitude: s.altitude - motion[i].height })) : this.samples;

        let weight = 0, meanTime = 0, meanHeight = 0;
        for (const s of samples) {
            weight += s.weight;
            meanTime += s.weight * (s.timestamp - timestamp) / 1000;
            meanHeight += s.weight * s.altitude;
        }
        meanTime /= weight;
        meanHeight /= weight;

        let spread = 0, covariance = 0, skew = 0;
        for (const s of samples) {
            const dt = (s.timestamp - timestamp) / 1000 - meanTime;
            spread += s.weight * dt ** 2;
            covariance += s.weight * dt * (s.altitude - meanHeight);
            skew += s.weight * dt ** 3;
        }
        const slope = covariance / spread;
        const speed = slope + (corrected ? motion.at(-1).speed : 0);
        if (!Number.isFinite(speed) || Math.abs(speed) > 12) return null;

        let residual = 0, lastError = 0, lastHeight = samples[0].altitude;
        let travel = 0, rawTravel = 0, suspectStep = 0;
        let curvature = 0, curvatureWeight = 0;
        for (const [i, s] of samples.entries()) {
            const dt = (s.timestamp - timestamp) / 1000 - meanTime;
            const error = s.altitude - meanHeight - slope * dt;
            const stepError = Math.abs(error - lastError);
            if (Math.abs(error) > 1.5 || stepError > 2) return null;
            const step = Math.abs(s.altitude - lastHeight);
            if (stepError > 0.25) suspectStep = Math.max(suspectStep, step);
            travel += step;
            if (i) rawTravel += Math.abs(this.samples[i].altitude - this.samples[i - 1].altitude);
            lastHeight = s.altitude;
            lastError = error;
            residual += s.weight * error ** 2;
            if (corrected) {
                // After subtracting IMU displacement the remaining curvature
                // is -bias/2. Remove the constant and linear parts of t² so
                // irregularly spaced measurements do not mix speed into bias.
                const q = dt * dt - spread / weight - dt * skew / spread;
                curvature += s.weight * q * error;
                curvatureWeight += s.weight * q * q;
            }
        }
        // A single height step between noisy plateaus can mimic a steady slope.
        // Allow a large interval if the fitted rate explains its displacement.
        if (suspectStep > 0.7 * travel) return null;

        // Scale the regression uncertainty by observed scatter. Correlated
        // fixes must not gain unlimited precision from a high callback rate.
        const uncertainty = Math.max(rawTravel < 0.05 ? 0.25 : 0.08, sigma / duration,
            Math.sqrt(Math.max(1, residual / (samples.length - 2)) / spread));
        if (uncertainty > MAX_UNCERTAINTY) return null;
        // Effective time of the slope under constant acceleration, including
        // the shift caused by irregular spacing or asymmetric accuracy weights.
        const centerTime = timestamp + 1000 * (meanTime + skew / (2 * spread));
        if (!corrected) return { speed, uncertainty, timestamp, centerTime };
        // Only use a well-resolved curvature to initialize Hybrid. Noisy
        // height samples can otherwise create a large fictitious sensor bias.
        let initialBias = 0;
        if (curvatureWeight > 0) {
            const bias = -2 * curvature / curvatureWeight;
            const scatter = Math.max(0, residual - curvature ** 2 / curvatureWeight);
            const variance = 4 * scatter / ((samples.length - 3) * curvatureWeight);
            if (Math.abs(bias) > MAX_VERTICAL_BIAS && variance < 0.04 ** 2) return null;
            if (Math.abs(bias) <= MAX_VERTICAL_BIAS) initialBias = bias / (1 + variance / 0.08 ** 2);
        }
        const correctedSpeed = speed - initialBias * (timestamp - centerTime) / 1000;
        return { speed: correctedSpeed, uncertainty, timestamp, centerTime: timestamp, fitCenterTime: centerTime,
            imu: true, initialBias };
    }

    getState(now) {
        const state = this.estimate;
        return state && now >= state.timestamp && now - state.timestamp <= MAX_AGE_MS ? state : null;
    }
}
