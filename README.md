# Helicopter Hover Assistant

A single-page web application that shows a helicopter’s estimated position relative to a marked hover point. A phone or tablet held steady relative to the aircraft can also show the direction of recent drift, changes in speed and a climb or descent trend.

## Features

- **GPS positioning** with optional motion-sensor updates between fixes
- **Aircraft heading** entered from the aircraft instrument or set by dragging the compass. Motion sensors track subsequent turns.
- **Day/Night theme system** with automatic detection and manual toggle
- **Visual grid display** (1-meter scale, 5-meter range)
- **Concentric circles** at radii of 1, 2, 3 and 4 meters inside the 5-meter compass ring
- **Aircraft-centered display** with a house showing the direction back to the marked point
- **Heading-relative navigation** with the marked point on the nose-up compass when true heading is available
- **Cardinal direction labels** (N/S/E/W) that rotate with compass orientation
- **Offline capability** - runs as a single HTML file
- **Mobile-optimized** interface for use on tablets and smartphones
- **Scalable architecture** for future feature additions

## Requirements

- Modern web browser with GPS/geolocation support
- Mobile device with GPS capability
- Location permission granted to the application

## Installation & Build

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Build for production:**
   ```bash
   npm run build
   ```
   Serve the contents of `dist/` over HTTPS to use the app on a mobile device.

## Usage

1. Place the tablet on your thigh, screen up and rear camera facing the floor. Point the top edge roughly towards the nose and keep it steady relative to the cockpit. Turning your leg or the tablet also changes the measured heading.
2. Open the app over HTTPS and allow location and motion access. Tracking starts immediately, including in flight. Once a recent GPS fix is available, press **Mark Position** to set or replace the hover reference.
3. On the ground or in flight, open **Set up motion**, enter the current HDG from the aircraft instrument and choose **Set heading**. You can enter it before the first motion sample. You can also drag the compass until HDG matches the instrument. The display follows subsequent turns. If the instrument gives a magnetic heading or its reference is unknown, leave **Instrument shows true heading (°T)** unchecked. Select it when the instrument reads true heading to place the marked point on the main compass.
4. If stationary on the ground, you can obtain a velocity estimate from a known rest point. Under normal vibration, open **Set up motion**, enter the current indicated heading, choose **Calibrate on ground** and keep the tablet still for four seconds.
5. Hiding the app pauses the sensors. Returning resumes previously enabled sensors in flight mode with a fresh motion reference. **Set up motion** also lets you restart without calibration or turn the sensors off.

### Display Elements

- **Aircraft** stays at the center. The house represents the marked reference and moves in the direction back to it.
- **Green grid:** 1-meter scale grid extending 5 meters in each direction
- **Green circles:** Distance rings at 1m, 2m, 3m, and 4m radius
- **Compass ring:** Outer 5m circle with interactive heading selection
- **N/S/E/W labels:** Cardinal directions that rotate with selected heading
- **HDG** shows the indicated heading and follows turns detected by the tablet. If the tablet shifts on your thigh or HDG drifts, realign it with the aircraft instrument.
- **Marked point** reaches the rim at 5 m and stays there along its bearing beyond that distance. The distance and bearing below the compass continue to the actual mark. With a magnetic or unknown heading reference, a small north-up compass shows the house while the main compass shows motion relative to the nose.
- **Acceleration** is the hollow circle. Its direction gives the direction of horizontal acceleration. Its distance from center grows linearly up to 2 m/s². Above that value the circle stays at the rim and the number below continues beyond the scale.
- **Velocity** is the arrow. Above 10 m/s its tip stays at the rim and the numeric estimate continues above 10 m/s. After ground calibration the blue arrow represents estimated velocity. When starting in flight the aircraft’s initial velocity is unknown. The amber arrow shows a measured change in velocity (Δv), with the nose at the top of the display. Speed and acceleration can point in opposite directions during braking.
- **Vertical trend** uses the bar to the right of the compass with zero at the center and endpoints at ±5 m/s. The signed number below continues beyond the scale. In flight, **Vertical Δv** also indicates a change from the starting velocity. The marker disappears and the readout shows a dash when an estimate is unavailable.

