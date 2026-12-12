import { toLocalMeters } from './LocalPosition.js';

// The browser reports the tablet's ground speed and true track. Position
// accuracy is in metres and says nothing about the error of either quantity.
export const MAX_VELOCITY_AGE_MS = 3000;

function fresh(timestamp, now) {
    return Number.isFinite(timestamp) && now - timestamp <= MAX_VELOCITY_AGE_MS && timestamp <= now + 1000;
}

export function gpsVelocity(fix, now = Date.now()) {
    if (!fresh(fix?.timestamp, now) || !Number.isFinite(fix.speed) || fix.speed < 0) return null;
    const { speed, heading } = fix;
    const track = Number.isFinite(heading) && heading >= 0 && heading < 360;
    const angle = heading * Math.PI / 180;
    return {
        speed, geographic: true, observed: true, quality: 'good', active: track && speed >= 0.05,
        east: speed === 0 ? 0 : track ? speed * Math.sin(angle) : null,
        north: speed === 0 ? 0 : track ? speed * Math.cos(angle) : null
    };
}

// Compare the velocity with unsmoothed fixes in the same frame. In particular,
// the chord between two antenna positions in a turn is not the CG's track.
const MAX_TRACK_WINDOW_MS = 8000;
const MIN_TRACK_SPAN_MS = 2500;
const MIN_TRACK_FIXES = 4;

// Given a unit CG course, the antenna's cross-track velocity is entirely
// due to rotation. Recover the along-track component from its measured speed.
function speedOnCourse(sample, x, y) {
    const { rotation, tabletSpeed } = sample;
    if (!rotation) return tabletSpeed;
    const along = rotation.east * x + rotation.north * y;
    const across = rotation.east * y - rotation.north * x;
    const square = tabletSpeed ** 2 - across ** 2;
    if (square < 0) return null;
    const component = Math.sqrt(square);
    // No solution, or two possible positive speeds on this course.
    return component >= Math.abs(along) ? component - along : null;
}

function consistentLeg(a, b, x, y) {
    const step = toLocalMeters(a, b);
    const length = Math.hypot(step.east, step.north);
    const first = speedOnCourse(a, x, y), last = speedOnCourse(b, x, y);
    if (!(first > 0 && last > 0)) return false;
    const expected = (first + last) * (b.timestamp - a.timestamp) / 2000;
    return length >= 0.5 * expected && length <= 1.6 * expected &&
        step.east * x + step.north * y >= 0.9 * length;
}

function trackFromPositions(samples) {
    const end = samples.at(-1);
    // Prefer a short baseline after a change of direction. If scatter masks
    // the motion, try a longer one within the same uninterrupted run.
    for (let i = samples.length - MIN_TRACK_FIXES; i >= 0; --i) {
        const start = samples[i];
        if (end.timestamp - start.timestamp < MIN_TRACK_SPAN_MS) continue;
        const { east, north } = toLocalMeters(start, end);
        const distance = Math.hypot(east, north);
        if (distance < Math.max(2, start.accuracy, end.accuracy)) continue;
        const x = east / distance, y = north / distance;
        // Require a large, sustained disagreement (at least 60°). A fresh
        // change of native track takes precedence over past displacement.
        if (end.east * x + end.north * y > 0.5 * end.speed) continue;
        const midTime = (start.timestamp + end.timestamp) / 2;
        const mid = samples.find(s => s.timestamp >= midTime);
        // Both halves must independently support the displacement, so a
        // single jump or a reversal cannot establish a course.
        if (!consistentLeg(start, mid, x, y) || !consistentLeg(mid, end, x, y) ||
            samples.slice(i).some(s => s.east * x + s.north * y > 0.5 * s.speed)) continue;
        const speed = speedOnCourse(end, x, y);
        return { speed, east: speed * x, north: speed * y };
    }
    return null;
}

