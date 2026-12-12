const WINDOW_MS = 1000;
const QUIET_MS = 200;
const MAX_RESIDUAL = 0.20;

// A tablet shifting on a thigh accelerates and then brakes. Wait for the
// second impulse before publishing a new movement. Once confirmed, forward
// changes (including pilot corrections) immediately until acceleration settles.
export class MotionConfirmation {
    constructor() {
        this.pending = [];
        this.quiet = QUIET_MS;
        this.east = 0;
        this.north = 0;
    }

    // On an airborne start a small steady offset can keep the detector
    // permanently open. Use the warm-up only as a reference for detecting
    // changes. The Kalman filter still receives the measured acceleration.
    setReference(blocks) {
        const x = blocks.reduce((sum, b) => sum + b.east, 0) / blocks.length;
        const y = blocks.reduce((sum, b) => sum + b.north, 0) / blocks.length;
        if (Math.hypot(x, y) <= 0.15 && blocks.every(b => Math.hypot(b.east - x, b.north - y) < 0.05)) {
            this.east = x;
            this.north = y;
        }
    }

    add(block, minimum) {
        const moving = Math.hypot(block.east - this.east, block.north - this.north) >= minimum;
        if (!this.pending.length && (this.quiet < QUIET_MS || !moving)) {
            this.quiet = moving ? 0 : this.quiet + block.ms;
            block.confirmed = moving;
            return [block];
        }

        const blocks = this.pending;
        blocks.push(block);
        this.quiet = moving ? 0 : this.quiet + block.ms;
        // The first above-threshold sample can be anywhere in its block.
        if (block.timestamp - blocks[0].timestamp < WINDOW_MS) return [];
        let east = 0, north = 0, total = 0;
        for (const b of blocks) {
            east += (b.east - this.east) * b.ms;
            north += (b.north - this.north) * b.ms;
            total += Math.hypot(b.east - this.east, b.north - this.north) * b.ms;
        }
        // Compare vector impulses, not just peaks or a sign change on one
        // axis. Preserve the timeline for GPS and pressure integration.
        if (Math.hypot(east, north) <= MAX_RESIDUAL * total) {
            this.pending = [];
            this.quiet = QUIET_MS;
            return blocks.map(b => ({ ...b, east: this.east, north: this.north }));
        }
        return this.confirm();
    }

    confirm() {
        const blocks = this.pending;
        this.pending = [];
        for (const block of blocks) block.confirmed = true;
        return blocks;
    }
}
