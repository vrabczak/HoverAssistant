// The browser reports the tablet's ground speed and true track. Position
// accuracy is in metres and says nothing about the error of either quantity.
export const MAX_VELOCITY_AGE_MS = 3000;

export function gpsVelocity(fix, now = Date.now()) {
    if (!fix || !Number.isFinite(fix.timestamp) || now - fix.timestamp > MAX_VELOCITY_AGE_MS ||
        fix.timestamp > now + 1000 || !Number.isFinite(fix.speed) || fix.speed < 0) return null;
    const { speed, heading } = fix;
    const track = Number.isFinite(heading) && heading >= 0 && heading < 360;
    const angle = heading * Math.PI / 180;
    return {
        speed, geographic: true, observed: true, quality: 'good', active: track && speed >= 0.05,
        east: speed === 0 ? 0 : track ? speed * Math.sin(angle) : null,
        north: speed === 0 ? 0 : track ? speed * Math.cos(angle) : null
    };
}

// Model parameters, not measured accuracies. The web API has no speed accuracy.
const GPS_VARIANCE = 0.25 ** 2;            // (m/s)² per axis
const VELOCITY_NOISE = 0.18 ** 2;          // velocity variance growth per second
const BIAS_NOISE = 0.035 ** 2;             // acceleration bias variance growth per second

// Two independent Kalman filters for [velocity, acceleration bias] in true
// east and north. Both axes have the same covariance and measurement times.
// The posterior stays at GPS capture time. Replay the short, validated IMU
// intervals after it so a delayed GPS callback never double-counts an impulse.
export class HorizontalVelocity {
    constructor() {
        this.reset();
    }

    reset() {
        this.anchor = null;
        this.blocks = [];
        this.outlier = null;
    }

    addAcceleration({ timestamp, ms, east, north, noise }) {
        if (![timestamp, ms, east, north, noise].every(Number.isFinite) || ms <= 0 ||
            timestamp <= (this.blocks.at(-1)?.timestamp ?? -Infinity)) return;
        this.blocks.push({ timestamp, start: timestamp - ms, east, north, noise });
        while (this.blocks[0].timestamp < timestamp - MAX_VELOCITY_AGE_MS) this.blocks.shift();
    }

    predict(time) {
        const state = { ...this.anchor };
        for (const block of this.blocks) {
            const start = Math.max(state.time, block.start);
            const end = Math.min(time, block.timestamp);
            if (end <= start) continue;
            const dt = (end - start) / 1000;
            state.east += (block.east - state.biasEast) * dt;
            state.north += (block.north - state.biasNorth) * dt;
            // F = [[1, -dt], [0, 1]]. Unobserved intervals have no known impulse.
            state.vv += (state.bb * dt - 2 * state.vb) * dt + (block.noise * dt) ** 2;
            state.vb -= state.bb * dt;
            state.bb += BIAS_NOISE * dt;
            state.time = end;
        }
        state.vv += VELOCITY_NOISE * Math.max(0, time - this.anchor.time) / 1000;
        state.time = time;
        return state;
    }

    correct(time, east, north) {
        if (![time, east, north].every(Number.isFinite) ||
            time <= (this.outlier ?? this.anchor)?.time) return;
        if (this.anchor && time - this.anchor.time <= MAX_VELOCITY_AGE_MS) {
            const p = this.predict(time);
            const de = east - p.east, dn = north - p.north;
            const variance = p.vv + GPS_VARIANCE;
            if (Math.hypot(de, dn) <= 4 * Math.sqrt(variance)) {
                const kv = p.vv / variance, kb = p.vb / variance;
                this.anchor = {
                    time, east: p.east + kv * de, north: p.north + kv * dn,
                    biasEast: p.biasEast + kb * de, biasNorth: p.biasNorth + kb * dn,
                    vv: (1 - kv) * p.vv, vb: (1 - kv) * p.vb, bb: p.bb - kb * p.vb
                };
                this.outlier = null;
                return;
            }
            // Suppress an isolated jump. Two consistent fixes can establish
            // a new baseline after a real discontinuity.
            if (!this.outlier || Math.hypot(east - this.outlier.east, north - this.outlier.north) >
                4 * Math.sqrt(variance)) {
                this.outlier = { time, east, north };
                return;
            }
        }
        this.anchor = { time, east, north, biasEast: 0, biasNorth: 0, vv: GPS_VARIANCE, vb: 0, bb: 0.15 ** 2 };
        this.outlier = null;
    }

    getState(now) {
        if (!this.anchor || this.outlier || now - this.anchor.time > MAX_VELOCITY_AGE_MS) return null;
        const { east, north, vv } = this.predict(now);
        const speed = Math.hypot(east, north);
        // A small vector can have a meaningful magnitude but an unstable bearing.
        return { east, north, speed, geographic: true, observed: true, quality: 'good',
            active: speed >= 2 * Math.sqrt(vv) };
    }
}
