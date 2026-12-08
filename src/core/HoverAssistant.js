import { MotionEstimator } from './MotionEstimator.js';
import { MotionSensorManager } from './MotionSensorManager.js';
import { VerticalTrend } from './VerticalTrend.js';
import { gpsFixAtCG, LocalPosition } from './LocalPosition.js';
import { magneticBearing, magneticToTrue, normalizeHeading } from './MagneticHeading.js';

const WALK_SPEED_SCALE = 2;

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
        this.horizontal = new MotionEstimator();
        this.vertical = new VerticalTrend(globalThis, time => this.motion.forwardAt(time));
        this.motion = new MotionSensorManager({
            onHeading: (heading, reset, time) => this.onSensorHeading(heading, reset, time),
            onSample: sample => this.onMotionSample(sample),
            onUnavailable: () => this.onMotionUnavailable()
        });
        this.measuredHeading = null;
        this.headingOffset = null; // From the local sensor frame to magnetic north.
        this.pendingHeading = null;
        this.motionRun = 0;
        this.motionLive = false;
        this.motionAuthorized = false;
        this.resumeMotion = false;
        this.inFlight = false;
        this.walkTest = false;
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
        this.uiManager.addEventListener('ui:motion-setup', () => {
            this.uiManager.showMotionSetup(this.indicatedHeading() ?? this.displayManager.getSelectedHeading(),
                this.motionLive);
        });
        this.uiManager.addEventListener('ui:align-heading', event => {
            this.setAircraftHeading(event.detail.heading);
        });
        this.uiManager.addEventListener('ui:calibrate', event => this.startMotion(event.detail.heading));
        this.uiManager.addEventListener('ui:motion-flight', () => this.startMotion());
        this.uiManager.addEventListener('ui:walk-test', () => this.startMotion(null, true));
        this.uiManager.addEventListener('ui:motion-off', () => this.stopMotion('Motion sensors off'));

        this.uiManager.addEventListener('ui:permission-granted', () => {
            this.onPermissionGranted();
        });

        this.uiManager.addEventListener('ui:permission-denied', () => {
            this.onPermissionDenied();
        });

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
        try {
            if (!this.gpsManager) {
                throw new Error('GPS Manager not initialized');
            }

            await this.gpsManager.start();
            this.isTracking = this.gpsManager.isActive();
        } catch (error) {
            this.trackingRequested = false;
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
        console.log('GPS connected:', data);
        this.uiManager.updateGPSStatus('connected', data.accuracy);
    }

    /**
     * Handle GPS disconnection
     */
    onGPSDisconnected() {
        console.log('GPS disconnected');
        this.uiManager.updateGPSStatus('disconnected');
        this.needsFix = false;
        this.uiManager.updateButtonText('markButton', 'Mark Position');
        this.uiManager.disableMarkButton();
    }

    /**
     * Handle position updates
     */
    onPositionUpdate(position) {
        const age = Date.now() - position.timestamp;
        if (age < -1000 || age > 10000) return;
        if (!this.position.correct(position, false)) return;
        const time = position.timestamp - performance.timeOrigin;
        const alignment = this.alignments?.findLast(entry => entry.time <= time);
        const forward = Number.isFinite(alignment?.offset) ? this.motion.forwardAt(time) : null;
        if (forward) {
            const calibrated = this.motionLive && !this.motionUnavailable && alignment === this.alignments.at(-1) &&
                this.horizontal.getState().calibration === 'calibrated';
            if (alignment !== this.cgAlignment || !this.cgPosition) this.cgPosition = new LocalPosition();
            this.cgAlignment = alignment;
            const geographic = { ...rotateHorizontal(forward, alignment.offset), up: forward.up };
            const measured = this.cgPosition.correct(gpsFixAtCG(position, geographic), calibrated);
            if (calibrated && measured) {
                this.horizontal.updatePosition({ ...rotateHorizontal(measured, -alignment.offset),
                    accuracy: position.accuracy, timestamp: time });
            }
        } else if (this.cgPosition) {
            this.cgPosition = null;
            this.cgAlignment = null;
            this.horizontal.updatePosition({});
        }
        if (this.needsFix) this.uiManager.updateButtonText('markButton', 'Mark Position');
        this.needsFix = false;
        this.drawPosition(true);
        this.uiManager.enableMarkButton();
    }

    currentCG() {
        if (!this.motionLive || !this.cgPosition || !this.hasGeographicHeading() ||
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

    async startMotion(heading = null, walkTest = false) {
        const initialHeading = walkTest ? null : heading ?? this.indicatedHeading();
        this.stopMotion('Requesting motion sensors…');
        this.walkTest = walkTest;
        this.pendingHeading = initialHeading;
        this.pendingHeadingTime = performance.now();
        this.updateHeadingDisplay();
        const run = this.motionRun;
        // Call before the first await so iOS receives the original user gesture.
        const allowed = this.motionAuthorized || await this.motion.requestPermission();
        if (run !== this.motionRun) return;
        if (!allowed) {
            const enteredHeading = this.pendingHeading;
            this.stopMotion('Motion access unavailable · check browser permissions or HTTPS');
            if (enteredHeading !== null) this.setAircraftHeading(enteredHeading);
            return;
        }
        this.motionAuthorized = true;
        if (document.hidden) {
            this.resumeMotion = true;
            return;
        }
        this.motionLive = true;
        this.motionUnavailable = false;
        this.inFlight = heading === null && !walkTest;
        this.groundCalibrationFailed = false;
        const now = performance.now();
        if (this.inFlight) {
            this.biasApplied = false;
            this.horizontal.startInFlight(now);
            this.vertical.startInFlight(now);
            this.motion.startInFlight();
        } else {
            this.startMotionCalibration(now);
            // Keep the estimators in one fixed frame when the pilot adjusts HDG.
            if (walkTest) this.motion.startWalkTest();
            else this.motion.start();
        }
        if (!walkTest) this.vertical.startPressure();
        this.refresh();
    }

    startMotionCalibration(now) {
        const options = { walkTest: this.walkTest };
        this.horizontal.startCalibration(now, options);
        this.vertical.startCalibration(now, options);
        this.biasApplied = false;
    }

    stopMotion(message) {
        this.motionRun++;
        this.motionLive = false;
        this.resumeMotion = false;
        this.headingOffset = this.measuredHeading = this.pendingHeading = null;
        this.recordAlignment(performance.now());
        if (this.cgPosition) this.drawPosition();
        this.motion.stop();
        this.vertical.stopPressure();
        this.horizontal.reset();
        this.vertical.reset();
        if (this.cgPosition) this.cgPosition.motionTime = null;
        this.motionUnavailable = false;
        this.rateStart = null;
        this.sampleRate = null;
        this.displayManager?.setInFlightFrame(false);
        this.displayManager?.setMotionTrend(null);
        if (this.uiManager?.isInitialized) this.uiManager.showTrends(null, null, message);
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
        if (trend.calibration === 'calibrated' && this.cgPosition && this.hasGeographicHeading() &&
            this.cgAlignment === this.alignments.at(-1)) {
            this.cgPosition.predict({ ...trend, ...rotateHorizontal(trend, this.cgAlignment.offset) }, sample.timestamp);
        }
    }

    onMotionUnavailable() {
        if (!this.motionLive) return;
        this.motionUnavailable = true;
        if (this.cgPosition) this.cgPosition.motionTime = null;
        this.rateStart = this.sampleRate = null;
        if (this.walkTest && this.biasApplied) {
            this.motion.setCalibrationBias(null);
            this.startMotionCalibration(performance.now());
        }
        // Let the calibration timeout handle incomplete data on startup.
        if (this.inFlight || this.horizontal.getState().calibration === 'calibrated') this.horizontal.reset();
        if (this.inFlight || this.vertical.getState().calibration === 'calibrated') this.vertical.reset();
        this.refresh();
    }

    refresh() {
        if (document.hidden) return;
        if (this.gpsManager.isActive() && this.position.fix && !this.needsFix &&
            Date.now() - this.position.fix.timestamp > 10000) this.showStaleFix();
        if (!this.motionLive) return;
        this.updateHeadingDisplay();
        const now = performance.now();
        let h = this.horizontal.getState(now), v = this.vertical.getState(now);
        if (h.calibration === 'failed' || v.calibration === 'failed') {
            if (this.walkTest) {
                this.stopMotion('Walk test needs steady motion sensors · restart and hold still');
                return;
            }
            // Heading only needs attitude. Keep tracking turns if vibration
            // or missing accelerometer data prevents calibration from rest.
            this.groundCalibrationFailed = true;
            this.inFlight = true;
            h = this.horizontal.startInFlight(now);
            v = this.vertical.startInFlight(now);
            this.updateHeadingDisplay();
        }
        if (!this.inFlight && (h.calibration !== 'calibrated' || v.calibration !== 'calibrated')) {
            const percent = Math.floor(100 * Math.min(h.calibrationProgress, v.calibrationProgress) / 10) * 10;
            const label = this.walkTest ? 'Walk test · calibrating' : 'Calibrating';
            this.uiManager.showTrends(null, null, `${label} · keep still · ${percent}%`, false, this.walkTest);
            this.displayManager.setMotionTrend(null);
            return;
        }
        const available = !this.motionUnavailable;
        const horizontal = available && h.quality === 'good' ? h : null;
        const vertical = available && v.quality === 'good' ? v : null;
        this.displayManager.setMotionTrend(Number.isFinite(this.measuredHeading) ? horizontal : null,
            this.walkTest ? WALK_SPEED_SCALE : undefined);
        const readyLabel = this.walkTest ? 'Walk test ready' : this.inFlight ? 'In flight' : 'Motion ready';
        let status = `${readyLabel} · ${v.source}`;
        if (!available || h.quality === 'stale' || (!this.walkTest && v.quality === 'stale')) {
            status = 'Motion data interrupted · waiting for sensors';
        } else if (this.inFlight && h.quality === 'waiting') {
            status = 'In flight · waiting for sensors';
        } else if (!horizontal || (!this.walkTest && !vertical)) {
            status = 'Trend uncertain · checking sensor data';
        }
        if (!this.walkTest && Number.isFinite(this.measuredHeading) && this.headingOffset === null) status += ' · Set HDG';
        if (this.groundCalibrationFailed) status = 'Ground calibration failed · ' + status;
        if (this.sampleRate !== null) status += ` · ${this.sampleRate} Hz`;
        this.uiManager.showTrends(horizontal, vertical, status, this.inFlight, this.walkTest);
        this.drawPosition();
    }

    pause() {
        if (this.motionLive) {
            this.stopMotion('Motion paused');
            this.resumeMotion = true;
        }
        this.stopTracking();
    }

    resume() {
        if (this.resumeMotion) this.startMotion(null, this.walkTest);
        if (this.trackingRequested) this.startTracking();
    }

    setAircraftHeading(heading) {
        if (!Number.isFinite(heading)) return;
        const selected = normalizeHeading(heading);
        this.headingOffset = Number.isFinite(this.measuredHeading) ? selected - this.measuredHeading : null;
        this.pendingHeading = this.headingOffset === null ? selected : null;
        this.pendingHeadingTime = performance.now();
        this.recordAlignment(this.pendingHeadingTime);
        this.updateHeadingDisplay();
        if (this.position.fix) this.drawPosition();
    }

    onSensorHeading(heading, reset = false, time = performance.now()) {
        if (!this.motionLive) return;
        if (reset) {
            this.headingOffset = null;
            this.pendingHeading = null;
            if (this.cgPosition) this.cgPosition.motionTime = null;
            // A new sensor reference also invalidates velocity in the former axes.
            if (this.walkTest) {
                this.startMotionCalibration(time);
            } else {
                this.inFlight = true;
                this.horizontal.startInFlight();
                this.vertical.startInFlight();
            }
        }
        this.measuredHeading = heading;
        if (Number.isFinite(heading) && this.pendingHeading !== null) {
            this.headingOffset = this.pendingHeading - heading;
            this.pendingHeading = null;
            time = Math.max(time, this.pendingHeadingTime ?? time);
        }
        if (this.recordAlignment(time) && this.cgPosition) this.drawPosition();
    }

    recordAlignment(time) {
        const history = this.alignments ??= [];
        const offset = this.hasGeographicHeading() ? magneticToTrue(this.headingOffset) : null;
        const last = history.at(-1);
        if ((last?.offset ?? null) === offset || (last && time < last.time)) return false;
        history.push({ time, offset });
        // Keep the entry covering the oldest fix accepted by onPositionUpdate.
        while (history.length > 1 && history[1].time < time - 11000) history.shift();
        if (this.cgPosition) {
            this.cgPosition.motionTime = null;
            // A GPS displacement spanning two pilot alignments has no single offset.
            this.horizontal.updatePosition({});
        }
        return true;
    }

    indicatedHeading() {
        if (this.pendingHeading !== null) return this.pendingHeading;
        if (!Number.isFinite(this.headingOffset) || !Number.isFinite(this.measuredHeading)) return null;
        return normalizeHeading(this.measuredHeading + this.headingOffset);
    }

    hasGeographicHeading() {
        return !this.walkTest && Number.isFinite(this.headingOffset) && Number.isFinite(this.measuredHeading);
    }

    updateHeadingDisplay() {
        this.displayManager.setInFlightFrame(this.motionLive && this.inFlight, this.measuredHeading,
            this.indicatedHeading(), this.motionLive);
    }

    /**
     * Handle GPS errors
     */
    onGPSError(error) {
        console.error('GPS error:', error);
        this.showStaleFix('error');
    }

    showStaleFix(status = 'stale') {
        this.needsFix = true;
        this.uiManager.updateGPSStatus(status);
        this.uiManager.updateButtonText('markButton', 'Refresh GPS');
        this.uiManager.enableMarkButton();
    }

    /**
     * Handle mark position
     */
    async onMarkPosition() {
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
     * Handle permission granted
     */
    async onPermissionGranted() {
        this.trackingRequested = true;
        await Promise.all([this.startMotion(), this.startTracking()]);
    }

    /**
     * Handle permission denied
     */
    onPermissionDenied() {
        console.log('Location permission denied');
        this.handleError('Permission Denied', 'Location access is required for hover assistance');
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
