const FPM_PER_MPS = 60 / 0.3048;
const GAUGE_TOP_FPM = 200;
const GAUGE_BOTTOM_FPM = -1000;

/**
 * UIManager - Handles user interface interactions and updates
 */
export class UIManager {
    constructor() {
        this.elements = {};
        this.eventTarget = new EventTarget();
        this.isInitialized = false;
    }

    /**
     * Initialize the UI manager
     */
    async init() {
        try {
            this.cacheElements();
            this.setupEventListeners();

            this.isInitialized = true;
            console.log('UIManager initialized');
        } catch (error) {
            console.error('Failed to initialize UIManager:', error);
            throw error;
        }
    }

    /**
     * Cache DOM elements
     */
    cacheElements() {
        this.elements = {
            // Buttons
            markButton: document.getElementById('mark-button'),
            closeErrorButton: document.getElementById('close-error'),
            menuButton: document.getElementById('menu-button'),
            menu: document.getElementById('menu'),
            menuClose: document.getElementById('menu-close'),
            menuStart: document.getElementById('menu-start'),
            startTracking: document.getElementById('start-tracking'),
            modeLabel: document.getElementById('mode-label'),
            modeDescription: document.getElementById('mode-description'),
            motionCalibrate: document.getElementById('motion-calibrate'),
            headingInput: document.getElementById('calibration-heading'),
            headingDown: document.getElementById('heading-down'),
            headingUp: document.getElementById('heading-up'),
            headingReset: document.getElementById('heading-reset'),
            headingOffset: document.getElementById('heading-offset'),
            headingHint: document.getElementById('heading-hint'),
            trendValue: document.getElementById('trend-value'),
            verticalValue: document.getElementById('vertical-value'),
            verticalGauge: document.getElementById('vertical-gauge'),
            accelerationValue: document.getElementById('acceleration-value'),
            horizontalLabel: document.getElementById('horizontal-label'),
            motionStatus: document.getElementById('motion-status'),

            // Status indicators
            gpsStatus: document.getElementById('gps-status'),
            accuracyStatus: document.getElementById('accuracy-status'),

            // Coordinate displays
            distanceValue: document.getElementById('distance-value'),
            bearingValue: document.getElementById('bearing-value'),

            // Modals
            errorModal: document.getElementById('error-modal'),
            errorMessage: document.getElementById('error-message')
        };

        // Validate all elements exist
        for (const [key, element] of Object.entries(this.elements)) {
            if (!element) {
                throw new Error(`Element not found: ${key}`);
            }
        }
    }

