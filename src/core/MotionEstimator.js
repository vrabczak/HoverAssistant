import { RotorVibration } from './RotorVibration.js';
import { MotionConfirmation } from './MotionConfirmation.js';

// All times are monotonic milliseconds. The caller supplies horizontal, gravity-free
// acceleration in earth axes (m/s²). The output is a short-term velocity trend.
const BLOCK_MS = 140;
const CONFIRM_MS = 320;
const MAX_SAMPLE_GAP_MS = 180;
const STALE_MS = 450;
const HOLD_MS = 3000;
const COAST_LIMIT_MS = 12000;
const CALIBRATION_MS = 3500;
const MIN_SPEED = 0.12;
const FLIGHT_MIN_ACCELERATION = 0.28;
const FLIGHT_MAX_NOISE = 0.9;
const FLIGHT_CONFIRM_MS = 560;
const ACCELERATION_BLOCKS = 3;
const INS_BLOCK_MS = 100;
const INS_CONFIRM_MS = 240;
const INS_CALIBRATION_MS = 750;
const INS_MIN_ACCELERATION = 0.07;
const INS_NOISE_LIMIT_FLOOR = 1.8;
const INS_MIN_SPEED = 0.055;
const HYBRID_VERTICAL_CONFIRM_ACCELERATION = 0.15;

function emptyBlock(filtered) {
    return { ms: 0, east: 0, north: 0, energy: 0, samples: 0, points: filtered ? [] : null };
}

export class MotionEstimator {
    constructor({ onAccelerationBlock = null, integrateTrend = !onAccelerationBlock, vertical = false } = {}) {
        this.onAccelerationBlock = onAccelerationBlock;
        this.integrateTrend = integrateTrend;
        this.vertical = vertical;
        this.profile = null;
        this.inFlight = false;
        this.ins = false;
        this.hybrid = false;
        this.reset();
    }

    setHybrid(enabled) {
        if (this.hybrid === enabled) return;
        this.hybrid = enabled;
        this.resetFilters();
    }

    resetFilters() {
        const enabled = this.ins || this.hybrid;
        this.rotor = enabled ? new RotorVibration() : null;
        this.confirmation = enabled ? new MotionConfirmation() : null;
        this.block = emptyBlock(enabled);
        this.accelerationWindow = [];
        this.acceleration = null;
    }

    // Pressure can independently confirm a change of vertical speed. Require
    // two consecutive IMU blocks to agree with the pressure curvature.
    confirmVertical(acceleration, time) {
        const pending = this.confirmation?.pending;
        if (!this.hybrid || !this.vertical || !pending || pending.length < 2 ||
            Math.abs(time - pending.at(-1).timestamp) > MAX_SAMPLE_GAP_MS ||
            Math.abs(acceleration) < HYBRID_VERTICAL_CONFIRM_ACCELERATION) return;
        if (pending.slice(-2).every(b => Math.abs(b.east - acceleration) <= 0.3 * Math.abs(acceleration))) {
            this.publishBlocks(this.confirmation.confirm());
        }
    }

    reset() {
        this.clearTrend();
        this.referenceLost = this.vertical && !this.ins && !!this.profile;
        this.resetFilters();
        this.previousTime = null;
        this.recoverAt = 0;
        this.quality = 'waiting';
        this.calibration = this.inFlight ? 'in-flight' : this.profile ? 'calibrated' : 'uncalibrated';
        this.calibrationRun = null;
    }

    clearTrend() {
        this.east = 0;
        this.north = 0;
        this.lastEvidence = null;
        this.coastSince = null;
        this.candidate = null;
        this.positionAnchor = null;
    }

    startCalibration(now = performance.now(), { ins = false } = {}) {
        this.inFlight = false;
        // INS and aircraft profiles use different calibration thresholds and reference points.
        if (this.ins !== ins) this.profile = null;
        this.ins = ins;
        this.reset();
        this.calibration = 'collecting';
        this.quality = 'calibrating';
        this.calibrationRun = { start: now, ms: 0, blocks: [] };
        return this.getState(now);
    }

    startInFlight(now = performance.now()) {
        this.inFlight = true;
        this.ins = false;
        this.profile = null;
        this.reset();
        return this.getState(now);
    }