GPS fixes anchor the position. With ground calibration and a known true heading, the app can also use the horizontal velocity estimate between fixes. After a loss of the sensor heading reference, set HDG from the aircraft instrument again. An IMU impulse is required to start the velocity arrow. When an airborne change in velocity no longer has recent inertial support, the arrow disappears. Standard Safari and Chrome use inertial sensors for the vertical estimate. A native host can supply barometer readings through `navigator.barometer.watchPressure` and `clearWatch`. A sustained pressure trend can establish a vertical speed even when starting during a steady climb or descent. The status shows **IMU + baro** when pressure contributes.

The app processes motion samples as the browser delivers them and uses each sample’s timestamp. The horizontal filter averages samples in blocks of about 140 ms (roughly seven block updates per second). A new velocity arrow requires a consistent acceleration across multiple blocks.

### Interactive Compass Controls

Drag anywhere on the compass until HDG matches the aircraft instrument, then release. Subsequent turns update HDG from the new value. Open **Set up motion** to enter an exact number or change whether the instrument reads true heading.

### Theme System (Day/Night Mode)

The app features a comprehensive theme system optimized for different lighting conditions:

#### Theme Toggle
- **Theme button**: Located in the control panel ( icon)
- **One-click switching**: Toggle between day and night modes instantly
- **Keyboard accessible**: Use Enter or Space key to toggle themes
- **Persistent preference**: Theme choice is saved and restored on app restart

#### Automatic Detection
- **System preference detection**: Automatically detects device's dark/light mode preference
- **Smart defaults**: Defaults to night mode for helicopter operations
- **Seamless integration**: Works with mobile browser theme-color meta tag

#### Theme Characteristics
- **Night Mode (Dark Theme)**:
  - Dark gradient backgrounds for reduced eye strain
  - High contrast green elements for visibility
  - Optimized for low-light cockpit environments
  - Default mode for helicopter operations

- **Day Mode (Light Theme)**:
  - Light backgrounds for bright daylight conditions
  - Darker text and borders for better readability
  - Maintains green accent colors for consistency
  - Ideal for outdoor daytime operations

## Architecture

The application follows a modular, event-driven architecture designed for scalability:

### Core Components

#### `HoverAssistant` (Main Controller)
- Central application coordinator
- Manages component lifecycle and communication
- Handles position calculations and updates

#### `GPSManager`
- Manages geolocation API interactions
- Handles permission requests and error states
- Provides high-precision position updates

#### `CompassController`
- Handles intuitive drag-based compass rotation
- Mouse and touch event management
- Quadrant-based rotation logic for natural interaction
- Configurable sensitivity for precise control

#### `DisplayManager`
- Canvas-based visualization rendering
- Real-time grid, circles, compass, and position display
- Heading-relative position rotation
- Responsive scaling and animation

#### `UIManager`
- User interface event handling
- Status updates and modal management
- Mobile-optimized touch interactions

#### `SettingsManager`
- Configuration management with persistence
- Validation and default value handling
- Extensible for future settings

#### `ThemeManager`
- Day/night mode switching with system detection
- Theme persistence and user preference management
- CSS custom properties for consistent theming
- Mobile browser integration with theme-color updates

### Event System

Components communicate through a clean event-driven architecture:

```javascript
// GPS events
gpsManager.addEventListener('position', handlePositionUpdate);
gpsManager.addEventListener('error', handleGPSError);

// UI events
uiManager.addEventListener('ui:mark', handleMarkPosition);
uiManager.addEventListener('ui:motion-setup', handleMotionSetup);
```

### File Structure

