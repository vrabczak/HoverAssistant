# Helicopter Hover Assistant

A single-page web application that shows a helicopter’s estimated position relative to a marked hover point. A phone or tablet held steady relative to the aircraft can also show the direction of recent drift, changes in speed and a climb or descent trend.

## Features

- **GPS** for position and velocity from the browser
- **INS** for short-term motion estimates with location tracking paused
- **Hybrid** for GPS velocity combined with inertial measurements
- **Vertical speed** in ft/min with pressure input in every mode when the host exposes the barometer
- **Magnetic heading** from the device compass and gyroscope, with a manual offset shared by all three modes
- **Day/Night theme system** with automatic detection and manual toggle
- **Visual grid display** (1-meter scale, 5-meter range)
- **Horizontal speed scale** with rings at 1 and 2 m/s and a full-length arrow at 3 m/s
- **Aircraft-centered display** with a house showing the direction back to the marked point
- **Heading-relative navigation** with the marked point on the nose-up compass once magnetic heading is set
- **Cardinal direction labels** (N/S/E/W) that rotate with compass orientation
- **Offline capability** - runs as a single HTML file
- **Mobile-optimized** interface for use on tablets and smartphones
- **Scalable architecture** for future feature additions

## Requirements

- Open the app over HTTPS. GPS and Hybrid require browser geolocation and location access.
- Allow motion and orientation access for INS, Hybrid, automatic heading, acceleration and pitch compensation. GPS and pressure can still supply vertical speed without motion access.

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

1. Place the tablet on your thigh, screen up and rear camera facing the floor. Point the top edge roughly towards the nose and keep it steady relative to the cockpit.
2. The **Menu** dialog opens at startup with **GPS** selected by default. Choose a mode, tap **Start tracking** and allow the requested browser permissions.
3. Check HDG against the helicopter’s heading indicator. Drag the compass to match it, or open **☰ Menu** and enter the magnetic heading. The **−1°** and **+1°** controls adjust it in one-degree steps. Changes apply immediately.
4. Open **☰ Menu** to switch modes or change the day/night theme. During tracking, selecting a mode switches to it immediately.
5. In GPS or Hybrid, wait for a fresh location fix and press **Mark Position** to save a reference. Hiding the app pauses tracking. On return, check HDG against the aircraft instrument.

### Tracking modes

| Mode | Horizontal velocity | Vertical speed | Position reference |
|---|---|---|---|
| **GPS** | GPS velocity corrected for rotation when available | GPS and optional barometer | Tablet |
| **INS** | Short-term speed estimate from rest using motion sensors | IMU and optional barometer | Location paused |
| **Hybrid** | GPS velocity and inertial acceleration combined by a Kalman filter | GPS, IMU and optional barometer | Aircraft center of gravity (CG) when available, otherwise tablet |

**INS** calibrates automatically on entry. Hold the device still for about one second, then move. The inertial estimate fades without new motion. Calibration retries if you move during setup or the sensor stream is interrupted. INS measures the tablet without aircraft corrections. It hides the saved mark, distance and bearing and disables **Mark Position**. Switching to GPS or Hybrid resumes location tracking.

While tracking in **INS** or **Hybrid**, choose **Menu → Calibrate** to recalibrate without entering a heading. Keep the device stationary until calibration finishes. For Hybrid, calibrate on the ground under normal vibration for about four seconds.

### Mi-8 vibration and tablet movement

Hybrid and the INS test mode assume five blades and **192 rpm ±5%**. The app estimates rotor vibration at **3.04–3.36 Hz** and blade passage at **15.2–16.8 Hz**. It fits both components together using accelerometer timestamps over about two revolutions and subtracts them before calibration and velocity integration. The blade passage fit needs at least 40 samples per second. The app has no tachometer input. Rapid changes in rpm, undersampling and an unstable mount can leave residual vibration.

After a quiet interval, the app holds a new horizontal acceleration for about **one second**. If braking cancels the initial push to within 20% of the total impulse, the filter discards the pair. Otherwise it includes the first second in the velocity estimate and follows continuing acceleration and braking without another wait. The time needed to finish a sample block and refresh the display adds a small delay. A brief real maneuver can resemble a thigh movement, and a shift during sustained acceleration can still pass through.

The same check applies to vertical INS motion. Hybrid passes gentle vertical changes below 0.15 m/s² directly to the height filter. A consistent pressure change can confirm stronger vertical motion sooner.

### Aircraft heading and position

All three modes share the same heading estimate. A valid compass reading establishes magnetic north. The gyroscope tracks turns, and a complementary filter slowly corrects gyro drift using the compass while rejecting sudden magnetic spikes. GPS track never sets HDG.