    rejectMotion(time) {
        this.clearTrend();
        if (this.vertical && !this.ins && this.profile) this.referenceLost = true;
        this.resetFilters();
        this.quality = 'uncertain';
        this.recoverAt = time + 450;
        if (this.calibrationRun) {
            this.calibrationRun = null;
            this.calibration = 'failed';
        }
    }

    updateMotion({ timestamp, east, north, rotationRate }) {
        if (!Number.isFinite(timestamp)) return this.getState();
        const previous = this.previousTime;
        if (previous !== null && timestamp <= previous) return this.getState(previous);
        this.previousTime = timestamp;

        if (!Number.isFinite(east) || !Number.isFinite(north) ||
            Math.hypot(east, north) > 12 || Math.abs(rotationRate ?? 0) > (this.calibrationRun ? 8 : 120) ||
            (previous !== null && timestamp - previous > MAX_SAMPLE_GAP_MS)) {
            this.rejectMotion(timestamp);
            return this.getState(timestamp);
        }
        if (previous === null || timestamp < this.recoverAt) return this.getState(timestamp);

        const dt = timestamp - previous;
        const block = this.block;
        block.ms += dt;
        block.east += east * dt;
        block.north += north * dt;
        block.energy += (east * east + north * north) * dt;
        block.samples++;
        block.points?.push({ timestamp, dt, east, north });
        const blockMs = this.ins ? INS_BLOCK_MS : BLOCK_MS;
        if (block.ms < blockMs || (this.ins && block.samples < 2)) return this.getState(timestamp);

        // Compare mean acceleration with the varying part in the same time window.
        // Oscillations can carry considerable energy yet provide little net impulse.
        const meanEast = block.east / block.ms;
        const meanNorth = block.north / block.ms;
        const noise = Math.sqrt(Math.max(0, block.energy / block.ms - meanEast ** 2 - meanNorth ** 2));
        this.block = emptyBlock(this.rotor);
        const limit = this.profile?.maxNoise ?? (this.inFlight ? FLIGHT_MAX_NOISE : 1.45);
        // Even a perfectly periodic signal can exceed the usable sensor range.
        // Keep a raw guard independent of the fit and the residual noise test.
        const rawLimit = this.calibrationRun ? 2.4 : this.rotor ? Math.max(INS_NOISE_LIMIT_FLOOR, limit) : limit;
        if (block.samples < 2 || noise > rawLimit) {
            this.rejectMotion(timestamp);
            return this.getState(timestamp);
        }
        const blocks = this.rotor ? this.rotor.add({ timestamp, ms: block.ms, points: block.points }) :
            [{ timestamp, ms: block.ms, east: meanEast, north: meanNorth, noise }];
        if (this.inFlight && blocks.length > 1) this.confirmation.setReference(blocks);
        for (const sample of blocks) {
            if (this.calibrationRun) {
                this.calibrate(sample.timestamp, sample.ms, sample.east, sample.north, sample.noise);
                if (this.calibration === 'failed') break;
            } else if (sample.noise > limit) {
                this.rejectMotion(timestamp);
                break;
            } else {
                this.acceptBlock(sample);
            }
        }
        return this.getState(timestamp);
    }

    acceptBlock(sample) {
        this.quality = 'good';
        sample.east -= this.profile?.east ?? 0;
        sample.north -= this.profile?.north ?? 0;
        // Keep small changes available to the Hybrid height and bias filter.
        const threshold = this.hybrid && this.vertical ? HYBRID_VERTICAL_CONFIRM_ACCELERATION :
            this.profile?.minAcceleration ?? 0.10;
        this.publishBlocks(this.confirmation ? this.confirmation.add(sample, threshold) : [sample]);
    }

    publishBlocks(blocks) {
        const minimum = this.profile?.minAcceleration ?? (this.inFlight ? FLIGHT_MIN_ACCELERATION : 0.15);
        const aircraft = this.onAccelerationBlock && !this.ins;
        const ringThreshold = aircraft && this.inFlight ? 0.10 : minimum;
        for (const block of blocks) {
            const { timestamp, ms, east, north, noise } = block;
            this.filterAcceleration(east - (this.confirmation?.east ?? 0), north - (this.confirmation?.north ?? 0),
                ms, Math.max(ringThreshold, noise * 0.35));
            // The display deadband must not erase gradual changes of speed.
            if (this.onAccelerationBlock && (aircraft || this.integrateTrend)) this.onAccelerationBlock(block);
            if (!aircraft || this.integrateTrend) this.integrate(timestamp, ms, east, north, minimum);
        }
    }

