import { MotionEstimator } from './MotionEstimator.js';
import { MotionSensorManager } from './MotionSensorManager.js';
import { VerticalTrend } from './VerticalTrend.js';
import { LocalPosition } from './LocalPosition.js';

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
        this.horizontal = new MotionEstimator();
        this.vertical = new VerticalTrend();
        this.motion = new MotionSensorManager({
            onSample: sample => this.onMotionSample(sample),
            onUnavailable: () => this.onMotionUnavailable()
        });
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
            this.themeManager = new ThemeManager();
            this.gpsManager = new GPSManager(this.settingsManager.getGPSSettings());
            this.displayManager = new DisplayManager();
            this.displayManager.onManualHeadingChange = () => { this.followHeading = false; };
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
            const canAlign = this.motionLive && this.inFlight && !this.motionUnavailable &&
                Number.isFinite(this.measuredHeading);
            this.uiManager.showMotionSetup(this.trueNoseHeading() ?? this.displayManager.getSelectedHeading(),
                this.motionLive, this.followHeading, canAlign);
        });
        this.uiManager.addEventListener('ui:align-heading', event => {
            if (this.motionLive && this.inFlight && !this.motionUnavailable && Number.isFinite(this.measuredHeading)) {
                this.flightHeadingOffset = event.detail - this.measuredHeading;
                this.refresh();
            }
        });
        this.uiManager.addEventListener('ui:calibrate', event => this.startMotion(event.detail.heading, event.detail.follow));
        this.uiManager.addEventListener('ui:motion-flight', () => this.startMotion());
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
        const calibrated = this.motionLive && !this.motionUnavailable &&
            this.horizontal.getState().calibration === 'calibrated';
        const measured = this.position.correct(position, calibrated);
        if (!measured) return;
        if (calibrated) {
            this.horizontal.updatePosition({ ...measured, accuracy: position.accuracy,
                timestamp: position.timestamp - performance.timeOrigin });
        }
        this.currentPosition = this.position.getPosition();
        this.drawPosition();
        this.uiManager.updateGPSStatus('connected', position.accuracy);
        if (this.needsFix) this.uiManager.updateButtonText('markButton', 'Mark Position');
        this.needsFix = false;
        this.uiManager.enableMarkButton();
    }

    drawPosition() {
        if (!this.markedPosition || !this.currentPosition) return;
        this.displayManager.updatePosition(this.markedPosition, this.currentPosition);
        this.uiManager.updateCoordinates(this.calculateDistance(this.markedPosition, this.currentPosition),
            this.calculateBearing(this.currentPosition, this.markedPosition));
    }

    async startMotion(heading = null, follow = false) {
        this.stopMotion('Requesting motion sensors…');
        const run = this.motionRun;
        // Call before the first await so iOS receives the original user gesture.
        const allowed = this.motionAuthorized || await this.motion.requestPermission();
        if (run !== this.motionRun) return;
        if (!allowed) {
            this.stopMotion('Motion access unavailable · check browser permissions or HTTPS');
            return;
        }
        this.motionAuthorized = true;
        if (document.hidden) {
            this.resumeMotion = true;
            return;
        }
        this.motionLive = true;
        this.motionUnavailable = false;
        this.inFlight = heading === null;
        this.biasApplied = false;
        this.followHeading = follow;
        this.measuredHeading = null;
        const now = performance.now();
        if (this.inFlight) {
            this.horizontal.startInFlight(now);
            this.vertical.startInFlight(now);
            this.motion.startInFlight();
        } else {
            this.displayManager.setSelectedHeading(heading);
            this.horizontal.startCalibration(now);
            this.vertical.startCalibration(now);
            this.motion.start(heading);
        }
        this.vertical.startPressure();
        this.refresh();
    }

    stopMotion(message) {
        this.motionRun++;
        this.motionLive = false;
        this.resumeMotion = false;
        this.flightHeadingOffset = null;
        this.motion.stop();
        this.vertical.stopPressure();
        this.horizontal.reset();
        this.vertical.reset();
        this.position.motionTime = null;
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
        this.measuredHeading = sample.heading;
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
        if (trend.calibration === 'calibrated') this.position.predict(trend, sample.timestamp);
    }

    onMotionUnavailable() {
        if (!this.motionLive) return;
        this.motionUnavailable = true;
        this.flightHeadingOffset = null;
        this.position.motionTime = null;
        this.rateStart = this.sampleRate = null;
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
        const now = performance.now();
        const h = this.horizontal.getState(now), v = this.vertical.getState(now);
        if (h.calibration === 'failed' || v.calibration === 'failed') {
            this.stopMotion('Calibration failed · check sensors and retry while stationary');
            return;
        }
        if (!this.inFlight && (h.calibration !== 'calibrated' || v.calibration !== 'calibrated')) {
            const percent = Math.floor(100 * Math.min(h.calibrationProgress, v.calibrationProgress) / 10) * 10;
            this.uiManager.showTrends(null, null, `Calibrating · keep still · ${percent}%`);
            this.displayManager.setMotionTrend(null);
            return;
        }
        const available = !this.motionUnavailable;
        const horizontal = available && h.quality === 'good' ? h : null;
        const vertical = available && v.quality === 'good' ? v : null;
        if (horizontal && this.followHeading && Number.isFinite(this.measuredHeading)) {
            this.displayManager.setSelectedHeading(this.measuredHeading);
        }
        // A relative velocity and a GPS bearing have different reference frames.
        // Display the two inertial cues nose-up in flight and keep GPS bearing numeric.
        const bodyFrame = this.inFlight && Number.isFinite(this.measuredHeading);
        this.displayManager.setInFlightFrame(bodyFrame, this.measuredHeading, this.trueNoseHeading());
        this.displayManager.setMotionTrend(this.inFlight && !bodyFrame ? null : horizontal);
        let status = `${this.inFlight ? 'In flight' : 'Motion ready'} · ${v.source}`;
        if (!available || h.quality === 'stale' || v.quality === 'stale') {
            status = 'Motion data interrupted · waiting for sensors';
        } else if (this.inFlight && h.quality === 'waiting') {
            status = 'In flight · waiting for sensors';
        } else if (!horizontal || !vertical) {
            status = 'Trend uncertain · checking sensor data';
        }
        if (this.sampleRate !== null) status += ` · ${this.sampleRate} Hz`;
        this.uiManager.showTrends(horizontal, vertical, status, this.inFlight);
        this.currentPosition = this.position.getPosition();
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
        if (this.resumeMotion) this.startMotion();
        if (this.trackingRequested) this.startTracking();
    }

    trueNoseHeading() {
        if (!Number.isFinite(this.flightHeadingOffset) || !Number.isFinite(this.measuredHeading)) return null;
        return (this.flightHeadingOffset + this.measuredHeading + 360) % 360;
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
        this.currentPosition = this.position.getPosition();
        if (!this.needsFix && this.currentPosition && Date.now() - this.currentPosition.timestamp <= 10000) {
            this.markedPosition = { ...this.currentPosition, timestamp: Date.now() };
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
     * Calculate bearing from pos1 to pos2 (in degrees)
     */
    calculateBearing(pos1, pos2) {
        const lat1Rad = pos1.latitude * Math.PI / 180;
        const lat2Rad = pos2.latitude * Math.PI / 180;
        const deltaLonRad = (pos2.longitude - pos1.longitude) * Math.PI / 180;

        const y = Math.sin(deltaLonRad) * Math.cos(lat2Rad);
        const x = Math.cos(lat1Rad) * Math.sin(lat2Rad) -
            Math.sin(lat1Rad) * Math.cos(lat2Rad) * Math.cos(deltaLonRad);

        let bearing = Math.atan2(y, x) * 180 / Math.PI;
        return (bearing + 360) % 360;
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