Adjusting HDG sets an offset from the unadjusted magnetic estimate. For example, entering 090° when the estimate is 083° adds 7° to subsequent headings. This offset applies across all modes. With local storage available, the app reapplies it after a reload once the compass is available. Choose **Menu → Reset offset** to remove the correction.

Without a valid compass, you can set HDG manually. This temporary alignment lasts until the sensor reference resets. In GPS, the display defaults to magnetic north up when HDG is unknown.

Local magnetic interference can introduce a sustained error that the filter cannot detect. Verify HDG against the helicopter’s heading indicator after moving the tablet or changing direction.

The app uses a fixed magnetic declination of **5.5° east** at every location. If the helicopter indicates 090°M, enter 90. The compass shows 90° and the app uses 095.5° true for GPS calculations. It subtracts 5.5° from a true GPS bearing to display the magnetic bearing to the marked point.

The app models the tablet and its GPS receiver **4.0 m ahead of the CG**, on the longitudinal axis. It uses the change in rotational velocity at the tablet to correct horizontal and vertical acceleration. It also accounts for the tablet's pitch-induced height change when using a barometer. These corrections work with local heading. To correct a GPS fix to the CG, the app uses the converted true heading and the tablet orientation at the time of the fix. The distance is fixed in [AircraftGeometry.js](src/core/AircraftGeometry.js).

For a CG mark, choose **Hybrid**, verify HDG and wait for a fresh fix with valid tablet orientation before pressing **Mark Position**. Check for **CG** in the GPS status after marking. A tablet mark keeps that reference until you mark again. **CG unavailable** means the app cannot currently compare the aircraft’s CG to the saved CG mark.

### GPS and Hybrid horizontal velocity

**GPS** uses the browser’s `coords.speed` in m/s and `coords.heading` for the tablet’s track relative to true north. The compass supplies HDG independently. With the phone pointing in a fixed direction, the arrow can point forward, sideways or backward.

In **both GPS and Hybrid**, the app subtracts the rotational velocity of the tablet 4 m ahead of the center of gravity when it has HDG, orientation and rotation data at the time of the fix. The arrow and speed then refer to the CG. A turn about a stationary CG should produce no arrow. The motion status shows **CG speed** or **tablet speed** to indicate the reference for a moving fix. This is separate from the position reference used for marking.

The app checks for a stuck track against recent positions in the same reference frame. **Track from positions** means that at least four fixes over 2.5–8 seconds show consistent travel that differs from the reported velocity direction by at least 60°. Both halves of that path must agree with the reported speed after accounting for rotation. This check can take several seconds at walking speed and may be inconclusive with poor GPS accuracy. Until there is enough evidence, the arrow uses the reported track. A single position jump cannot establish a new direction.

**Hybrid** feeds the same CG velocity into a Kalman filter with horizontal acceleration from the inertial measurement unit (IMU). When the filter lacks a usable motion reference, the app falls back to the GPS estimate.

In Hybrid, a new accepted GPS velocity sets the estimate at its capture time. The app then integrates only the acceleration after that time. A change of at least 0.05 m/s in the horizontal vector, or a transition to or from zero, establishes a new reference. If GPS repeats the same value during confirmed movement, its correction weight decreases exponentially with the time since the last change (0.65 s time constant). This also applies to repeated zeros. A zero reading alone cannot establish that the aircraft is on the ground. Steady speed does not decay simply because GPS repeats it.

GPS continues to update during the one-second motion check. The app reprocesses overlapping measurements in time order when the check finishes. These settings are experimental. The browser does not report how much smoothing its velocity provider applies. Verify response time and accuracy against independent measurements on the intended device and aircraft before relying on the indication.

Both modes require fresh GPS velocity. A missing or invalid speed, a location error or a fix older than three seconds clears the speed and arrow. The arrow stays hidden at rest, when track is missing or when the filtered direction is uncertain. If rotation accounts for the tablet speed while the CG positions remain clustered and the reported track implies substantial translation, the app suppresses the conflicting velocity.

The browser chooses its location sources and provides no accuracy value for speed or track. The filter uses assumed noise levels and estimates acceleration bias on each horizontal axis. Its direction check cannot guarantee a particular accuracy. The three-second limit and filter parameters need validation on the intended device.

### Display Elements