    calibrate(time, ms, east, north, noise) {
        const run = this.calibrationRun;
        if (Math.hypot(east, north) > 0.85 || noise > 2.4) {
            this.rejectMotion(time);
            return;
        }
        run.ms += ms;
        run.blocks.push({ ms, east, north, noise });
        if (run.ms < this.calibrationDuration) return;

        const average = (property) => run.blocks.reduce((sum, b) => sum + b[property] * b.ms, 0) / run.ms;
        const biasEast = average('east');
        const biasNorth = average('north');
        const variation = Math.sqrt(run.blocks.reduce((sum, b) =>
            sum + ((b.east - biasEast) ** 2 + (b.north - biasNorth) ** 2) * b.ms, 0) / run.ms);
        if (Math.hypot(biasEast, biasNorth) > 0.35 || variation > 0.38) {
            this.rejectMotion(time);
            return;
        }
        const noiseFloor = this.ins ? INS_NOISE_LIMIT_FLOOR : 0.85;
        const minimum = this.ins ? INS_MIN_ACCELERATION : this.vertical ? 0.05 : 0.10;
        this.profile = {
            east: biasEast, north: biasNorth,
            minAcceleration: Math.max(minimum, 2.8 * variation),
            maxNoise: Math.min(2.4, Math.max(noiseFloor, 2.2 * average('noise') + 0.25))
        };
        this.calibrationRun = null;
        this.referenceLost = false;
        this.calibration = 'calibrated';
        this.quality = 'good';
    }

    filterAcceleration(east, north, ms, deadband) {
        const magnitude = Math.hypot(east, north);
        const history = this.accelerationWindow;
        const requiredBlocks = this.ins ? 2 : ACCELERATION_BLOCKS;
        if (magnitude <= deadband) {
            history.length = 0;
            this.acceleration = { east: 0, north: 0 };
            return;
        }
        // Require consecutive, directionally consistent block means before moving the marker.
        if (history.length === requiredBlocks) history.shift();
        if (history.some(b => b.east * east + b.north * north < 0.7 * b.magnitude * magnitude)) {
            history.length = 0;
        }
        history.push({ east, north, ms, magnitude });
        if (history.length < requiredBlocks) {
            if (this.acceleration !== null) this.acceleration = { east: 0, north: 0 };
            return;
        }
        let totalMs = 0, sumEast = 0, sumNorth = 0;
        for (const block of history) {
            totalMs += block.ms;
            sumEast += block.east * block.ms;
            sumNorth += block.north * block.ms;
        }
        this.acceleration = { east: sumEast / totalMs, north: sumNorth / totalMs };
    }

    integrate(time, ms, east, north, minimum) {
        // A brief jolt cannot start a trend. Accumulate impulse only after several
        // consecutive windows agree on the acceleration direction, including braking.
        const acceleration = Math.hypot(east, north);
        const confirmMs = this.ins ? INS_CONFIRM_MS : this.inFlight ? FLIGHT_CONFIRM_MS : CONFIRM_MS;
        // After INS detects movement, keep both acceleration and braking impulses.
        // Reconfirming every direction change can count the push and drop the braking.
        const insMoving = this.ins && this.lastEvidence !== null;
        if (acceleration >= minimum) {
            const last = this.candidate;
            if (!last || (last.unitEast * east + last.unitNorth * north) < 0.7 * acceleration) {
                this.candidate = { east: 0, north: 0, ms: 0, confirmed: false };
            }
            const candidate = this.candidate;
            candidate.unitEast = east / acceleration;
            candidate.unitNorth = north / acceleration;
            candidate.east += east * ms / 1000;
            candidate.north += north * ms / 1000;
            candidate.ms += ms;
            if (insMoving || candidate.confirmed || candidate.ms >= confirmMs) {
                this.east += candidate.east;
                this.north += candidate.north;
                candidate.confirmed = true;
                candidate.east = candidate.north = 0;
                this.lastEvidence = time;
                this.coastSince = time;
            }
        } else {
            this.candidate = null;
        }
        // A quiet stream after an airborne start supplies no absolute velocity.
        // Preserve the accumulated change but show it only near an observed impulse.
        if (this.inFlight || this.lastEvidence === null) return;
        if (time - this.lastEvidence > COAST_LIMIT_MS) {
            if (this.vertical && !this.ins && Math.abs(this.east) >= this.minimumSpeed) this.referenceLost = true;
            this.clearTrend();
            return;
        }
        // Decaying an unobserved descent towards zero would turn the later
        // braking impulse into an apparent climb. Expire this estimate instead.
        if (this.vertical && !this.ins) return;
        if (time - this.coastSince <= HOLD_MS) return;
        // Constant velocity has no acceleration signature. Keep a short coast, then
        // fade uncorroborated estimates; an undetected stop must not leave a fixed arrow.
        const decay = Math.exp(-ms / 2400);
        this.east *= decay;
        this.north *= decay;
        if (Math.hypot(this.east, this.north) < this.minimumSpeed) {
            this.clearTrend();
        }
    }

