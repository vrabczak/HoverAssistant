import { PILOT_FORWARD_OFFSET_M } from './AircraftGeometry.js';

// Local WGS84 tangent plane for the few metres around a hover reference.
const RAD = Math.PI / 180;
const A = 6378137;
const E2 = 6.6943799901413165e-3;

function metresPerDegree(latitude) {
    const lat = latitude * RAD;
    const w = Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
    return {
        east: RAD * A * Math.max(1e-10, Math.cos(lat)) / w,
        north: RAD * A * (1 - E2) / w ** 3
    };
}

function wrapLongitude(degrees) {
    return ((degrees + 540) % 360) - 180;
}

export function toLocalMeters(origin, position) {
    const scale = metresPerDegree(origin.latitude);
    return {
        east: wrapLongitude(position.longitude - origin.longitude) * scale.east,
        north: (position.latitude - origin.latitude) * scale.north
    };
}

export function fromLocalMeters(origin, east, north) {
    const scale = metresPerDegree(origin.latitude);
    return {
        longitude: wrapLongitude(origin.longitude + east / scale.east),
        latitude: origin.latitude + north / scale.north
    };
}

// forward is the aircraft nose unit vector in geographic east/north/up at the fix time.
export function gpsFixAtCG(fix, forward) {
    const position = fromLocalMeters(fix,
        -PILOT_FORWARD_OFFSET_M * forward.east, -PILOT_FORWARD_OFFSET_M * forward.north);
    return { ...fix, ...position,
        altitude: Number.isFinite(fix.altitude) ? fix.altitude - PILOT_FORWARD_OFFSET_M * forward.up : null,
        // Browser course and speed belong to the phone.
        heading: null, speed: null };
}

// GPS sets the initial position and gently pulls the predicted position back.
// The correction never enters the inertial velocity or triggers a motion arrow.
export class LocalPosition {
    constructor() {
        this.origin = null;
        this.fix = null;
        this.east = 0;
        this.north = 0;
        this.motionTime = null;
    }

    correct(fix, motionCalibrated) {
        if (![fix.latitude, fix.longitude, fix.accuracy, fix.timestamp].every(Number.isFinite) ||
            Math.abs(fix.latitude) > 90 || Math.abs(fix.longitude) > 180 || fix.accuracy < 0 ||
            (this.fix && fix.timestamp <= this.fix.timestamp)) return null;

        if (!this.origin) this.origin = fix;
        const measured = toLocalMeters(this.origin, fix);
        const seconds = this.fix ? (fix.timestamp - this.fix.timestamp) / 1000 : 0;
        if (!this.fix || (seconds > 15 && !motionCalibrated)) {
            this.east = measured.east;
            this.north = measured.north;
        } else {
            const de = measured.east - this.east;
            const dn = measured.north - this.north;
            const lag = motionCalibrated ? 8 : 2;
            const gain = 1 - Math.exp(-Math.min(seconds, 3) / (lag * Math.max(1, fix.accuracy / 5)));
            // Bound the effect of one outlying fix, especially after a gap.
            const limit = (motionCalibrated ? 0.6 : 10) * Math.min(seconds, 2);
            const weight = Math.min(gain, limit / Math.max(0.001, Math.hypot(de, dn)));
            this.east += weight * de;
            this.north += weight * dn;
        }
        this.fix = fix;
        return measured;
    }

    predict(trend, now) {
        const dt = this.motionTime === null ? 0 : (now - this.motionTime) / 1000;
        this.motionTime = now;
        if (!this.fix || !trend.active || trend.quality !== 'good' || dt <= 0 || dt > 0.18) return;
        this.east += trend.east * dt;
        this.north += trend.north * dt;
    }

    getPosition() {
        if (!this.fix) return null;
        return { ...this.fix, ...fromLocalMeters(this.origin, this.east, this.north) };
    }
}