function conflictsWithTurn(samples) {
    const end = samples.at(-1);
    if (!end.rotation) return false;
    const recent = samples.filter(s => end.timestamp - s.timestamp <= 4000);
    const start = recent[0], seconds = (end.timestamp - start.timestamp) / 1000;
    if (recent.length < MIN_TRACK_FIXES || seconds * 1000 < MIN_TRACK_SPAN_MS) return false;
    const threshold = Math.max(2, start.accuracy, end.accuracy);
    // The rotation explains the tablet speed while all CG positions stay
    // together. A conflicting track does not establish a CG translation.
    return recent.every(s => {
        const armSpeed = Math.hypot(s.rotation.east, s.rotation.north);
        const { east, north } = toLocalMeters(start, s);
        return armSpeed > 0.3 && Math.abs(armSpeed - s.tabletSpeed) < 0.25 &&
            s.speed * seconds > threshold && Math.hypot(east, north) < threshold / 2;
    });
}

export class GPSVelocityTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.clearHistory();
        this.state = null;
        this.timestamp = null;
    }

    clearHistory() {
        this.samples = [];
        this.lastConflict = null;
    }

    getState(now = Date.now()) {
        return fresh(this.timestamp, now) ? this.state : null;
    }

    update(fix, cg, rotation, now = Date.now()) {
        if (this.timestamp !== null && fix.timestamp <= this.timestamp) return this.getState(now);
        const gps = gpsVelocity(fix, now);
        const atCG = Boolean(cg && Number.isFinite(rotation?.east) && Number.isFinite(rotation?.north));
        const last = this.samples.at(-1);
        if (last && (atCG !== Boolean(last.rotation) || fix.timestamp - last.timestamp > MAX_VELOCITY_AGE_MS)) {
            this.clearHistory();
        }
        this.timestamp = fix.timestamp;
        if (!gps || !Number.isFinite(gps.east)) {
            this.clearHistory();
            this.state = gps;
            return gps;
        }

        // Remove the antenna's instantaneous velocity exactly once, before
        // either the GPS display or the Hybrid filter consumes this fix.
        const east = gps.east - (atCG ? rotation.east : 0);
        const north = gps.north - (atCG ? rotation.north : 0);
        const speed = atCG ? Math.hypot(east, north) : gps.speed;
        this.state = { ...gps, atCG, east, north, speed, active: speed >= 0.05 };
        if (!this.state.active || !(fix.accuracy > 0 && fix.accuracy <= 10)) {
            this.clearHistory();
            return this.state;
        }

        const point = atCG ? cg : fix;
        this.samples.push({ ...point, east, north, speed, rotation: atCG ? rotation : null, tabletSpeed: gps.speed });
        while (fix.timestamp - this.samples[0].timestamp > MAX_TRACK_WINDOW_MS) this.samples.shift();
        const course = trackFromPositions(this.samples);
        if (course) {
            this.lastConflict = fix;
            this.state = { ...this.state, ...course, positionTrack: true, active: course.speed >= 0.05 };
        } else if (conflictsWithTurn(this.samples)) {
            this.state = null;
        } else if (this.lastConflict && fix.timestamp - this.lastConflict.timestamp <= MAX_VELOCITY_AGE_MS &&
            Math.cos((fix.heading - this.lastConflict.heading) * Math.PI / 180) > 0.8) {
            // Do not immediately snap back to the same rejected track during
            // a direction change or a noisy fix. Keep only the measured speed.
            this.state = { ...gps, active: false, east: null, north: null };
        }
        return this.state;
    }
}