    updatePosition({ timestamp, east, north, accuracy }) {
        // Even a delayed fix with a different clock must not time out an INS
        // calibration or make a fresh inertial estimate look stale.
        if (this.ins) return this.getState(this.previousTime ?? this.calibrationRun?.start);
        const now = Number.isFinite(timestamp) ? Math.max(this.previousTime ?? timestamp, timestamp) :
            (this.previousTime ?? performance.now());
        const state = this.getState(now);
        // GPS cannot constrain an unknown starting speed.
        if (this.inFlight) return state;
        if (!state.active || ![timestamp, east, north, accuracy].every(Number.isFinite) ||
            accuracy < 0 || accuracy > 10 || Math.abs(timestamp - this.previousTime) > 1500) {
            this.positionAnchor = null;
            return state;
        }
        const anchor = this.positionAnchor;
        if (anchor && timestamp <= anchor.timestamp) return state;
        if (!anchor || timestamp - anchor.timestamp > 12000) {
            this.positionAnchor = { timestamp, east, north, accuracy };
            return state;
        }
        const elapsed = (timestamp - anchor.timestamp) / 1000;
        if (elapsed < 3) return state;

        // Position can constrain speed along the inertially observed direction only.
        // Include both fix radii before interpreting displacement as a discrepancy.
        const de = east - anchor.east;
        const dn = north - anchor.north;
        const along = (de * this.east + dn * this.north) / state.speed;
        const uncertainty = Math.hypot(accuracy, anchor.accuracy);
        if (state.speed * elapsed > along + uncertainty) {
            const upperSpeed = Math.max(0, (along + uncertainty) / elapsed);
            const gain = Math.min(0.4, 1 - Math.exp(-elapsed / 12));
            const scale = 1 - gain * (1 - upperSpeed / state.speed);
            this.east *= scale;
            this.north *= scale;
        } else if (along > uncertainty && along > 0.85 * Math.hypot(de, dn) &&
            Math.abs(along / elapsed - state.speed) <= Math.max(0.15, state.speed * 0.4)) {
            this.coastSince = Math.max(this.coastSince, timestamp);
        }
        this.positionAnchor = { timestamp, east, north, accuracy };
        return this.getState(this.previousTime);
    }

    get minimumSpeed() {
        if (this.vertical && !this.ins && !this.inFlight) return 0.035;
        return this.ins ? INS_MIN_SPEED : MIN_SPEED;
    }

    get calibrationDuration() {
        return this.ins ? INS_CALIBRATION_MS : CALIBRATION_MS;
    }

    getState(now = performance.now()) {
        if (this.calibrationRun && now - this.calibrationRun.start > CALIBRATION_MS * 2) {
            this.rejectMotion(now);
        }
        let quality = this.quality;
        if (this.previousTime !== null && now - this.previousTime > STALE_MS) quality = 'stale';
        const speed = Math.hypot(this.east, this.north);
        const recentImpulse = this.lastEvidence !== null && now - this.lastEvidence <= HOLD_MS;
        const observed = quality === 'good' && !this.referenceLost && (this.inFlight ? recentImpulse :
            this.calibration === 'calibrated' || this.lastEvidence !== null);
        const active = observed && speed >= this.minimumSpeed;
        return {
            east: active ? this.east : 0, north: active ? this.north : 0,
            speed: active ? speed : 0, active, quality, calibration: this.calibration,
            relative: this.inFlight, observed,
            acceleration: quality === 'good' ? this.acceleration : null,
            calibrationProgress: this.calibrationRun ? this.calibrationRun.ms / this.calibrationDuration :
                Number(this.calibration === 'calibrated')
        };
    }
}
