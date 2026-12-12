import { MotionEstimator } from './MotionEstimator.js';
import { MotionSensorManager } from './MotionSensorManager.js';
import { GPSVelocityTracker, HorizontalVelocity } from './HorizontalVelocity.js';
import { VerticalTrend } from './VerticalTrend.js';
import { gpsFixAtCG, LocalPosition } from './LocalPosition.js';
import { magneticBearing, magneticToTrue, normalizeHeading, signedAngle } from './MagneticHeading.js';

const INS_SPEED_SCALE = 2;

function rotateHorizontal({ east, north }, degrees) {
    const angle = degrees * Math.PI / 180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return { east: east * cos + north * sin, north: north * cos - east * sin };
}

/**
 * Main HoverAssistant class - Core application controller
 * Manages GPS tracking, UI updates, and hover visualization
 */
export class HoverAssistant {
    constructor() {
        this.gpsManager = null;
        this.displayManager = null;
        this.uiManager = null;
        this.settingsManager = null;
        this.themeManager = null;

        this.markedPosition = null;
        this.currentPosition = null;
        this.isTracking = false;
        this.trackingRequested = false;
        this.position = new LocalPosition();
        this.cgPosition = null;
        this.cgAlignment = null;
        this.alignments = [];
        this.mode = 'gps';
        this.gpsVelocity = new GPSVelocityTracker();
        this.velocity = new HorizontalVelocity();
        this.horizontal = new MotionEstimator({ onAccelerationBlock: block => {
            const alignment = this.alignments.at(-1);
            if (!this.hybrid || !this.hasGeographicHeading() || !Number.isFinite(alignment?.offset) ||
                block.timestamp - block.ms < alignment.time) return;
            this.velocity.addAcceleration({ ...block, ...rotateHorizontal(block, alignment.offset) });
        } });
        this.vertical = new VerticalTrend(globalThis, time => this.motion.forwardAt(time), this.mode);
        this.motion = new MotionSensorManager({
            onHeading: (heading, reset, time, origin) => this.onSensorHeading(heading, reset, time, origin),
            onSample: sample => this.onMotionSample(sample),
            onUnavailable: () => this.onMotionUnavailable()
        });
        this.measuredHeading = null;
        this.compassOrigin = null; // Magnetic bearing of zero in this sensor session.
        this.manualOffset = 0; // Pilot correction, independent of the sensor session.
        this.headingOffset = null; // From the local sensor frame to magnetic north.
        this.pendingHeading = null;
        this.motionRun = 0;
        this.motionLive = false;
        this.motionAuthorized = false;
        this.resumeMotion = false;
        this.inFlight = false;
        this.motionUnavailable = false;

        this.eventListeners = new Map();

        this.ready = this.init();
    }

    /**
     * Initialize the application
     */
    async init() {
        try {
            // Import managers dynamically to support future modularity
            const { GPSManager } = await import('./GPSManager.js');
            const { DisplayManager } = await import('./DisplayManager.js');
            const { UIManager } = await import('./UIManager.js');
            const { SettingsManager } = await import('./SettingsManager.js');
            const { ThemeManager } = await import('./ThemeManager.js');

            // Initialize managers
            this.settingsManager = new SettingsManager();
            const offset = this.settingsManager.getSetting('ui', 'headingOffset');
            this.manualOffset = Number.isFinite(offset) ? signedAngle(offset) : 0;
            this.themeManager = new ThemeManager();
            this.gpsManager = new GPSManager(this.settingsManager.getGPSSettings());
            this.displayManager = new DisplayManager();
            this.displayManager.onManualHeadingChange = heading => this.setAircraftHeading(heading);
            this.uiManager = new UIManager();

            // Setup event listeners
            this.setupEventListeners();

            // Initialize UI and Display
            await this.uiManager.init();
            await this.displayManager.init();
            this.uiManager.updateMenu(this.mode, this.trackingRequested);
            this.updateHeadingDisplay();
            this.uiManager.showMenu();
            this.refreshTimer = setInterval(() => this.refresh(), 100);

            console.log('HoverAssistant initialized successfully');
        } catch (error) {
            console.error('Failed to initialize HoverAssistant:', error);
            throw error;
        }
    }

