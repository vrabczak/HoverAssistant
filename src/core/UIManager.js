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
            this.showPermissionModal();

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
            grantPermissionButton: document.getElementById('grant-permission'),
            denyPermissionButton: document.getElementById('deny-permission'),
            closeErrorButton: document.getElementById('close-error'),
            motionButton: document.getElementById('motion-setup'),
            motionModal: document.getElementById('motion-modal'),
            motionForm: document.getElementById('motion-form'),
            motionCancel: document.getElementById('motion-cancel'),
            motionOff: document.getElementById('motion-off'),
            motionFlight: document.getElementById('motion-flight'),
            walkTest: document.getElementById('walk-test'),
            motionAlign: document.getElementById('motion-align'),
            headingInput: document.getElementById('calibration-heading'),
            trendValue: document.getElementById('trend-value'),
            verticalValue: document.getElementById('vertical-value'),
            verticalGauge: document.getElementById('vertical-gauge'),
            motionReadout: document.getElementById('motion-readout'),
            accelerationValue: document.getElementById('acceleration-value'),
            horizontalLabel: document.getElementById('horizontal-label'),
            verticalLabel: document.getElementById('vertical-label'),
            motionStatus: document.getElementById('motion-status'),

            // Status indicators
            gpsStatus: document.getElementById('gps-status'),
            accuracyStatus: document.getElementById('accuracy-status'),

            // Coordinate displays
            distanceValue: document.getElementById('distance-value'),
            bearingValue: document.getElementById('bearing-value'),

            // Modals
            permissionModal: document.getElementById('permission-modal'),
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
        const headingEntry = () => ({ heading: el.headingInput.valueAsNumber % 360 });
        el.motionButton.addEventListener('click', () => this.emit('ui:motion-setup'));
        el.motionFlight.addEventListener('click', () => {
            el.motionModal.classList.add('hidden');
            this.emit('ui:motion-flight');
        });
        el.walkTest.addEventListener('click', () => {
            el.motionModal.classList.add('hidden');
            this.emit('ui:walk-test');
        });
        el.motionAlign.addEventListener('click', () => {
            if (!el.headingInput.reportValidity()) return;
            el.motionModal.classList.add('hidden');
            this.emit('ui:align-heading', headingEntry());
        });
        el.motionCancel.addEventListener('click', () => el.motionModal.classList.add('hidden'));
        el.motionOff.addEventListener('click', () => {
            el.motionModal.classList.add('hidden');
            this.emit('ui:motion-off');
        });
        el.motionForm.addEventListener('submit', event => {
            event.preventDefault();
            if (!el.motionForm.reportValidity()) return;
            el.motionModal.classList.add('hidden');
            this.emit('ui:calibrate', headingEntry());
        });
        // Mark button
        this.elements.markButton.addEventListener('click', () => {
            this.emit('ui:mark');
        });

        // Permission modal buttons
        this.elements.grantPermissionButton.addEventListener('click', () => {
            this.hidePermissionModal();
            this.emit('ui:permission-granted');
        });

        this.elements.denyPermissionButton.addEventListener('click', () => {
            this.hidePermissionModal();
            this.emit('ui:permission-denied');
        });

        // Error modal button
        this.elements.closeErrorButton.addEventListener('click', () => {
            this.hideErrorModal();
        });

        // Prevent context menu on touch devices
        document.addEventListener('contextmenu', (e) => {
            e.preventDefault();
        });

        // Prevent zoom on double tap
        let lastTouchEnd = 0;
        document.addEventListener('touchend', (e) => {
            const now = (new Date()).getTime();
            if (now - lastTouchEnd <= 300) {
                e.preventDefault();
            }
            lastTouchEnd = now;
        }, false);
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

            case 'disconnected':
                statusElement.textContent = 'GPS: Disconnected';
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

    showMotionSetup(heading, active) {
        this.elements.motionOff.hidden = !active;
        this.elements.headingInput.value = Number.isFinite(heading) ? String(Math.round(heading) % 360) : '';
        this.elements.motionModal.classList.remove('hidden');
        this.elements.headingInput.focus();
    }

    showTrends(horizontal, vertical, status, inFlight = false, walkTest = false) {
        const horizontalValid = horizontal?.active && horizontal.observed !== false;
        const horizontalText = horizontalValid || (walkTest && horizontal?.observed)
            ? `${horizontal.speed.toFixed(1)} m/s` : '—';
        const available = vertical?.quality === 'good' && vertical.observed !== false && Number.isFinite(vertical.speed);
        const relativeVertical = inFlight && vertical?.relative !== false;
        const acceleration = horizontal?.acceleration;
        const accelerationText = acceleration && Number.isFinite(acceleration.east) && Number.isFinite(acceleration.north)
            ? `${Math.hypot(acceleration.east, acceleration.north).toFixed(1)} m/s²` : '—';
        const gauge = this.elements.verticalGauge;
        this.elements.motionReadout.dataset.relative = String(inFlight);
        this.elements.verticalValue.dataset.relative = gauge.dataset.relative = String(relativeVertical);
        gauge.dataset.available = String(available);
        let verticalText = '—';
        if (available) {
            const speed = vertical.speed;
            const magnitude = Math.abs(speed).toFixed(1);
            const sign = magnitude === '0.0' ? '' : (speed > 0 ? '+' : '−');
            verticalText = `${sign}${magnitude} m/s`;
            const scaleLimit = 5;
            const scaled = Math.max(-1, Math.min(1, speed / scaleLimit));
            gauge.style.setProperty('--level', `${50 - 50 * scaled}%`);
        }
        for (const [element, value] of [
            [this.elements.horizontalLabel, walkTest ? 'Walking speed' : inFlight ? 'Uncalibrated Δv' : 'Horizontal speed'],
            [this.elements.accelerationValue, accelerationText],
            [this.elements.verticalLabel, relativeVertical ? 'Vertical Δv' : 'Vertical trend'],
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
     * Show permission modal
     */
    showPermissionModal() {
        this.elements.permissionModal.classList.remove('hidden');
    }

    /**
     * Hide permission modal
     */
    hidePermissionModal() {
        this.elements.permissionModal.classList.add('hidden');
    }

    /**
     * Show error modal
     */
    showError(title, message) {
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
