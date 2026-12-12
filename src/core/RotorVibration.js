// Nominal Mi-8 main rotor. The browser supplies event times, not a fixed
// sample clock or a live tachometer.
const ROTOR_HZ = 192 / 60;
const BLADE_HZ = 5 * ROTOR_HZ;
const REV_MS = 1000 / ROTOR_HZ;
const MAX_PERCENT = 5;

function dot(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
}

// Estimate the sin and cos coefficients on first differences, so constant
// acceleration and sensor bias do not enter the fit. Subtract the original
// waves, keeping the time and magnitude of a sustained acceleration.
function fit(samples, duration, excluded = null) {
    const differences = values => values.slice(1).map((v, i) => excluded?.[i] ? 0 : v - values[i]);
    const east = samples.map(p => p.east);
    const north = samples.map(p => p.north);
    const dx = differences(east), dy = differences(north);
    // Use the same resolvable harmonics for every trial. The 40 Hz threshold
    // for blade passage leaves margin above 2 × 16.8 Hz even at maximum rpm.
    const hz = samples.length * 1000 / duration;
    const tones = [ROTOR_HZ, BLADE_HZ].filter(f => hz >= 2.5 * f);
    const energyIn = dot(dx, dx) + dot(dy, dy);
    if (!tones.length || energyIn < 1e-12) return { east, north };
    const times = samples.map(p => 2 * Math.PI * (p.timestamp - samples[0].timestamp) / 1000);
    let best = { basis: [], explained: 0, offset: 0, sweep: 0 };
    // Both tones follow one shaft speed. Integrate a linear speed change
    // from offset - sweep to offset + sweep, staying inside the rpm limits.
    function trial(offset, sweep) {
        if (Math.abs(offset) + Math.abs(sweep) > MAX_PERCENT) return;
        const angles = times.map(t => t * (1 + (offset + sweep * (t / times.at(-1) - 1)) / 100));
        const basis = [];
        let explained = 0;
        for (const tone of tones) {
            for (const trig of [Math.sin, Math.cos]) {
                const wave = angles.map(t => trig(tone * t));
                const delta = differences(wave);
                // Orthogonalize on the actual sample times, including jitter.
                for (const previous of basis) {
                    const scale = dot(delta, previous.delta) / previous.energy;
                    for (let k = 0; k < wave.length; k++) wave[k] -= scale * previous.wave[k];
                    for (let k = 0; k < delta.length; k++) delta[k] -= scale * previous.delta[k];
                }
                const energy = dot(delta, delta);
                if (energy < 1e-6) continue;
                const x = dot(delta, dx) / energy, y = dot(delta, dy) / energy;
                explained += (x * x + y * y) * energy;
                basis.push({ wave, delta, energy, x, y });
            }
        }
        if (explained > best.explained) best = { basis, explained, offset, sweep };
    }

    // Search in 1% steps, then refine only around the strongest match.
    // Fit a sweep only when the rotor already explains most of the signal.
    for (let i = -MAX_PERCENT; i <= MAX_PERCENT; i++) trial(i, 0);
    for (const step of [1, 0.5, 0.25, 0.125]) {
        if (best.explained >= energyIn * (1 - 1e-10)) break;
        const { offset, sweep } = best;
        if (step < 1) {
            trial(offset - step, sweep);
            trial(offset + step, sweep);
        }
        if (best.explained > energyIn * 0.6 && tones.length === 2) {
            trial(best.offset, sweep - step);
            trial(best.offset, sweep + step);
        }
    }
    for (const { wave, x, y } of best.basis) {
        for (let k = 0; k < wave.length; k++) {
            east[k] -= x * wave[k];
            north[k] -= y * wave[k];
        }
    }

    // A sharp change at the beginning or end of a thigh movement must not
    // become a ringing rotor estimate. Refit once without isolated jumps.
    if (!excluded && samples.length >= 10) {
        const jumps = dx.map((_, i) => Math.hypot(east[i + 1] - east[i], north[i + 1] - north[i]));
        const median = [...jumps].sort((a, b) => a - b)[Math.floor(jumps.length / 2)];
        const reject = jumps.map(jump => jump > Math.max(0.08, 4 * median));
        if (reject.includes(true)) return fit(samples, duration, reject);
    }
    return { east, north };
}

function filterBlocks(blocks, duration) {
    const { east, north } = fit(blocks.flatMap(b => b.points), duration);
    let i = 0;
    const output = [];
    for (const block of blocks) {
        if (!block.sent) {
            let x = 0, y = 0, energy = 0;
            for (const { dt } of block.points) {
                x += east[i] * dt;
                y += north[i] * dt;
                energy += (east[i] ** 2 + north[i] ** 2) * dt;
                i++;
            }
            const { timestamp, ms } = block;
            x /= ms;
            y /= ms;
            output.push({ timestamp, ms, east: x, north: y,
                noise: Math.sqrt(Math.max(0, energy / ms - x ** 2 - y ** 2)) });
            block.sent = true;
        } else i += block.points.length;
    }
    return output;
}

export class RotorVibration {
    constructor() {
        this.history = [];
        this.duration = 0;
    }

    add(block) {
        this.history.push(block);
        this.duration += block.ms;
        // Warm up once. Then refit over about two revolutions and emit only
        // the latest block, without shifting the timestamps used by GPS.
        if (this.duration < REV_MS) return [];
        while (this.duration - this.history[0].ms >= 2 * REV_MS) {
            this.duration -= this.history.shift().ms;
        }
        return filterBlocks(this.history, this.duration);
    }
}