    /**
     * Setup event listeners between components
     */
    setupEventListeners() {
        // GPS Manager events
        this.gpsManager.addEventListener('connected', (event) => {
            this.onGPSConnected(event.detail);
        });

        this.gpsManager.addEventListener('disconnected', () => {
            this.onGPSDisconnected();
        });

        this.gpsManager.addEventListener('position', (event) => {
            this.onPositionUpdate(event.detail);
        });

        this.gpsManager.addEventListener('error', (event) => {
            this.onGPSError(event.detail);
        });

        // UI Manager events
        this.uiManager.addEventListener('ui:mark', () => {
            this.onMarkPosition();
        });
        this.uiManager.addEventListener('ui:mode', event => this.setMode(event.detail.mode));
        this.uiManager.addEventListener('ui:start', () => this.startSession());
        this.uiManager.addEventListener('ui:align-heading', event => {
            this.setAircraftHeading(event.detail.heading);
        });
        this.uiManager.addEventListener('ui:reset-heading', () => this.resetHeadingOffset());
        this.uiManager.addEventListener('ui:calibrate', () => this.calibrate());

        // Settings Manager events
        this.settingsManager.addEventListener('settings:changed', (event) => {
            this.onSettingsChanged(event.detail);
        });

        // Theme Manager events
        this.themeManager.addEventListener('themeChanged', (data) => {
            this.onThemeChanged(data);
        });
    }

