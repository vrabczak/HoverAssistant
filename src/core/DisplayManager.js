/**
 * DisplayManager - Handles canvas-based visualization of grid, circles, and position
 */
import { CompassController } from './CompassController.js';
import { toLocalMeters } from './LocalPosition.js';

const CARDINALS = [
    ['N', 0, 1], ['E', 1, 0], ['S', 0, -1], ['W', -1, 0]
];
const BODY_DIRECTIONS = [
    ['F', 0, 1], ['R', 1, 0], ['A', 0, -1], ['L', -1, 0]
];

function screenVector(east, north, headingDegrees) {
    const heading = headingDegrees * Math.PI / 180;
    const cos = Math.cos(heading), sin = Math.sin(heading);
    return { x: east * cos - north * sin, y: -east * sin - north * cos };
}

function strokeSymbol(ctx, color, light, width) {
    ctx.strokeStyle = light ? '#ffffff' : '#000000';
    ctx.lineWidth = width + 2;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
}

function drawHome(ctx, cx, cy, radius, current, mark, heading, light) {
    if (!current || !mark || !Number.isFinite(heading) ||
        ![current.latitude, current.longitude, mark.latitude, mark.longitude].every(Number.isFinite)) return;
    const { east, north } = toLocalMeters(current, mark);
    const { x, y } = screenVector(east, north, heading);
    const size = Math.min(15, Math.max(7.5, 0.09 * radius));
    const range = Math.max(0, radius - size - 3.5);
    const scale = range / Math.max(5, Math.hypot(east, north));
    const hx = cx + x * scale, hy = cy + y * scale;
    // The outlined house stays open around the aircraft and acceleration symbol
    // when all three occupy the same position. The roof peak defines its extent.
    ctx.beginPath();
    ctx.moveTo(hx, hy - size);
    ctx.lineTo(hx + size * 0.83, hy - size * 0.16);
    ctx.lineTo(hx + size * 0.70, hy - size * 0.16);
    ctx.lineTo(hx + size * 0.70, hy + size * 0.68);
    ctx.lineTo(hx - size * 0.70, hy + size * 0.68);
    ctx.lineTo(hx - size * 0.70, hy - size * 0.16);
    ctx.lineTo(hx - size * 0.83, hy - size * 0.16);
    ctx.closePath();
    strokeSymbol(ctx, light ? '#386100' : '#b2ec92', light, 1.8);
}

