// Magnetic north is 5.5° east of true north throughout the app.
const DECLINATION_EAST_DEG = 5.5;

export function normalizeHeading(degrees) {
    return ((degrees % 360) + 360) % 360;
}

export function signedAngle(degrees) {
    return normalizeHeading(degrees + 180) - 180;
}

// Keep magnetic north in the sensor's local frame. Only the estimated drift
// is fed back to the attitude. The pilot's offset is applied separately.
export class CompassReference {
    constructor() {
        this.origin = null;
        this.time = null;
    }

    observe(magnetic, local, time) {
        if (![magnetic, local, time].every(Number.isFinite) ||
            (this.time !== null && time <= this.time)) return 0;
        if (this.origin === null) {
            this.origin = normalizeHeading(magnetic - local);
            this.time = time;
            return 0;
        }
        // A 6 s complementary filter, independent of the sensor sample rate.
        // Reject abrupt discrepancies and limit the effect of a delayed fix.
        const error = signedAngle(magnetic - this.origin - local);
        const dt = Math.min(1, (time - this.time) / 1000);
        this.time = time;
        if (Math.abs(error) > 30) return 0;
        const correction = error * (1 - Math.exp(-dt / 6));
        return Math.max(-dt, Math.min(dt, correction));
    }
}

export function magneticToTrue(degrees) {
    return Number.isFinite(degrees) ? normalizeHeading(degrees + DECLINATION_EAST_DEG) : null;
}

export function trueToMagnetic(degrees) {
    return Number.isFinite(degrees) ? normalizeHeading(degrees - DECLINATION_EAST_DEG) : null;
}

// Initial bearing from the first GPS position to the second, in degrees magnetic.
export function magneticBearing(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const start = lat1 * rad, end = lat2 * rad, delta = (lon2 - lon1) * rad;
    const y = Math.sin(delta) * Math.cos(end);
    const x = Math.cos(start) * Math.sin(end) - Math.sin(start) * Math.cos(end) * Math.cos(delta);
    return trueToMagnetic(Math.atan2(y, x) / rad);
}