    /**
     * Add event listener
     */
    addEventListener(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, []);
        }
        this.eventListeners.get(event).push(callback);
    }

    /**
     * Emit event
     */
    emit(event, data) {
        if (this.eventListeners.has(event)) {
            this.eventListeners.get(event).forEach(callback => {
                try {
                    callback(data);
                } catch (error) {
                    console.error(`Error in event listener for ${event}:`, error);
                }
            });
        }
    }

    /**
     * Start GPS tracking
     */
    async startTracking() {
        if (this.ins) return;
        try {
            if (!this.gpsManager) {
                throw new Error('GPS Manager not initialized');
            }

            await this.gpsManager.start();
            this.isTracking = this.gpsManager.isActive();
        } catch (error) {
            if (this.ins) return;
            // A failed location request does not invalidate cabin pressure.
            if (!document.hidden && this.vertical.startPressure()) {
                this.vertical.resetGPS();
                this.uiManager.updateGPSStatus('error');
                this.uiManager.disableMarkButton();
                return;
            }
            this.trackingRequested = false;
            this.uiManager.updateMenu(this.mode, false);
            const enteredHeading = this.pendingHeading;
            this.stopMotion('GPS unavailable');
            if (enteredHeading !== null) this.setAircraftHeading(enteredHeading);
            this.uiManager.updateGPSStatus('error');
            console.error('Failed to start GPS tracking:', error);
            this.handleError('Failed to start GPS tracking', error);
        }
    }

    /**
     * Stop GPS tracking
     */
    stopTracking() {
        this.gpsManager?.stop();
        this.isTracking = false;
        this.position = new LocalPosition();
        this.cgPosition = null;
        this.cgAlignment = null;
        this.gpsReference = null;
        this.currentPosition = null;
        if (this.markedPosition) this.displayManager.updatePosition(this.markedPosition, null);
        this.uiManager?.resetCoordinates();
    }

    /**
     * Handle GPS connection
     */
    onGPSConnected(data) {
        if (this.ins) return;
        console.log('GPS connected:', data);
        this.uiManager.updateGPSStatus('connected', data.accuracy);
    }

    /**
     * Handle GPS disconnection
     */
    onGPSDisconnected() {
        console.log('GPS disconnected');
        this.gpsVelocity.reset();
        this.velocity.reset();
        this.vertical.resetGPS();
        this.uiManager.updateGPSStatus(this.ins ? 'paused' : 'disconnected');
        this.needsFix = false;
        this.uiManager.updateButtonText('markButton', 'Mark Position');
        this.uiManager.disableMarkButton();
    }

    /**
     * Handle position updates
     */
    onPositionUpdate(position) {
        if (this.ins) return;
        const age = Date.now() - position.timestamp;
        if (age < -1000 || age > 10000) return;
        if (!this.position.correct(position, false)) return;
        const time = position.timestamp - performance.timeOrigin;
        const arm = this.motionLive && !this.motionUnavailable ? this.motion.rotationalVelocityAt(time) : null;
        this.vertical.updateGPS(position, time, arm?.up);
        const alignment = this.alignments?.findLast(entry => entry.time <= time);
        const forward = Number.isFinite(alignment?.offset) ? this.motion.forwardAt(time) : null;
        const cg = forward ? gpsFixAtCG(position, {
            ...rotateHorizontal(forward, alignment.offset), up: forward.up
        }) : null;
        // Marking in GPS mode still uses the tablet. Both velocity modes
        // can use the time-matched, unsmoothed CG fix for the track check.
        if (this.hybrid && cg) {
            if (alignment !== this.cgAlignment || !this.cgPosition) this.cgPosition = new LocalPosition();
            this.cgAlignment = alignment;
            this.cgPosition.correct(cg, Boolean(this.velocity.getState(time)?.active));
        } else if (this.cgPosition) {
            this.cgPosition = null;
            this.cgAlignment = null;
        }
        const rotation = arm && cg && alignment === this.alignments.at(-1)
            ? rotateHorizontal(arm, alignment.offset) : null;
        const gps = this.gpsVelocity.update(position, cg, rotation);
        if (this.hybrid) this.correctVelocity(gps, time);
        if (this.needsFix) this.uiManager.updateButtonText('markButton', 'Mark Position');
        this.needsFix = false;
        this.drawPosition(true);
        this.uiManager.enableMarkButton();
    }

    correctVelocity(gps, time) {
        if (!gps?.atCG || !Number.isFinite(gps.east) || this.horizontal.getState().quality !== 'good') {
            this.velocity.reset();
            return;
        }
        this.velocity.correct(time, gps.east, gps.north);
    }

    currentCG() {
        if (!this.hybrid || !this.motionLive || !this.cgPosition || !this.hasGeographicHeading() ||
            this.cgAlignment !== this.alignments.at(-1)) return null;
        return this.cgPosition.getPosition();
    }

    drawPosition(forceStatus = false) {
        const cg = this.currentCG();
        const useCG = this.markedPosition ? this.markedPosition.reference === 'cg' : Boolean(cg);
        this.currentPosition = useCG ? cg : this.position.getPosition();
        const reference = useCG ? (cg ? 'CG' : 'CG unavailable') : 'tablet';
        if (this.position.fix && !this.needsFix && (forceStatus || reference !== this.gpsReference)) {
            this.uiManager.updateGPSStatus('connected', this.position.fix.accuracy, reference);
            this.gpsReference = reference;
        }
        if (!this.markedPosition) return;
        this.displayManager.updatePosition(this.markedPosition, this.currentPosition);
        if (!this.currentPosition) {
            this.uiManager.resetCoordinates();
            return;
        }
        this.uiManager.updateCoordinates(this.calculateDistance(this.markedPosition, this.currentPosition),
            this.calculateBearing(this.currentPosition, this.markedPosition));
    }

    get ins() {
        return this.mode === 'ins';
    }

    get hybrid() {
        return this.mode === 'hybrid';
    }

    async startSession() {
        if (this.trackingRequested) return;
        this.trackingRequested = true;
        this.uiManager.updateMenu(this.mode, true);
        if (this.ins) this.stopTracking();
        // Request access during the Start gesture, without asking for location in INS.
        await Promise.all([this.startMotion(), this.ins ? null : this.startTracking()]);
    }

    async setMode(mode) {
        if (!['ins', 'hybrid', 'gps'].includes(mode) || mode === this.mode) return;
        const wasINS = this.ins;
        this.mode = mode;
        this.vertical.setMode(mode);
        this.uiManager.updateMenu(mode, this.trackingRequested);
        if (!this.trackingRequested) return;

        this.velocity.reset();
        this.recordAlignment(performance.now());
        if (this.ins) this.stopTracking();
        if (wasINS) this.uiManager.updateGPSStatus('disconnected');

        // Switching the velocity source never changes the pilot's HDG.
        let motion;
        if (!this.motionLive || (!this.motion.motionGranted && mode !== 'gps')) {
            motion = this.startMotion();
        } else if (wasINS || this.ins ||
            (mode === 'gps' && this.horizontal.getState().calibration === 'collecting')) {
            this.configureMotion(this.ins);
        }
        this.refresh();
        await Promise.all([motion, wasINS ? this.startTracking() : null]);
    }

    calibrate() {
        if (!this.trackingRequested || this.mode === 'gps') return;
        if (!this.motionLive || !this.motion.motionGranted) return this.startMotion({ calibrate: true });
        this.configureMotion(true);
        this.refresh();
    }

    async startMotion({ calibrate = false } = {}) {
        // Only carry an absolute entry when the compass has not supplied north yet.
        const initialHeading = this.compassOrigin === null ? this.indicatedHeading() : null;
        this.stopMotion('Requesting motion sensors…');
        this.pendingHeading = initialHeading;
        this.pendingHeadingTime = performance.now();
        this.updateHeadingDisplay();
        const run = this.motionRun;
        const authorized = this.motionAuthorized && this.motion.motionGranted;
        const allowed = authorized || await this.motion.requestPermission();
        if (run !== this.motionRun) return;
        if (!allowed || (this.ins && !this.motion.motionGranted)) {
            const enteredHeading = this.pendingHeading;
            this.stopMotion(this.ins ? 'INS · motion access unavailable · check permissions or HTTPS'
                : 'Motion access unavailable · check browser permissions or HTTPS');
            if (!document.hidden) {
                this.vertical.startInFlight();
                this.vertical.startPressure();
            }
            if (enteredHeading !== null) this.setAircraftHeading(enteredHeading);
            return;
        }
        this.motionAuthorized = true;
        if (document.hidden) {
            this.resumeMotion = true;
            return;
        }
        this.motionLive = true;
        this.configureMotion(this.ins || (calibrate && this.hybrid));
        this.refresh();
    }

    configureMotion(calibrate) {
        this.inFlight = !calibrate;
        this.groundCalibrationFailed = false;
        this.biasApplied = false;
        this.velocity.reset();
        const now = performance.now();
        if (this.inFlight) {
            this.horizontal.startInFlight(now);
            this.vertical.startInFlight(now);
        } else {
            this.startMotionCalibration(now);
        }
        if (this.motion.active) this.motion.setMotionProfile(this.inFlight, this.ins);
        else if (this.ins) this.motion.startINS();
        else if (this.inFlight) this.motion.startInFlight();
        else this.motion.start();
        this.vertical.startPressure();
    }

    startMotionCalibration(now) {
        const options = { ins: this.ins };
        this.motion.setCalibrationBias(null);
        this.biasApplied = false;
        return [this.horizontal.startCalibration(now, options), this.vertical.startCalibration(now, options)];
    }

    stopMotion(message) {
        this.motionRun++;
        this.motionLive = false;
        this.velocity.reset();
        this.resumeMotion = false;
        this.compassOrigin = this.headingOffset = this.measuredHeading = this.pendingHeading = null;
        this.recordAlignment(performance.now());
        if (this.cgPosition) this.drawPosition();
        this.motion.stop();
        this.vertical.stopPressure();
        this.horizontal.reset();
        this.vertical.resetMotion();
        if (this.cgPosition) this.cgPosition.motionTime = null;
        this.motionUnavailable = false;
        this.rateStart = null;
        this.sampleRate = null;
        this.displayManager?.setInFlightFrame(false);
        this.displayManager?.setMotionTrend(null);
        if (this.uiManager?.isInitialized) {
            this.uiManager.updateHeading(null, this.manualOffset, false);
            this.uiManager.showTrends(null, null, message, false, this.ins);
        }
    }

    onMotionSample(sample) {
        if (!this.motionLive) return;
        this.motionUnavailable = false;
        if (this.rateStart == null) {
            this.rateStart = sample.timestamp;
            this.rateCount = 0;
        } else {
            this.rateCount++;
            const span = sample.timestamp - this.rateStart;
            if (span >= 1000) {
                this.sampleRate = Math.round(this.rateCount * 1000 / span);
                this.rateStart = sample.timestamp;
                this.rateCount = 0;
            }
        }
        const trend = this.horizontal.updateMotion(sample);
        const vertical = this.vertical.updateMotion(sample);
        if (!this.biasApplied && trend.calibration === 'calibrated' && vertical.calibration === 'calibrated') {
            const { east, north } = this.horizontal.profile;
            this.motion.setCalibrationBias({ east, north, up: this.vertical.inertial.profile.east });
            this.biasApplied = true;
        }
        if (this.hybrid && trend.quality !== 'good') this.velocity.reset();
        if (this.cgPosition && this.hasGeographicHeading() && this.cgAlignment === this.alignments.at(-1)) {
            const velocity = this.velocity.getState(sample.timestamp);
            if (velocity) this.cgPosition.predict(velocity, sample.timestamp);
            else this.cgPosition.motionTime = null;
        }
    }

    onMotionUnavailable() {
        if (!this.motionLive) return;
        this.motionUnavailable = true;
        this.velocity.reset();
        if (this.cgPosition) this.cgPosition.motionTime = null;
        this.rateStart = this.sampleRate = null;
        if (this.ins) {
            this.startMotionCalibration(performance.now());
        } else {
            // Let the ground calibration timeout handle incomplete data on startup.
            if (this.inFlight || this.horizontal.getState().calibration === 'calibrated') this.horizontal.reset();
            if (this.inFlight || this.vertical.getState().calibration === 'calibrated') this.vertical.resetMotion();
        }
        this.refresh();
    }

    showAircraftTrends(horizontal, vertical, status) {
        const gps = !this.needsFix && this.gpsManager.isActive() ? this.gpsVelocity.getState() : null;
        const filtered = gps && this.hybrid && this.hasGeographicHeading() && horizontal
            ? this.velocity.getState(performance.now()) : null;
        const acceleration = Number.isFinite(this.measuredHeading) ? horizontal?.acceleration : null;
        // The circle is always in the local sensor frame. The arrow and the
        // number always share one GPS-backed source, even during calibration.
        const trend = { quality: 'good', geographic: true, ...(filtered ?? gps), acceleration };
        let source = filtered ? 'Hybrid' : 'GPS';
        if (!gps) source += ' · speed unavailable';
        else if (this.hybrid && this.velocity.outlier) {
            trend.active = false;
            trend.observed = false;
            source += ' · checking velocity';
        } else if (trend.speed > 0 && !trend.active) {
            source += ' · track uncertain';
        } else if (gps.active) {
            source += gps.atCG ? ' · CG speed' : ' · tablet speed';
            if (gps.positionTrack) source += ' · track from positions';
        }
        if (this.indicatedHeading() === null) source += ' · Set HDG';
        if (vertical?.source === 'conflict') source += ' · VS uncertain';
        else if (vertical?.observed && !vertical.relative) source += ' · VS ' + vertical.source;
        this.displayManager.setMotionTrend(trend);
        this.uiManager.showTrends(trend, vertical, status ? source + ' · ' + status : source,
            this.motionLive && this.inFlight);
    }

    refresh() {
        if (document.hidden) return;
        if (!this.ins && this.gpsManager.isActive() && this.position.fix && !this.needsFix &&
            Date.now() - this.position.fix.timestamp > 10000) this.showStaleFix();
        if (!this.motionLive) {
            if (!this.ins && this.trackingRequested) {
                this.showAircraftTrends(null, this.vertical.getState(), 'Motion sensors unavailable');
            } else if (this.ins && this.trackingRequested) {
                const vertical = this.vertical.getState();
                const status = vertical.observed ? 'INS · motion unavailable · baro' : 'INS · motion access unavailable';
                this.uiManager.showTrends(null, vertical, status, false, true);
            }
            return;
        }
        this.updateHeadingDisplay();
        const now = performance.now();
        let h = this.horizontal.getState(now), v = this.vertical.getState(now);
        if (h.calibration === 'failed' || v.calibration === 'failed') {
            if (this.ins) {
                // Both bias estimates must come from the same stationary interval.
                [h, v] = this.startMotionCalibration(now);
            } else {
                // Heading only needs attitude. Keep tracking turns if vibration
                // or missing accelerometer data prevents calibration from rest.
                this.groundCalibrationFailed = true;
                this.inFlight = true;
                this.motion.setMotionProfile(true, false);
                h = this.horizontal.startInFlight(now);
                v = this.vertical.startInFlight(now);
                this.updateHeadingDisplay();
            }
        }
        if (!this.inFlight && (h.calibration !== 'calibrated' || v.calibration !== 'calibrated')) {
            const percent = Math.floor(100 * Math.min(h.calibrationProgress, v.calibrationProgress) / 10) * 10;
            const label = this.ins ? 'INS · calibrating' : 'Calibrating';
            const status = this.ins && this.motionUnavailable
                ? 'INS · waiting for sensors' : `${label} · keep still · ${percent}%`;
            if (this.ins) {
                const pressure = v.source !== 'IMU' && v.observed;
                this.uiManager.showTrends(null, pressure ? v : null, pressure ? status + ' · baro' : status, false, true);
                this.displayManager.setMotionTrend(null);
            } else {
                this.showAircraftTrends(null, v.source === 'IMU' ? null : v, status);
            }
            return;
        }
        const available = !this.motionUnavailable;
        const horizontal = available && h.quality === 'good' ? h : null;
        const vertical = v.quality === 'good' || v.source === 'conflict' ? v : null;
        const readyLabel = this.ins ? 'INS ready' : this.inFlight ? 'In flight' : 'Motion ready';
        let status = this.ins ? `${readyLabel} · ${v.source}` : readyLabel;
        if (!available || h.quality === 'stale' || (!this.ins && v.quality === 'stale')) {
            status = this.ins ? 'INS · waiting for sensors' : 'Motion data interrupted · waiting for sensors';
        } else if (this.inFlight && h.quality === 'waiting') {
            status = 'In flight · waiting for sensors';
        } else if (!horizontal || (!this.ins && v.quality === 'uncertain')) {
            status = this.ins ? 'INS · checking sensor data' : 'Trend uncertain · checking sensor data';
        }
        if (this.groundCalibrationFailed) status = 'Ground calibration failed · ' + status;
        if (this.sampleRate !== null) status += ` · ${this.sampleRate} Hz`;
        if (this.ins) {
            this.displayManager.setMotionTrend(Number.isFinite(this.measuredHeading) ? horizontal : null,
                INS_SPEED_SCALE);
            this.uiManager.showTrends(horizontal, vertical, status, false, true);
        } else {
            this.showAircraftTrends(horizontal, vertical, status);
            this.drawPosition();
        }
    }

    pause() {
        if (!this.trackingRequested) return;
        if (this.motionLive) {
            this.stopMotion('Motion paused');
            this.resumeMotion = true;
        } else {
            this.vertical.stopPressure();
            this.displayManager.setMotionTrend(null);
            this.uiManager.showTrends(null, null, this.ins ? 'INS paused' : 'GPS paused', false, this.ins);
        }
        this.stopTracking();
    }

    resume() {
        if (this.resumeMotion) this.startMotion();
        else if (this.trackingRequested) this.vertical.startPressure();
        if (this.trackingRequested && !this.ins) this.startTracking();
    }

    setAircraftHeading(heading) {
        if (!Number.isFinite(heading)) return;
        const selected = normalizeHeading(heading);
        this.headingOffset = Number.isFinite(this.measuredHeading) ? selected - this.measuredHeading : null;
        this.pendingHeading = this.headingOffset === null ? selected : null;
        if (this.headingOffset !== null && Number.isFinite(this.compassOrigin)) {
            this.saveHeadingOffset(this.headingOffset - this.compassOrigin);
        }
        this.pendingHeadingTime = performance.now();
        this.recordAlignment(this.pendingHeadingTime);
        this.updateHeadingDisplay();
        if (this.position.fix) this.drawPosition();
    }

    saveHeadingOffset(offset) {
        this.manualOffset = signedAngle(offset);
        this.settingsManager.updateSetting('ui', 'headingOffset', this.manualOffset);
    }

    resetHeadingOffset() {
        this.saveHeadingOffset(0);
        this.pendingHeading = null;
        this.headingOffset = this.compassOrigin;
        this.recordAlignment(performance.now());
        this.updateHeadingDisplay();
        if (this.position.fix) this.drawPosition();
    }

    onSensorHeading(heading, reset = false, time = performance.now(), origin = null) {
        if (!this.motionLive) return;
        if (reset) {
            this.compassOrigin = this.headingOffset = this.pendingHeading = null;
            if (this.cgPosition) this.cgPosition.motionTime = null;
            // A new sensor reference also invalidates velocity in the former axes.
            if (this.ins) {
                this.startMotionCalibration(time);
            } else {
                this.inFlight = true;
                this.horizontal.startInFlight(time);
                this.vertical.startInFlight(time);
            }
        }
        this.measuredHeading = heading;
        if (Number.isFinite(heading) && this.pendingHeading !== null) {
            this.headingOffset = this.pendingHeading - heading;
            this.pendingHeading = null;
            time = Math.max(time, this.pendingHeadingTime ?? time);
            if (Number.isFinite(this.compassOrigin)) this.saveHeadingOffset(this.headingOffset - this.compassOrigin);
        }
        if (Number.isFinite(origin) && !Number.isFinite(this.compassOrigin)) {
            this.compassOrigin = origin;
            if (Number.isFinite(this.headingOffset)) {
                // A manual entry made before the first compass sample wins.
                this.saveHeadingOffset(this.headingOffset - origin);
            } else {
                this.headingOffset = origin + this.manualOffset;
            }
        }
        if (this.recordAlignment(time) && this.cgPosition) this.drawPosition();
    }

    recordAlignment(time) {
        const history = this.alignments ??= [];
        const offset = this.hasGeographicHeading() ? magneticToTrue(this.headingOffset) : null;
        const last = history.at(-1);
        if ((last?.offset ?? null) === offset || (last && time < last.time)) return false;
        history.push({ time, offset });
        // A new HDG offset moves the modeled CG relative to the antenna.
        // Never interpret that discontinuity as geographic travel.
        this.gpsVelocity.clearHistory();
        this.velocity.reset();
        // Keep the entry covering the oldest fix accepted by onPositionUpdate.
        while (history.length > 1 && history[1].time < time - 11000) history.shift();
        if (this.cgPosition) this.cgPosition.motionTime = null;
        return true;
    }

    indicatedHeading() {
        if (this.pendingHeading !== null) return this.pendingHeading;
        if (!Number.isFinite(this.headingOffset) || !Number.isFinite(this.measuredHeading)) return null;
        return normalizeHeading(this.measuredHeading + this.headingOffset);
    }

    hasGeographicHeading() {
        return !this.ins &&
            Number.isFinite(this.headingOffset) && Number.isFinite(this.measuredHeading);
    }

    updateHeadingDisplay() {
        const heading = this.indicatedHeading();
        this.displayManager.setInFlightFrame(false, this.measuredHeading, heading,
            this.motionLive && (this.mode !== 'gps' || Number.isFinite(this.headingOffset)));
        if (this.uiManager?.isInitialized) {
            this.uiManager.updateHeading(heading, this.manualOffset, Number.isFinite(this.compassOrigin));
        }
    }

    /**
     * Handle GPS errors
     */
    onGPSError(error) {
        if (this.ins) return;
        console.error('GPS error:', error);
        this.showStaleFix('error');
    }

    showStaleFix(status = 'stale') {
        this.needsFix = true;
        this.gpsVelocity.reset();
        this.velocity.reset();
        this.vertical.resetGPS(true);
        this.uiManager.updateGPSStatus(status);
        this.uiManager.updateButtonText('markButton', 'Refresh GPS');
        this.uiManager.enableMarkButton();
    }

    /**
     * Handle mark position
     */
    async onMarkPosition() {
        if (this.ins) return;
        const cg = this.currentCG();
        this.currentPosition = cg ?? this.position.getPosition();
        if (!this.needsFix && this.currentPosition && Date.now() - this.currentPosition.timestamp <= 10000) {
            this.markedPosition = { ...this.currentPosition, reference: cg ? 'cg' : 'phone', timestamp: Date.now() };
            this.displayManager.setMarkedPosition(this.markedPosition);
            this.drawPosition();
        } else if (this.gpsManager.isActive()) {
            // A delayed fix cannot reconstruct the point where Mark was pressed.
            // Refresh first, then let the user mark their current position.
            const tracker = this.position;
            this.needsFix = true;
            this.uiManager.disableMarkButton();
            this.uiManager.updateButtonText('markButton', 'Getting fix…');
            try {
                const fix = await this.gpsManager.getCurrentPosition();
                if (tracker === this.position) this.onPositionUpdate(fix);
            } catch (error) {
                if (tracker === this.position) this.onGPSError(error);
            }
            if (tracker === this.position && this.needsFix) this.showStaleFix();
        }
    }

    /**
     * Handle settings changes
     */
    onSettingsChanged(settings) {
        console.log('Settings changed:', settings);

        if (settings.gps && this.gpsManager) {
            this.gpsManager.updateSettings(settings.gps);
        }

        if (settings.display && this.displayManager) {
            this.displayManager.updateSettings(settings.display);
        }
    }

    /**
     * Handle theme changes
     */
    onThemeChanged(data) {
        console.log('Theme changed from', data.previousTheme, 'to', data.newTheme);

        // Update display manager colors
        if (this.displayManager) {
            this.displayManager.onThemeChange();
        }
    }

    /**
     * Calculate distance between two positions (in meters)
     */
    calculateDistance(pos1, pos2) {
        const R = 6371000; // Earth's radius in meters
        const lat1Rad = pos1.latitude * Math.PI / 180;
        const lat2Rad = pos2.latitude * Math.PI / 180;
        const deltaLatRad = (pos2.latitude - pos1.latitude) * Math.PI / 180;
        const deltaLonRad = (pos2.longitude - pos1.longitude) * Math.PI / 180;

        const a = Math.sin(deltaLatRad / 2) * Math.sin(deltaLatRad / 2) +
            Math.cos(lat1Rad) * Math.cos(lat2Rad) *
            Math.sin(deltaLonRad / 2) * Math.sin(deltaLonRad / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

        return R * c;
    }

    /**
     * Calculate the magnetic bearing from pos1 to pos2 (in degrees).
     */
    calculateBearing(pos1, pos2) {
        return magneticBearing(pos1.latitude, pos1.longitude, pos2.latitude, pos2.longitude);
    }

    /**
     * Handle errors
     */
    handleError(title, error) {
        const message = error instanceof Error ? error.message : String(error);
        this.uiManager.showError(title, message);
    }

    /**
     * Cleanup application resources
     */
    destroy() {
        clearInterval(this.refreshTimer);
        this.stopMotion('Motion sensors off');
        this.stopTracking();

        if (this.gpsManager) {
            this.gpsManager.destroy();
        }

        if (this.displayManager) {
            this.displayManager.destroy();
        }

        if (this.uiManager) {
            this.uiManager.destroy();
        }

        if (this.settingsManager) {
            this.settingsManager.destroy();
        }

        if (this.themeManager) {
            this.themeManager.destroy();
        }

        this.eventListeners.clear();
        console.log('HoverAssistant destroyed');
    }
}
