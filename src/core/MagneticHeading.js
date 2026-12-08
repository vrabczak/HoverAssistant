// Magnetic north is 5.5° east of true north throughout the app.
const DECLINATION_EAST_DEG = 5.5;

export function normalizeHeading(degrees) {
    return ((degrees % 360) + 360) % 360;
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