// Model parameters, not measured accuracies. The web API has no speed accuracy.
const GPS_VARIANCE = 0.25 ** 2;            // (m/s)² per axis
const GPS_CHANGE = 0.05;                  // m/s, ignore small fluctuations around the last distinct vector
const REPEAT_DECAY_MS = 650;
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
        this.replay = null;
    }

    addAcceleration({ timestamp, ms, east, north, noise, confirmed }) {
        if (![timestamp, ms, east, north, noise].every(Number.isFinite) || ms <= 0 ||
            timestamp <= (this.blocks.at(-1)?.timestamp ?? -Infinity)) return;
        this.blocks.push({ timestamp, start: timestamp - ms, east, north, noise, confirmed });
        const replay = this.replay;
        if (replay && timestamp >= replay.fixes[0].time) {
            // Restore the last complete posterior before replaying each fix.
            // predict() splits this block at capture time. Later fixes that
            // still lack IMU coverage remain provisional.
            this.anchor = replay.anchor;
            this.outlier = replay.outlier;
            this.replay = null;
            for (const fix of replay.fixes) this.correct(fix.time, fix.east, fix.north);
        }
        while (this.blocks[0].timestamp < timestamp - MAX_VELOCITY_AGE_MS) this.blocks.shift();
    }

    predict(time) {
        const state = { ...this.anchor };
        for (const block of this.blocks) {
            const start = Math.max(state.time, block.start);
            const end = Math.min(time, block.timestamp);
            if (end <= start) continue;
            const dt = (end - start) / 1000;
            if (block.confirmed) state.maneuver = true;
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
        // Keep GPS responsive while the motion filter checks a short impulse.
        // Both the anchor and outlier are replaced, never mutated in place.
        if (this.replay && time - this.replay.fixes[0].time > MAX_VELOCITY_AGE_MS) this.replay = null;
        if (!this.replay && this.anchor && time > (this.blocks.at(-1)?.timestamp ?? -Infinity)) {
            this.replay = { anchor: this.anchor, outlier: this.outlier, fixes: [] };
        }
        this.replay?.fixes.push({ time, east, north });
        const measurement = { time, east, north };
        if (this.anchor && time - this.anchor.time <= MAX_VELOCITY_AGE_MS) {
            const p = this.predict(time);
            const de = east - p.east, dn = north - p.north;
            // Freshness and a *change* of velocity are separate clocks. A
            // repeated zero, just like any other repeat, is not a stop signal.
            const last = p.reference;
            const change = Math.hypot(east - last.east, north - last.north);
            const changed = change >= GPS_CHANGE ||
                ((east === 0 && north === 0) !== (last.east === 0 && last.north === 0));
            // Only confirmed acceleration can override repeated GPS. In a
            // steady stream keep learning bias without fading the speed.
            const error = Math.hypot(de, dn);
            const maneuver = !changed && p.maneuver && error >= GPS_CHANGE;
            const weight = maneuver ? Math.exp(-(time - last.time) / REPEAT_DECAY_MS) : 1;
            const variance = p.vv + GPS_VARIANCE;
            // A lagging reading can still be consistent with the last GPS
            // vector even when it disagrees with a confirmed IMU prediction.
            if (error <= 4 * Math.sqrt(variance) || (p.maneuver && change <= 4 * Math.sqrt(variance))) {
                // A distinct, plausible GPS vector sets the speed at capture.
                // Only subsequent IMU intervals move it to the display time.
                const kv = changed ? 1 : weight * p.vv / variance;
                // A step from a lagging provider is not evidence of sensor bias.
                const kb = maneuver || (changed && error > 0.15) ? 0 : p.vb / variance;
                // Joseph covariance update for the adjusted gains. The usual
                // short form assumes the unmodified Kalman gain.
                this.anchor = {
                    time, east: changed ? east : p.east + kv * de, north: changed ? north : p.north + kv * dn,
                    reference: changed ? measurement : last, maneuver,
                    biasEast: p.biasEast + kb * de, biasNorth: p.biasNorth + kb * dn,
                    vv: (1 - kv) ** 2 * p.vv + kv ** 2 * GPS_VARIANCE,
                    vb: (1 - kv) * p.vb + kb * (kv * variance - p.vv),
                    bb: p.bb - 2 * kb * p.vb + kb ** 2 * variance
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
        this.anchor = { ...measurement, reference: measurement, biasEast: 0, biasNorth: 0,
            vv: GPS_VARIANCE, vb: 0, bb: 0.15 ** 2 };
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