function drawAircraft(ctx, cx, cy, radius, light, rotorOnly = false) {
    const size = Math.min(8, Math.max(3, radius * 0.05));
    const color = light ? '#252c35' : '#ffffff';
    ctx.beginPath();
    if (rotorOnly) {
        // A rotor seen from above identifies the aircraft without implying a nose heading.
        ctx.moveTo(cx - size, cy - size);
        ctx.lineTo(cx + size, cy + size);
        ctx.moveTo(cx + size, cy - size);
        ctx.lineTo(cx - size, cy + size);
    } else {
        ctx.moveTo(cx - size, cy - size * 0.23);
        ctx.lineTo(cx + size, cy - size * 0.23);
        ctx.moveTo(cx, cy + size * 0.2);
        ctx.lineTo(cx, cy + size);
        ctx.moveTo(cx - size * 0.36, cy + size * 0.84);
        ctx.lineTo(cx + size * 0.36, cy + size * 0.84);
    }
    strokeSymbol(ctx, color, light, 1.6);
    ctx.beginPath();
    ctx.ellipse(cx, cy - (rotorOnly ? 0 : size * 0.2), size * 0.26,
        size * (rotorOnly ? 0.26 : 0.50), 0, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
}

// North-up inset. GPS supplies the direction to the marked point even when
// the phone cannot supply a geographic heading for the main nose-up compass.
export function drawHomeReference(ctx, cx, cy, radius, current, mark, heading = 0, { light = false } = {}) {
    drawHome(ctx, cx, cy, radius, current, mark, heading, light);
    drawAircraft(ctx, cx, cy, radius, light, true);
}

export class DisplayManager {
    constructor() {
        this.canvas = null;
        this.ctx = null;
        this.markedPosition = null;
        this.currentPosition = null;
        this.motionTrend = null;
        this.inFlightFrame = false;
        this.tracksNose = false;
        this.motionHeading = null;
        this.trueNoseHeading = null;
        this.indicatedHeading = null;
        this.dragStartHeading = null;
        this.dragHeading = null;
        this.light = false;
        this.handleResize = this.handleResize.bind(this);

        // Display settings - will be updated based on theme
        this.settings = {
            gridSize: 5, // 5 meters
            gridScale: 1, // 1 meter per unit
            circleCount: 5, // 5 circles
            circleScale: 1, // 1 meter diameter increments
            gridColor: '#333',
            circleColor: '#4CAF50',
            trendColor: '#78eaff',
            relativeColor: '#ffb84d',
            accelerationColor: '#f8a5e6',
            centerColor: '#FFF',
            backgroundColor: '#000',
            compassColor: '#4CAF50',
            headingColor: '#FF9800',
            labelColor: '#FFF'
        };

        this.animationId = null;
        this.isInitialized = false;
        this.pixelsPerMeter = 50; // Scale factor for display

        // Heading selection properties
        this.selectedHeading = 0; // Current selected heading in degrees (0 = North)
        this.compassRadius = 0; // Will be calculated based on canvas size
        this.compassController = null; // Will be initialized after canvas setup
    }

    /**
     * Initialize the display
     */
    async init() {
        try {
            this.canvas = document.getElementById('hover-display');
            if (!this.canvas) {
                throw new Error('Canvas element not found');
            }

            this.ctx = this.canvas.getContext('2d');
            this.verticalGauge = document.getElementById('vertical-gauge');
            this.homeInset = document.getElementById('home-inset');
            this.insetCanvas = document.getElementById('home-inset-canvas');
            this.insetCtx = this.insetCanvas?.getContext('2d');
            this.setupCanvas();
            window.addEventListener('resize', this.handleResize);
            if (typeof ResizeObserver !== 'undefined') {
                this.slotObserver = new ResizeObserver(this.handleResize);
                this.slotObserver.observe(this.canvas.parentElement);
            }
            this.compassController = new CompassController(this.canvas, delta => this.onHeadingChange(delta), {
                onStart: () => { this.dragStartHeading = this.getSelectedHeading(); },
                onEnd: commit => this.endHeadingDrag(commit)
            });
            this.updateThemeColors(); // Set initial theme colors
            this.updateHeadingDisplay(); // Initialize heading display
            this.startAnimation();

            this.isInitialized = true;
            console.log('DisplayManager initialized');
        } catch (error) {
            console.error('Failed to initialize DisplayManager:', error);
            throw error;
        }
    }

    /**
     * Update colors based on current theme
     */
    updateThemeColors() {
        const isLightTheme = document.documentElement.classList.contains('light-theme');
        this.light = isLightTheme;

        if (isLightTheme) {
            // Light theme colors for day operations
            this.settings.backgroundColor = '#ffffff';
            this.settings.gridColor = '#ddd';
            this.settings.circleColor = '#2E7D32';
            this.settings.centerColor = '#333';
            this.settings.trendColor = '#005b80';
            this.settings.relativeColor = '#884600';
            this.settings.accelerationColor = '#87276e';
        } else {
            // Dark theme colors for night operations
            this.settings.backgroundColor = '#000';
            this.settings.gridColor = '#333';
            this.settings.circleColor = '#4CAF50';
            this.settings.centerColor = '#FFF';
            this.settings.trendColor = '#78eaff';
            this.settings.relativeColor = '#ffb84d';
            this.settings.accelerationColor = '#f8a5e6';
        }
    }

    /**
     * Handle theme change - call this when theme switches
     */
    onThemeChange() {
        this.updateThemeColors();
        // Redraw immediately to show new colors
        if (this.isInitialized) {
            this.draw();
        }
    }

    /**
     * Setup canvas dimensions and properties
     */
    setupCanvas() {
        const container = this.canvas.parentElement;
        const rect = container.getBoundingClientRect();

        // Calculate the size for a square canvas that fits within the container
        const availableWidth = rect.width - (this.verticalGauge?.offsetWidth ?? 0);
        const availableHeight = rect.height;
        const canvasSize = Math.max(0, Math.floor(Math.min(availableWidth, availableHeight)));
        if (canvasSize === this.canvasSize) return;
        this.canvasSize = canvasSize;
        if (this.verticalGauge) this.verticalGauge.style.height = `${canvasSize}px`;

        // Set canvas size to be square
        this.canvas.width = canvasSize;
        this.canvas.height = canvasSize;

        // Set CSS size to match canvas dimensions for proper scaling
        this.canvas.style.width = `${canvasSize}px`;
        this.canvas.style.height = `${canvasSize}px`;

        // Calculate pixels per meter based on canvas size
        const rimMargin = Math.min(24, Math.max(14, canvasSize * 0.075));
        this.pixelsPerMeter = Math.max(0, canvasSize / 2 - rimMargin) / this.settings.gridSize;

        // Setup canvas properties
        this.ctx.imageSmoothingEnabled = true;
        this.ctx.lineCap = 'round';
        this.ctx.lineJoin = 'round';
    }

    /**
     * Handle window resize
     */
    handleResize() {
        if (this.canvas) {
            this.setupCanvas();
            this.compassController?.updateCenter();
        }
    }

    /**
     * Start animation loop
     */
    startAnimation() {
        const animate = () => {
            this.draw();
            this.animationId = requestAnimationFrame(animate);
        };
        animate();
    }

    /**
     * Stop animation loop
     */
    stopAnimation() {
        if (this.animationId) {
            cancelAnimationFrame(this.animationId);
            this.animationId = null;
        }
    }

    /**
     * Main draw function
     */
    draw() {
        // Clear canvas
        this.ctx.fillStyle = this.settings.backgroundColor;
        this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

        const centerX = this.canvas.width / 2;
        const centerY = this.canvas.height / 2;

        this.drawGrid(centerX, centerY);
        this.drawCircles(centerX, centerY);
        if (this.motionTrend?.speed > 0) this.drawMotionTrend(centerX, centerY);
        drawHome(this.ctx, centerX, centerY, this.compassRadius, this.currentPosition, this.markedPosition,
            this.mapHeading, this.light);
        if (this.motionTrend?.acceleration) this.drawAcceleration(centerX, centerY);
        drawAircraft(this.ctx, centerX, centerY, this.compassRadius, this.light, !this.tracksNose);
        this.drawInset();
    }

    drawInset() {
        if (!this.homeInset || !this.insetCtx) return;
        const visible = Boolean(this.mapHeading === null && this.currentPosition && this.markedPosition);
        this.homeInset.hidden = !visible;
        if (visible) {
            const cx = this.insetCanvas.width / 2, cy = this.insetCanvas.height / 2;
            const r = Math.min(cx, cy) - 2;
            const ctx = this.insetCtx;
            ctx.clearRect(0, 0, this.insetCanvas.width, this.insetCanvas.height);
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.strokeStyle = this.settings.circleColor;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, 2 * Math.PI);
            ctx.stroke();
            drawHomeReference(ctx, cx, cy, r, this.currentPosition, this.markedPosition, 0, { light: this.light });
        }
    }

    /**
     * Draw grid (1 meter scale, 5 meters length)
     */
    drawGrid(centerX, centerY) {
        this.ctx.strokeStyle = this.settings.gridColor;
        this.ctx.lineWidth = 1;
        this.ctx.globalAlpha = 0.6;

        const gridExtent = this.settings.gridSize * this.pixelsPerMeter;
        const meterStep = this.pixelsPerMeter;

        // Draw vertical lines
        for (let i = -this.settings.gridSize; i <= this.settings.gridSize; i++) {
            const x = centerX + (i * meterStep);
            this.ctx.beginPath();
            this.ctx.moveTo(x, centerY - gridExtent);
            this.ctx.lineTo(x, centerY + gridExtent);
            this.ctx.stroke();
        }

        // Draw horizontal lines
        for (let i = -this.settings.gridSize; i <= this.settings.gridSize; i++) {
            const y = centerY + (i * meterStep);
            this.ctx.beginPath();
            this.ctx.moveTo(centerX - gridExtent, y);
            this.ctx.lineTo(centerX + gridExtent, y);
            this.ctx.stroke();
        }

        this.ctx.globalAlpha = 1;
    }

    /**
     * Draw concentric circles (1 meter diameter increments, 4 circles + compass)
     */
    drawCircles(centerX, centerY) {
        this.ctx.strokeStyle = this.settings.circleColor;
        this.ctx.lineWidth = 2;
        this.ctx.globalAlpha = 0.8;

        // Draw inner circles (1m to 4m)
        for (let i = 1; i < this.settings.circleCount; i++) {
            const radius = i * this.settings.circleScale * this.pixelsPerMeter;

            this.ctx.beginPath();
            this.ctx.arc(centerX, centerY, radius, 0, 2 * Math.PI);
            this.ctx.stroke();

            // Draw circle labels
            this.ctx.fillStyle = this.settings.circleColor;
            this.ctx.font = '12px Arial';
            this.ctx.textAlign = 'center';
            if (!this.motionTrend && !this.inFlightFrame) this.ctx.fillText(`${i}m`, centerX, centerY - radius - 5);
        }

        this.ctx.globalAlpha = 1;

        // Draw compass ring at 5m radius
        this.compassRadius = this.settings.circleCount * this.settings.circleScale * this.pixelsPerMeter;
        this.drawCompassRing(centerX, centerY);
    }

    toScreenVector(east, north, headingDegrees = this.selectedHeading) {
        return screenVector(east, north, headingDegrees);
    }

    setMotionTrend(state) {
        this.motionTrend = null;
        if (state?.quality !== 'good' || Boolean(state.relative) !== this.inFlightFrame ||
            (this.tracksNose && this.motionHeading === null)) return;
        const { east, north, speed, acceleration } = state;
        const showArrow = state.active && state.observed !== false && Number.isFinite(speed) && speed > 0 &&
            Number.isFinite(east) && Number.isFinite(north) && (east !== 0 || north !== 0);
        const showRing = Number.isFinite(acceleration?.east) && Number.isFinite(acceleration?.north);
        if (showArrow || showRing) {
            this.motionTrend = { east, north, speed: showArrow ? speed : 0, acceleration: showRing ? acceleration : null };
        }
    }

    get cardHeading() {
        return this.dragHeading ?? this.indicatedHeading ?? (this.tracksNose ? null : this.selectedHeading);
    }

    get mapHeading() {
        // A cockpit instrument may indicate magnetic heading. A GPS bearing uses true north.
        return this.tracksNose || this.indicatedHeading !== null || this.dragHeading !== null ?
            this.trueNoseHeading : this.selectedHeading;
    }

    setInFlightFrame(enabled, heading = null, trueNoseHeading = null, indicatedHeading = trueNoseHeading,
        tracking = enabled || Number.isFinite(heading)) {
        const changed = this.inFlightFrame !== enabled;
        const previousHeading = this.cardHeading;
        this.inFlightFrame = enabled;
        this.tracksNose = tracking;
        this.motionHeading = Number.isFinite(heading) ? heading : null;
        this.trueNoseHeading = Number.isFinite(trueNoseHeading) ? trueNoseHeading : null;
        this.indicatedHeading = Number.isFinite(indicatedHeading) ? indicatedHeading : null;
        if (changed || (this.tracksNose && this.motionHeading === null)) {
            this.motionTrend = null;
        }
        if (previousHeading !== this.cardHeading) this.updateHeadingDisplay();
    }

    drawMotionTrend(centerX, centerY) {
        const { east, north, speed } = this.motionTrend;
        const direction = this.toScreenVector(east, north, this.motionHeading ?? this.selectedHeading);
        const angle = Math.atan2(direction.y, direction.x);
        const intensity = Math.min(speed / 10, 1);
        // Keep the head readable at hover speeds and scale the shaft up to 10 m/s.
        const maxTip = Math.max(0, this.compassRadius - 3);
        const minTip = Math.min(10, maxTip);
        const tip = minTip + (maxTip - minTip) * intensity;
        const head = Math.min(tip * 0.7, 7 + 4 * intensity);
        const shaft = Math.max(1.5, head * 0.22);
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(centerX, centerY);
        ctx.rotate(angle);
        ctx.beginPath();
        ctx.moveTo(0, -shaft);
        ctx.lineTo(tip - head, -shaft);
        ctx.lineTo(tip - head, -head * 0.65);
        ctx.lineTo(tip, 0);
        ctx.lineTo(tip - head, head * 0.65);
        ctx.lineTo(tip - head, shaft);
        ctx.lineTo(0, shaft);
        ctx.closePath();
        ctx.strokeStyle = this.settings.backgroundColor;
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.fillStyle = this.inFlightFrame ? this.settings.relativeColor : this.settings.trendColor;
        ctx.fill();
        ctx.restore();
    }

    drawAcceleration(centerX, centerY) {
        const { east, north } = this.motionTrend.acceleration;
        const vector = this.toScreenVector(east, north, this.motionHeading ?? this.selectedHeading);
        const radius = Math.max(4, Math.min(8, this.compassRadius * 0.045));
        const scale = Math.max(0, this.compassRadius - radius - 4) / Math.max(2, Math.hypot(east, north));
        const ctx = this.ctx;
        ctx.beginPath();
        ctx.arc(centerX + vector.x * scale, centerY + vector.y * scale, radius, 0, 2 * Math.PI);
        ctx.lineWidth = 5;
        ctx.strokeStyle = this.settings.backgroundColor;
        ctx.stroke();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = this.settings.accelerationColor;
        ctx.stroke();
    }


    /**
     * Draw compass ring
     */
    drawCompassRing(centerX, centerY) {
        // Draw outer compass ring
        this.ctx.strokeStyle = this.settings.compassColor;
        this.ctx.lineWidth = 3;
        this.ctx.beginPath();
        this.ctx.arc(centerX, centerY, this.compassRadius, 0, 2 * Math.PI);
        this.ctx.stroke();

        // Draw N/S/E/W labels that rotate with compass heading
        this.ctx.fillStyle = '#FFFFFF'; // Force white for visibility
        this.ctx.strokeStyle = '#000000'; // Black outline for contrast
        this.ctx.lineWidth = 3;
        const fontSize = Math.max(9, Math.min(20, Math.round(this.canvas.width * 0.05)));
        this.ctx.font = `bold ${fontSize}px Arial`;
        this.ctx.textAlign = 'center';
        this.ctx.textBaseline = 'middle';

        const labelRadius = this.compassRadius + Math.ceil(fontSize / 2) + 2;

        const heading = this.cardHeading;
        for (const [label, east, north] of (heading === null ? BODY_DIRECTIONS : CARDINALS)) {
            const vector = this.toScreenVector(east, north, heading ?? 0);
            const x = centerX + vector.x * labelRadius;
            const y = centerY + vector.y * labelRadius;
            this.ctx.strokeText(label, x, y);
            this.ctx.fillText(label, x, y);
        }
    }

    /**
     * Handle heading change from compass controller
     */
    onHeadingChange(rotationDelta) {
        const base = this.dragHeading ?? this.dragStartHeading;
        if (base === null || !Number.isFinite(rotationDelta)) return;
        this.dragHeading = (((base + rotationDelta) % 360) + 360) % 360;
        this.updateHeadingDisplay();
    }

    endHeadingDrag(commit) {
        const heading = this.dragHeading;
        this.dragStartHeading = null;
        this.dragHeading = null;
        if (commit && heading !== null) {
            // Keep the GPS-only map azimuth independent of a magnetic instrument indication.
            this.indicatedHeading = heading;
            this.onManualHeadingChange?.(heading);
        }
        this.updateHeadingDisplay();
    }

    /**
     * Update the heading display in the coordinates panel
     */
    updateHeadingDisplay() {
        const headingElement = document.getElementById('heading-value');
        if (headingElement) {
            const heading = this.cardHeading;
            headingElement.textContent = Number.isFinite(heading) ? `${(Math.round(heading) % 360 + 360) % 360}°` : '—';
        }
    }

    /**
     * Get selected heading
     */
    getSelectedHeading() {
        return this.cardHeading ?? this.selectedHeading;
    }

    /**
     * Set selected heading
     */
    setSelectedHeading(heading) {
        this.selectedHeading = (heading + 360) % 360;
        this.updateHeadingDisplay();
    }

    /**
     * Set marked position (reference point)
     */
    setMarkedPosition(position) {
        this.markedPosition = position;
        this.currentPosition = position;
        if (this.isInitialized) this.draw();
        console.log('Display: Marked position set', position);
    }

    /**
     * Update current position
     */
    updatePosition(markedPosition, currentPosition) {
        this.markedPosition = markedPosition;
        this.currentPosition = currentPosition;
    }

    /**
     * Reset display
     */
    reset() {
        this.markedPosition = null;
        this.currentPosition = null;
        console.log('Display: Reset');
    }

    /**
     * Update display settings
     */
    updateSettings(newSettings) {
        this.settings = { ...this.settings, ...newSettings };
        console.log('Display settings updated:', this.settings);
    }

    /**
     * Get display bounds in meters
     */
    getDisplayBounds() {
        return {
            width: this.canvas.width / this.pixelsPerMeter,
            height: this.canvas.height / this.pixelsPerMeter
        };
    }

    /**
     * Convert screen coordinates to meters
     */
    screenToMeters(screenX, screenY) {
        const centerX = this.canvas.width / 2;
        const centerY = this.canvas.height / 2;

        return {
            x: (screenX - centerX) / this.pixelsPerMeter,
            y: (centerY - screenY) / this.pixelsPerMeter // Flip Y axis
        };
    }

    /**
     * Convert meters to screen coordinates
     */
    metersToScreen(meterX, meterY) {
        const centerX = this.canvas.width / 2;
        const centerY = this.canvas.height / 2;

        return {
            x: centerX + (meterX * this.pixelsPerMeter),
            y: centerY - (meterY * this.pixelsPerMeter) // Flip Y axis
        };
    }

    /**
     * Get color based on GPS accuracy
     * @param {number} accuracy - GPS accuracy in meters
     * @returns {string} - Color hex code
     */
    getAccuracyColor(accuracy) {
        if (accuracy < 5) return '#2196F3'; // Blue for excellent accuracy
        if (accuracy < 10) return '#FF9800'; // Orange for good accuracy
        return '#FF5722'; // Red for poor accuracy
    }

    /**
     * Calculate distance between two GPS coordinates using Haversine formula
     * @param {number} lat1 - First latitude in decimal degrees
     * @param {number} lon1 - First longitude in decimal degrees
     * @param {number} lat2 - Second latitude in decimal degrees
     * @param {number} lon2 - Second longitude in decimal degrees
     * @returns {number} Distance in meters
     */
    haversineDistance(lat1, lon1, lat2, lon2) {
        // Use WGS84 Earth radius for better accuracy
        const R = 6378137.0; // WGS84 equatorial radius in meters

        // Convert to radians with higher precision
        const φ1 = lat1 * (Math.PI / 180.0);
        const φ2 = lat2 * (Math.PI / 180.0);
        const Δφ = (lat2 - lat1) * (Math.PI / 180.0);
        const Δλ = (lon2 - lon1) * (Math.PI / 180.0);

        // For very small distances, use linear approximation to avoid precision loss
        if (Math.abs(Δφ) < 1e-8 && Math.abs(Δλ) < 1e-8) {
            // Linear approximation for distances < ~1 meter
            const avgLat = (φ1 + φ2) / 2.0;
            const x = Δλ * Math.cos(avgLat);
            const y = Δφ;
            return R * Math.sqrt(x * x + y * y);
        }

        // Standard Haversine for larger distances
        const a = Math.sin(Δφ / 2.0) * Math.sin(Δφ / 2.0) +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ / 2.0) * Math.sin(Δλ / 2.0);
        const c = 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1.0 - a));

        return R * c;
    }

    /**
     * Calculate bearing between two GPS coordinates
     * @param {number} lat1 - First latitude in decimal degrees
     * @param {number} lon1 - First longitude in decimal degrees
     * @param {number} lat2 - Second latitude in decimal degrees
     * @param {number} lon2 - Second longitude in decimal degrees
     * @returns {number} Bearing in degrees (0-360, where 0 is North)
     */
    calculateBearing(lat1, lon1, lat2, lon2) {
        const φ1 = lat1 * Math.PI / 180;
        const φ2 = lat2 * Math.PI / 180;
        const Δλ = (lon2 - lon1) * Math.PI / 180;

        const y = Math.sin(Δλ) * Math.cos(φ2);
        const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);

        const bearing = Math.atan2(y, x) * 180 / Math.PI;
        return (bearing + 360) % 360; // Normalize to 0-360 degrees
    }

    /**
     * Convert GPS coordinates to local Cartesian coordinates (East/North offsets)
     * Uses Local Tangent Plane (LTP) projection for improved accuracy at short distances
     * @param {Object} referencePos - Reference position {latitude, longitude}
     * @param {Object} currentPos - Current position {latitude, longitude}
     * @returns {Object} Local coordinates {x: eastOffset, y: northOffset} in meters
     */
    gpsToLocalCoordinates(referencePos, currentPos) {
        const deltaLatitude = currentPos.latitude - referencePos.latitude;
        const deltaLongitude = ((currentPos.longitude - referencePos.longitude + 540) % 360) - 180;
        if (Math.abs(deltaLatitude) < 0.05 && Math.abs(deltaLongitude) < 0.05) {
            const { east, north } = toLocalMeters(referencePos, currentPos);
            return { x: east, y: north };
        }

        // For larger distances, fall back to Haversine-based calculation
        // Calculate East offset using Haversine at reference latitude
        const eastDistance = this.haversineDistance(
            referencePos.latitude, referencePos.longitude,
            referencePos.latitude, currentPos.longitude
        );
        const eastOffset = deltaLongitude >= 0 ? eastDistance : -eastDistance;

        // Calculate North offset using Haversine
        const northDistance = this.haversineDistance(
            referencePos.latitude, referencePos.longitude,
            currentPos.latitude, referencePos.longitude
        );
        const northOffset = currentPos.latitude > referencePos.latitude ? northDistance : -northDistance;

        return {
            x: eastOffset,  // East is positive X
            y: northOffset // North is positive Y
        };
    }

    /**
     * Cleanup resources
     */
    destroy() {
        this.stopAnimation();
        this.slotObserver?.disconnect();

        if (this.compassController) {
            this.compassController.destroy();
            this.compassController = null;
        }

        if (this.canvas) {
            window.removeEventListener('resize', this.handleResize);
        }

        this.canvas = null;
        this.ctx = null;
        if (this.homeInset) this.homeInset.hidden = true;
        this.insetCanvas = this.insetCtx = this.homeInset = null;
        this.isInitialized = false;

        console.log('DisplayManager destroyed');
    }
}