    /**
     * Setup event listeners
     */
    setupEventListeners() {
        const el = this.elements;
        this.modeButtons = el.menu.querySelectorAll('[data-mode]');
        el.menuButton.addEventListener('click', () => this.showMenu());
        el.menuClose.addEventListener('click', () => el.menu.close());
        el.menu.addEventListener('click', event => {
            if (event.target === el.menu) el.menu.close();
        });
        for (const button of this.modeButtons) {
            button.addEventListener('click', () => this.emit('ui:mode', { mode: button.dataset.mode }));
        }
        el.startTracking.addEventListener('click', () => {
            el.menu.close();
            this.emit('ui:start');
        });
        el.motionCalibrate.addEventListener('click', () => {
            el.menu.close();
            this.emit('ui:calibrate');
        });

        const input = el.headingInput;
        const hint = el.headingHint.textContent;
        input.addEventListener('focus', () => input.select());
        input.addEventListener('input', () => {
            const message = input.validity.valid ? hint : 'Enter a heading from 0° to 360°.';
            if (el.headingHint.textContent !== message) el.headingHint.textContent = message;
            if (input.validity.valid && Number.isFinite(input.valueAsNumber)) {
                this.emit('ui:align-heading', { heading: input.valueAsNumber % 360 });
            }
        });
        input.addEventListener('blur', () => {
            if (el.headingHint.textContent !== hint) el.headingHint.textContent = hint;
            this.renderHeadingInput();
        });
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') input.blur();
        });
        const stepHeading = delta => {
            input.blur();
            this.emit('ui:align-heading', { heading: ((this.heading ?? 0) + delta + 360) % 360 });
        };
        el.headingDown.addEventListener('click', () => stepHeading(-1));
        el.headingUp.addEventListener('click', () => stepHeading(1));
        el.headingReset.addEventListener('click', () => {
            input.blur();
            this.emit('ui:reset-heading');
        });
        el.markButton.addEventListener('click', () => this.emit('ui:mark'));
        el.closeErrorButton.addEventListener('click', () => this.hideErrorModal());
    }

    /**
     * Get CSS color class based on GPS accuracy
     * @param {number} accuracy - GPS accuracy in meters
     * @returns {string} - CSS class name
     */
    getAccuracyColorClass(accuracy) {
        if (accuracy < 5) return 'accuracy-excellent'; // Blue for excellent accuracy
        if (accuracy < 10) return 'accuracy-good'; // Orange for good accuracy
        return 'accuracy-poor'; // Red for poor accuracy
    }

    /**
     * Update GPS status indicator
     */
    updateGPSStatus(status, accuracy = null, reference = '') {
        const statusElement = this.elements.gpsStatus;
        const accuracyElement = this.elements.accuracyStatus;

        // Remove existing status classes
        statusElement.classList.remove('connected', 'error');
        accuracyElement.classList.remove('connected', 'error', 'accuracy-excellent', 'accuracy-good', 'accuracy-poor');

        switch (status) {
            case 'connected':
                statusElement.textContent = reference ? `GPS: Connected · ${reference}` : 'GPS: Connected';
                statusElement.classList.add('connected');
                if (accuracy !== null) {
                    accuracyElement.textContent = `Accuracy: ${Math.round(accuracy)}m`;
                    accuracyElement.classList.remove('error');
                    accuracyElement.classList.add('connected');
                    // Add accuracy-based color class
                    accuracyElement.classList.add(this.getAccuracyColorClass(accuracy));
                }
                break;

            case 'paused':
            case 'disconnected':
                statusElement.textContent = status === 'paused' ? 'GPS: Paused' : 'GPS: Disconnected';
                accuracyElement.textContent = 'Accuracy: --';
                break;

            case 'stale':
                statusElement.textContent = 'GPS: Stale fix';
                accuracyElement.textContent = 'Accuracy: --';
                break;

            case 'error':
                statusElement.textContent = 'GPS: Error';
                statusElement.classList.add('error');
                accuracyElement.textContent = 'Accuracy: Error';
                accuracyElement.classList.add('error');
                break;
        }
    }

    /**
     * Update coordinate display
     */
    updateCoordinates(distance, bearing) {
        this.elements.distanceValue.textContent = `${distance.toFixed(1)} m`;
        this.elements.bearingValue.textContent = distance < 0.1 ? '—' : `${Math.round(bearing) % 360}°`;
    }

    showMenu() {
        this.renderHeadingInput();
        this.elements.menu.showModal();
    }

    updateMenu(mode, tracking) {
        const el = this.elements;
        for (const button of this.modeButtons) {
            const active = button.dataset.mode === mode;
            button.setAttribute('aria-pressed', String(active));
            if (active) el.modeLabel.textContent = button.textContent;
        }
        el.modeDescription.textContent = {
            ins: 'Sensor test with GPS paused. Hold still for 1 s to calibrate. Mi-8 filter checks new motion for about 1 s.',
            hybrid: 'GPS and Mi-8 motion filter. New acceleration takes about 1 s to confirm. For calibration, stay still on the ground for 4 s.',
            gps: 'Uses GPS speed and track. Vertical speed also uses the barometer when available.'
        }[mode];
        el.menuStart.hidden = tracking;
        el.motionCalibrate.hidden = !tracking || mode === 'gps';
    }

    updateHeading(heading, offset, compassReady) {
        const el = this.elements;
        this.heading = heading;
        if (el.menu.open && document.activeElement !== el.headingInput) this.renderHeadingInput();
        const degrees = Math.round(offset * 10) / 10;
        const label = compassReady ? 'Offset ' : 'Saved offset ';
        const value = label + (degrees > 0 ? '+' : '') + degrees + '°';
        if (el.headingOffset.textContent !== value) el.headingOffset.textContent = value;
    }

    renderHeadingInput() {
        const input = this.elements.headingInput;
        const value = Number.isFinite(this.heading) ? String(Math.round(this.heading * 10) / 10 % 360) : '';
        if (input.value !== value || input.validity.badInput) input.value = value;
    }

    showTrends(horizontal, vertical, status, inFlight = false, ins = false) {
        const horizontalValid = (horizontal?.active || horizontal?.geographic) &&
            horizontal.observed !== false && Number.isFinite(horizontal.speed);
        const horizontalText = horizontalValid || (ins && horizontal?.observed)
            ? `${horizontal.speed.toFixed(1)} m/s` : '—';
        // A change from an unknown starting speed cannot position the marker.
        const available = vertical?.quality === 'good' && vertical.observed !== false &&
            !(vertical.relative ?? inFlight) && Number.isFinite(vertical.speed);
        const acceleration = horizontal?.acceleration;
        const accelerationText = acceleration && Number.isFinite(acceleration.east) && Number.isFinite(acceleration.north)
            ? `${Math.hypot(acceleration.east, acceleration.north).toFixed(1)} m/s²` : '—';
        const gauge = this.elements.verticalGauge;
        gauge.dataset.available = String(available);
        let verticalText = '—';
        if (available) {
            const fpm = Math.round(vertical.speed * FPM_PER_MPS);
            const sign = fpm === 0 ? '' : (fpm > 0 ? '+' : '−');
            verticalText = `${sign}${Math.abs(fpm)} ft/min`;
            const fraction = (GAUGE_TOP_FPM - fpm) / (GAUGE_TOP_FPM - GAUGE_BOTTOM_FPM);
            gauge.style.setProperty('--level', `${100 * Math.max(0, Math.min(1, fraction))}%`);
        }
        for (const [element, value] of [
            [this.elements.horizontalLabel, ins ? 'INS speed' : 'Horizontal speed'],
            [this.elements.accelerationValue, accelerationText],
            [this.elements.trendValue, horizontalText],
            [this.elements.verticalValue, verticalText], [this.elements.motionStatus, status]]) {
            if (element.textContent !== value) element.textContent = value;
        }
    }

    /**
     * Reset coordinate display
     */
    resetCoordinates() {
        this.elements.distanceValue.textContent = '--';
        this.elements.bearingValue.textContent = '--';
    }

    /**
     * Enable mark button
     */
    enableMarkButton() {
        this.elements.markButton.disabled = false;
    }

    /**
     * Disable mark button
     */
    disableMarkButton() {
        this.elements.markButton.disabled = true;
    }

    /**
     * Show error modal
     */
    showError(title, message) {
        this.elements.menu.close();
        const modal = this.elements.errorModal;
        const messageElement = this.elements.errorMessage;

        // Update modal content
        const titleElement = modal.querySelector('h2');
        if (titleElement) {
            titleElement.textContent = title;
        }

        messageElement.textContent = message;

        // Show modal
        modal.classList.remove('hidden');
    }

    /**
     * Hide error modal
     */
    hideErrorModal() {
        this.elements.errorModal.classList.add('hidden');
    }

    /**
     * Show loading state
     */
    showLoading(message = 'Loading...') {
        // Could implement a loading spinner here
        console.log('Loading:', message);
    }

    /**
     * Hide loading state
     */
    hideLoading() {
        // Hide loading spinner
        console.log('Loading complete');
    }

    /**
     * Update button text
     */
    updateButtonText(buttonName, text) {
        const button = this.elements[buttonName];
        if (button) {
            const textElement = button.querySelector('.button-text');
            if (textElement) {
                textElement.textContent = text;
            }
        }
    }

    /**
     * Add visual feedback for button press
     */
    addButtonFeedback(buttonElement) {
        buttonElement.style.transform = 'scale(0.95)';
        setTimeout(() => {
            buttonElement.style.transform = '';
        }, 150);
    }

    /**
     * Setup touch feedback for all buttons
     */
    setupTouchFeedback() {
        const buttons = document.querySelectorAll('button');
        buttons.forEach(button => {
            button.addEventListener('touchstart', () => {
                this.addButtonFeedback(button);
            });
        });
    }

    /**
     * Handle device orientation changes
     */
    handleOrientationChange() {
        // Force layout recalculation after orientation change
        setTimeout(() => {
            window.dispatchEvent(new Event('resize'));
        }, 100);
    }

    /**
     * Setup orientation change handling
     */
    setupOrientationHandling() {
        window.addEventListener('orientationchange', () => {
            this.handleOrientationChange();
        });
    }

    /**
     * Emit event
     */
    emit(event, data) {
        this.eventTarget.dispatchEvent(new CustomEvent(event, { detail: data }));
    }

    /**
     * Add event listener
     */
    addEventListener(event, callback) {
        this.eventTarget.addEventListener(event, callback);
    }

    /**
     * Remove event listener
     */
    removeEventListener(event, callback) {
        this.eventTarget.removeEventListener(event, callback);
    }

    /**
     * Cleanup resources
     */
    destroy() {
        // Remove all event listeners
        Object.values(this.elements).forEach(element => {
            if (element && element.removeEventListener) {
                // Clone node to remove all event listeners
                const newElement = element.cloneNode(true);
                element.parentNode?.replaceChild(newElement, element);
            }
        });

        this.elements = {};
        this.eventTarget = null;
        this.isInitialized = false;

        console.log('UIManager destroyed');
    }
}
