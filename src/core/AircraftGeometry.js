// The tablet is on the pilot's thigh, ahead of the helicopter's center of gravity.
export const PILOT_FORWARD_OFFSET_M = 4;

const HISTORY_MS = 12000; // Geolocation fixes up to ten seconds old are accepted.
const MAX_INTERPOLATION_MS = 250;
const MAX_HOLD_MS = 80;

// Timed directions of the nose in the sensor's fixed horizontal frame, with Z up.
// GPS and pressure callbacks have their own clocks and may arrive after a turn.
export class ForwardHistory {
    constructor() {
        this.clear();
    }

    clear() {
        this.poses = [];
    }

    add(time, forward) {
        if (!Number.isFinite(time)) return;
        const last = this.poses.at(-1);
        if (last && time < last.time) return;
        if (last?.time === time) this.poses.pop();
        this.poses.push({ time, forward });
        while (this.poses.length && this.poses[0].time < time - HISTORY_MS) this.poses.shift();
    }

    invalidate(time) {
        if (this.poses.at(-1)?.forward) this.add(time, null);
    }

    at(time) {
        if (!Number.isFinite(time)) return null;
        let low = 0, high = this.poses.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (this.poses[mid].time <= time) low = mid + 1;
            else high = mid;
        }
        const before = this.poses[low - 1], after = this.poses[low];
        if (!before?.forward) return null;
        if (time === before.time) return before.forward;
        if (!after?.forward || after.time - before.time > MAX_INTERPOLATION_MS) {
            return time - before.time <= MAX_HOLD_MS ? before.forward : null;
        }
        const f = (time - before.time) / (after.time - before.time);
        const a = before.forward, b = after.forward;
        const east = a.east + f * (b.east - a.east);
        const north = a.north + f * (b.north - a.north);
        const up = a.up + f * (b.up - a.up);
        const length = Math.hypot(east, north, up);
        if (length < 0.5) return null; // Incompatible attitudes within one short interval.
        return { east: east / length, north: north / length, up: up / length };
    }
}