```
src/
├── index.js              # Application entry point
├── index.html            # HTML template
├── styles.css            # Application styles
└── core/
    ├── HoverAssistant.js     # Main controller
    ├── GPSManager.js         # GPS handling
    ├── CompassController.js  # Interactive compass controls
    ├── DisplayManager.js     # Canvas visualization
    ├── UIManager.js          # UI interactions
    ├── SettingsManager.js    # Configuration
    └── ThemeManager.js       # Theme system
```

## Configuration

The app includes comprehensive settings management for future extensibility:

### GPS Settings
- `enableHighAccuracy`: Maximum GPS precision
- `timeout`: Position request timeout
- `maximumAge`: Cache duration for positions
- The device and browser determine the interval between location fixes.

### Display Settings
- `gridSize`: Grid extent in meters
- `circleCount`: Number of distance circles (4 inner + compass ring)
- `compassSensitivity`: Drag sensitivity for heading selection
- Animation and visual preferences

### UI Settings
- **Theme selection**: Day/night mode with automatic detection
- Language preferences
- Vibration and sound options
- Screen wake lock behavior

## Browser Compatibility

GPS positioning requires geolocation permission. Motion trends also require device orientation, gyroscope rates and linear acceleration in a secure context. GPS positioning remains available when motion access is unavailable or declined.

## Security & Privacy

- **Location data:** Processed locally, never transmitted
- **Offline operation:** No network requirements after initial load
- **No tracking:** No analytics or external services
- **Local storage:** Settings saved locally on device

## Future Extensions

The modular architecture supports easy addition of new features:

- **Multiple reference points:** Support for waypoint navigation
- **Flight logging:** Position history and track recording
- **Advanced compass features:** Magnetic declination, wind correction
- **Heading presets:** Quick selection of common headings
- **Advanced settings:** Customizable display options
- **Export functionality:** Position data export capabilities
- **Multi-language support:** Internationalization framework
- **Sound alerts:** Audio feedback for position deviations

## Development

Run `npm test` locally for synthetic checks of sensor input, trend detection, position and display. Cockpit accuracy and response time require comparison with an independent reference using the intended device, mount and vibration conditions.

### Adding New Features

1. **Create new manager class** in `src/core/`
2. **Integrate with main controller** via event system
3. **Add settings** to `SettingsManager`
4. **Update UI** as needed in `UIManager`
5. **Test thoroughly** on target mobile devices

### Event-Driven Development

```javascript
// Example: Adding a new feature
class NewFeatureManager {
    constructor() {
        this.eventTarget = new EventTarget();
    }
    
    emit(event, data) {
        this.eventTarget.dispatchEvent(new CustomEvent(event, { detail: data }));
    }
    
    addEventListener(event, callback) {
        this.eventTarget.addEventListener(event, callback);
    }
}
```

## Troubleshooting

### GPS Issues
- Ensure location permissions are granted
- Check GPS signal strength
- Try refreshing the application
- Verify device GPS functionality

### Display Issues
- Check browser compatibility
- Ensure JavaScript is enabled
- Try different screen orientations
- Clear browser cache

### Performance Issues
- Close other applications using GPS
- Ensure sufficient device battery
- Check for browser updates

## License

MIT License - See LICENSE file for details

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Test thoroughly on mobile devices
5. Submit a pull request

## Support

For issues and questions:
- Check the troubleshooting section
- Review browser console for errors
- Ensure all requirements are met
- Test on different devices/browsers

## GitHub Pages Deployment

The application is deployed on GitHub Pages for easy access and testing.

### Live Demo

**Access the app:** [https://vrabczak.github.io/HoverAssistant](https://vrabczak.github.io/HoverAssistant)

### Mobile Installation

1. Open the live demo link on your mobile device
2. Grant location permissions when prompted
3. Add to Home Screen for PWA experience:
   - Chrome: Menu (⋮) → "Add to Home screen"
   - Safari: Share button → "Add to Home Screen"

### Development Setup

1. Clone the repository
2. Run `npm install` and `npm run dev` for local development.