- **Aircraft** stays at the center. The house represents the marked reference and moves in the direction back to it.
- **Grid** lines are 1 meter apart and extend 5 meters in each direction.
- **Green rings** labeled **1** and **2** mark horizontal speeds of 1 and 2 m/s.
- **Compass ring** lets you drag to adjust the heading.
- **N/S/E/W labels** show magnetic cardinal directions and rotate with the selected heading.
- **HDG (°M)** shows magnetic heading with the current offset applied.
- **Marked point** reaches the rim at 5 m and stays there along its bearing beyond that distance. The readouts below the compass show the distance and magnetic bearing to the mark. In Hybrid without an aligned heading, the app shows the house in a separate inset with magnetic north at the top.
- **Acceleration** is the hollow circle. Its direction gives the direction of horizontal acceleration. Its distance from center grows linearly up to 2 m/s². Above that value the circle stays at the rim and the number below continues beyond the scale.
- **Velocity** is the horizontal movement arrow. Its tip reaches the rim at 3 m/s in GPS, Hybrid and INS. The numeric readout continues above the scale. Velocity and acceleration can point in opposite directions during braking.
- **Vertical speed** uses the bar to the right of the compass. Each division is 100 ft/min. Bold ticks mark +200, 0, −500 and −1000 ft/min. The pointer stops at the scale limits and the signed number continues beyond them. A dash and hidden marker mean the rate is unknown.

### Vertical speed sources

The status shows which measurements contribute to vertical speed (VS). The app works internally in m/s, positive up. The display converts the estimate to whole ft/min. Display resolution does not indicate measurement accuracy.

- **baro** uses changes in pressure over about two seconds. Two consistent windows establish a rate, typically after four seconds at 5 Hz. Readings expire after 1.2 seconds. A native host can expose `navigator.barometer.watchPressure(success, error, { frequency: 200 })` and `clearWatch(id)`. Each reading supplies `val` in hPa or mbar and a millisecond `timestamp`. A phone with a pressure sensor still needs a compatible interface to make its data available to the page.
- **GPS alt** estimates a slope from at least four altitude measurements spanning three to six seconds. It weights each by `coords.altitudeAccuracy` and checks for noise and jumps. Missing, nonpositive or worse than 10 m vertical accuracy clears the history. The accuracy badge at the top reports horizontal position accuracy, which is independent of this calculation.
- **GNSS** indicates that a host supplied `coords.verticalSpeed` (positive up) and `coords.verticalSpeedAccuracy`, both in m/s, on the same fix. This optional extension takes priority over the slope when valid. Standard browser geolocation only provides horizontal `coords.speed`. Both vertical GPS sources expire after three seconds.
- **IMU** uses validated acceleration intervals to account for motion within and after the height measurements in Hybrid and INS. A calibration from rest permits a short-term inertial estimate. An airborne start needs a pressure or GPS reference to distinguish steady descent from a hover.

In **Hybrid**, `VS IMU + GPS alt` means the app uses vertical acceleration to follow changes in speed between GPS fixes. Once the initial altitude trend is reliable, a Kalman filter uses each new GPS height and its reported vertical accuracy to correct the height, speed and accelerometer bias. Gentle acceleration can change the indication before the next fix arrives.

During a GPS interruption, `VS IMU prediction` can continue for up to five seconds from the last accepted height, including the normal three-second validity period. A gap in motion data or excessive uncertainty ends prediction sooner. With only a calibration from rest and no GPS or pressure reference, Hybrid stops displaying a nonzero inertial estimate after 12 seconds without further evidence of acceleration. A dash means that the current speed is unknown.

In GPS and Hybrid, orientation allows pitch compensation at the sample time. Loss of GPS leaves a valid pressure estimate available. When two sources agree, the estimate gives more weight to the one with lower modeled uncertainty. Large disagreements without a clear winner suppress the indication. Pressure changes inside the cabin can still mimic motion. The filter thresholds require validation against an independent instrument on the intended device and aircraft.

### Day and night themes

Use the theme toggle in **☰ Menu** to switch between the light day theme and the dark night theme. The app saves your preference locally.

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
- `compassSensitivity`: Drag sensitivity for heading selection
- Animation and visual preferences

### UI Settings
- **Theme selection**: Day/night mode with automatic detection
- Language preferences
- Vibration and sound options
- Screen wake lock behavior

## Browser Compatibility

GPS positioning requires geolocation permission. The browser determines whether speed and track are available. You can use GPS tracking even if you decline motion access.

## Security & Privacy

- **Location data:** Processed locally, never transmitted
- **Offline operation:** No network requirements after initial load
- **No tracking:** No analytics or external services
- **Local storage:** Settings saved locally on device

## Future Extensions

The modular architecture supports easy addition of new features:

- **Multiple reference points:** Support for waypoint navigation
- **Flight logging:** Position history and track recording
- **Wind correction** for the compass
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
2. Choose a mode and tap **Start tracking**
3. Add to Home Screen for PWA experience:
   - Chrome: Menu (⋮) → "Add to Home screen"
   - Safari: Share button → "Add to Home Screen"

### Development Setup

1. Clone the repository
2. Run `npm install` and `npm run dev` for local development.
