// Build first, then run: node tests/browser-smoke.cjs [path-to-Chrome-or-Edge]
// A local, isolated Chromium profile exercises the production UI with synthetic sensors.
// Set HOVER_SCREENSHOTS=1 to save the speed indicators under dist/.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const dist = path.resolve(__dirname, '../dist');
const CDP_TIMEOUT_MS = 5000;
const mime = { '.js': 'application/javascript', '.html': 'text/html', '.png': 'image/png',
    '.json': 'application/json', '.css': 'text/css' };

async function waitFor(read, description, timeout = 7000) {
    const end = Date.now() + timeout;
    let value;
    do {
        value = await read();
        if (value) return value;
        await delay(80);
    } while (Date.now() < end);
    throw new Error('Timed out waiting for ' + description);
}

async function browserExecutable() {
    if (process.argv[2]) return process.argv[2];
    for (const file of ['C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) {
        try { await fs.access(file); return file; } catch { /* try next browser */ }
    }
    throw new Error('Pass the path to a Chromium browser as the first argument');
}

async function run() {
    const browserPath = await browserExecutable();
    await fs.access(path.join(dist, 'index.html'));
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const name = url.pathname.replace(/^\/HoverAssistant\//, '') || 'index.html';
        const file = path.resolve(dist, name);
        if (!file.startsWith(dist + path.sep)) return res.writeHead(404).end();
        try {
            const contents = await fs.readFile(file);
            res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
            res.end(contents);
        } catch { res.writeHead(404).end(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal: AbortSignal.timeout(CDP_TIMEOUT_MS) });
    server.unref();
    const origin = 'http://127.0.0.1:' + server.address().port;
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'hover-smoke-'));
    const chrome = spawn(browserPath, ['--headless=new', '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--user-data-dir=' + profile, 'about:blank'],
    { windowsHide: true, stdio: 'ignore' });
    const closed = once(chrome, 'exit').catch(() => null);
    let ws;
    let send;
    let evaluate;
    try {
        const port = await waitFor(async () => {
            if (chrome.exitCode !== null) throw new Error('Chromium exited with ' + chrome.exitCode);
            try { return (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]; }
            catch { return false; }
        }, 'Chromium DevTools', 12000);
        const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list', {
            signal: AbortSignal.timeout(CDP_TIMEOUT_MS)
        })).json();
        ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
        await once(ws, 'open', { signal: AbortSignal.timeout(CDP_TIMEOUT_MS) });
        let nextId = 0;
        const replies = new Map(), exceptions = [];
        ws.addEventListener('close', () => {
            for (const pending of replies.values()) {
                clearTimeout(pending.timer);
                pending.reject(new Error('DevTools connection closed during ' + pending.method));
            }
            replies.clear();
        });
        ws.addEventListener('message', ({ data }) => {
            const message = JSON.parse(data);
            if (message.method === 'Runtime.exceptionThrown') {
                const error = message.params.exceptionDetails;
                exceptions.push(error.exception?.description || error.text);
            }
            const pending = replies.get(message.id);
            if (!pending) return;
            replies.delete(message.id);
            clearTimeout(pending.timer);
            if (message.error) pending.reject(new Error(message.error.message));
            else pending.resolve(message.result);
        });
        send = (method, params = {}) => new Promise((resolve, reject) => {
            if (ws.readyState !== WebSocket.OPEN) return reject(new Error('DevTools disconnected'));
            const id = ++nextId;
            const timer = setTimeout(() => {
                replies.delete(id);
                reject(new Error('DevTools timed out during ' + method));
            }, CDP_TIMEOUT_MS);
            replies.set(id, { method, timer, resolve, reject });
            ws.send(JSON.stringify({ id, method, params }));
        });
        evaluate = async expression => {
            const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
            return result.result.value;
        };
        const text = id => evaluate('document.getElementById(' + JSON.stringify(id) + ')?.textContent');
        const click = async selector => {
            const point = await evaluate(`(() => {
                const el = document.querySelector(${JSON.stringify(selector)});
                if (!el || el.disabled) return null;
                el.scrollIntoView({block:'nearest'});
                const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
                return el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
            })()`);
            assert.ok(point, 'Control is visible and can be clicked: ' + selector);
            for (const type of ['mousePressed', 'mouseReleased']) {
                await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
            }
        };
        const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride',
            { width, height, deviceScaleFactor: 1, mobile: true });
        const fix = (offsetEast, accuracy, speed, offsetNorth = 0, heading = speed > 0 ? 90 : undefined) =>
            send('Emulation.setGeolocationOverride',
                { latitude: 50 + offsetNorth / 111229, longitude: 14 + offsetEast / 71696, accuracy, speed, heading });
        const gaugeReading = () => evaluate(`(() => {
            const marker = document.getElementById('vertical-marker');
            const zero = document.getElementById('vertical-zero').getBoundingClientRect();
            const rail = document.querySelector('#vertical-gauge .vertical-rail').getBoundingClientRect();
            const rect = marker.getBoundingClientRect();
            return {zero:zero.top + zero.height / 2, position:rect.top + rect.height / 2,
                top:rail.top, height:rail.height,
                speed:parseFloat(document.getElementById('vertical-value').textContent.replace('−','-')),
                visible:rect.width > 0 && rect.height > 0 &&
                    marker.checkVisibility({opacityProperty:true,visibilityProperty:true})};
        })()`);
        const checkGaugeDirection = async (direction) => {
            const reading = await waitFor(async () => {
                const g = await gaugeReading();
                return g.visible && direction * (g.zero - g.position) > 1 && g;
            }, direction > 0 ? 'climb marker above zero' : 'descent marker below zero');
            const fraction = Math.max(0, Math.min(1, (200 - reading.speed) / 1200));
            const expected = reading.top + fraction * reading.height;
            assert.ok(Math.abs(reading.position - expected) < 2,
                'Rendered marker matches the signed value on the +200 to −1000 ft/min scale');
            console.log('Vertical marker', Math.round(reading.position - reading.zero), 'px from zero');
        };
        const checkLayout = async (width, height) => {
            await viewport(width, height);
            await delay(150);
            const boxes = await evaluate(`(() => {
                const ids = ['mark-button','menu-button','hover-display','trend-value','vertical-value','bearing-value',
                    'motion-status','distance-value','acceleration-value','vertical-gauge','vertical-zero'];
                return {width:innerWidth, scroll:document.documentElement.scrollWidth,
                    boxes: ids.map(id=>{const el=document.getElementById(id);
                        let r=el.getBoundingClientRect();
                        // The tick anchor may have zero height; measure its painted text.
                        if(id==='vertical-zero'){const range=new Range(); range.selectNodeContents(el);
                            r=range.getBoundingClientRect();}
                        return {id,x:r.x,y:r.y,w:r.width,h:r.height};})};
            })()`);
            assert.equal(boxes.width, width);
            assert.ok(boxes.scroll <= width + 1, 'No horizontal overflow');
            for (const b of boxes.boxes) {
                assert.ok(b.w > 0 && b.h > 0 && b.x >= -1 && b.x + b.w <= width + 1,
                    'Fits viewport: ' + JSON.stringify(b));
                assert.ok(b.y >= -1 && b.y + b.h <= height + 1,
                    'Fully visible vertically at ' + height + ' px: ' + JSON.stringify(b));
            }
            const canvas = boxes.boxes[2];
            assert.ok(canvas.w > 100 && canvas.h > 100, 'Canvas usable in ' + width + '×' + height);
            const [gauge, zero] = boxes.boxes.slice(-2);
            assert.ok(gauge.x >= canvas.x + canvas.w - 1, 'Vertical gauge is right of the compass');
            const centerY = b => b.y + b.h / 2;
            const rail = await gaugeReading();
            assert.ok(Math.abs(centerY(zero) - (rail.top + rail.height / 6)) <= 2,
                'Zero tick two intervals below the upper limit');
            const ticks = await evaluate(`Array.from(document.querySelectorAll('.vertical-ticks span'), el => {
                const line = getComputedStyle(el, '::before'), rect = el.getBoundingClientRect();
                return {label: el.textContent, y: rect.y + rect.height / 2,
                    visible: el.checkVisibility() && line.content !== 'none' && parseFloat(line.height) > 0};
            })`);
            assert.equal(ticks.length, 13);
            const labels = { 0: '+200', 2: '0', 7: '−500', 12: '−1000' };
            for (const [i, tick] of ticks.entries()) {
                assert.equal(tick.label, labels[i] ?? '');
                assert.ok(tick.visible && Math.abs(tick.y - rail.top - i * rail.height / 12) < 1,
                    'Tick at ' + (200 - i * 100) + ' ft/min');
            }
            for (const id of ['trend-value', 'vertical-value', 'bearing-value', 'acceleration-value']) {
                const readout = boxes.boxes.find(b => b.id === id);
                assert.ok(readout.y >= Math.max(canvas.y + canvas.h, gauge.y + gauge.h) - 1,
                    id + ' is below the compass and gauge');
            }
            console.log('Mobile layout', width + '×' + height, 'canvas', canvas.w, canvas.h);
        };
        const menuOpen = () => evaluate("document.querySelector('#menu[open]') !== null");
        const expectClosed = () => waitFor(async () => !(await menuOpen()), 'menu closed');
        const openMenu = async () => {
            await click('#menu-button');
            await waitFor(menuOpen, 'menu opened');
        };
        const closeMenu = async () => {
            await click('#menu-close');
            await expectClosed();
        };
        const expectMode = async (mode, tracking = true) => {
            assert.ok(await menuOpen(), 'Selecting a mode keeps the menu open');
            const state = await evaluate(`(() => {
                const button = id => document.getElementById(id);
                return {
                    modes: ['gps','hybrid','ins'].map(m => button('mode-' + m).getAttribute('aria-pressed')),
                    start: button('start-tracking').checkVisibility(),
                    calibrate: button('motion-calibrate').checkVisibility()
                };
            })()`);
            assert.deepEqual(state.modes, ['gps','hybrid','ins'].map(m => String(m === mode)), 'Selected ' + mode);
            assert.equal(state.start, !tracking, 'Start is only available before tracking');
            if (tracking) assert.equal(state.calibrate, mode !== 'gps', 'Calibration availability in ' + mode);
        };
        const switchMode = async mode => {
            await openMenu();
            await click('#mode-' + mode);
            await expectMode(mode);
            await closeMenu();
            assert.deepEqual(await evaluate('motionPermissions'), [true, true], 'Switching modes reuses granted access');
        };
        const checkMenuLayout = async (width, height) => {
            await viewport(width, height);
            await delay(150);
            assert.ok(await evaluate(`(() => {
                const menu = document.getElementById('menu');
                const r = menu.getBoundingClientRect();
                return menu.matches(':modal') && r.left >= -1 && r.right <= innerWidth + 1 &&
                    r.top >= -1 && r.bottom <= innerHeight + 1 && menu.scrollWidth <= menu.clientWidth + 1 &&
                    ['mode-gps','mode-hybrid','mode-ins','theme-toggle'].every(id => {
                        const button = document.getElementById(id).getBoundingClientRect();
                        return button.width > 0 && button.left >= r.left && button.right <= r.right;
                    });
            })()`), 'Menu fits ' + width + '×' + height);
        };
        const reload = async () => {
            const previous = await evaluate('performance.timeOrigin');
            await send('Page.reload');
            await waitFor(() => evaluate(`performance.timeOrigin !== ${previous} && document.querySelector('#menu[open]') !== null`)
                .catch(() => false), 'startup menu after reload');
        };
        await send('Runtime.enable');
        await send('Page.enable');
        await send('Browser.grantPermissions', {origin, permissions: ['geolocation']});
        await viewport(390, 844);
        await fix(0, 3, 3); // Start while GPS reports travel at constant speed.
        await send('Page.navigate', {url: origin + '/HoverAssistant/'});
        await waitFor(menuOpen, 'startup menu');
        assert.ok(await evaluate(`document.querySelector('.control-panel #mark-button') &&
            !document.querySelector('#menu #mark-button') && !!document.querySelector('#menu #theme-toggle')`));
        await checkMenuLayout(320, 568);
        await checkMenuLayout(844, 390);
        await checkMenuLayout(390, 844);
        // Simulate the iOS permission gesture contract. Inject only browser sensor
        // data; calibration, MARK, rendering and lifecycle use the application's UI.
        const mockSensors = allowMotion => evaluate(`(() => {
            window.motionPermissions = [];
            for (const api of [DeviceMotionEvent, DeviceOrientationEvent]) {
                Object.defineProperty(api,'requestPermission',{value:async () => {
                    motionPermissions.push(navigator.userActivation.isActive);
                    return navigator.userActivation.isActive && ${allowMotion} ? 'granted' : 'denied';
                }});
            }
            window.accel = {x:0,y:0,z:0};
            window.fixtureYaw = 0;
            window.fixtureTimer = setInterval(() => {
                // Ramp reversals through zero. An instantaneous 7.5 m/s²
                // jump invalidates the calibrated motion stream as vibration.
                const a = window.accel;
                if (a.targetZ != null) a.z += Math.max(-0.2, Math.min(0.2, a.targetZ - a.z));
                let {x,y,z} = window.accel;
                let yawRate = 0;
                if (window.turnStart != null) {
                    // A four-second quarter turn about a stationary CG. Generate
                    // acceleration at the tablet 4 m forward, with clockwise yaw.
                    const u = Math.min(1, (performance.now() - window.turnStart) / 4000);
                    const angle = 90 * u**3 * (10 - 15*u + 6*u*u);
                    const w = Math.PI / 8 * 30 * u*u * (1-u)**2;
                    const dw = Math.PI / 32 * 60 * u * (1-u) * (1-2*u);
                    window.fixtureYaw = (360-angle) % 360;
                    yawRate = -w * 180/Math.PI;
                    x += 4 * dw;
                    y -= 4 * w*w;
                }
                const orientation = new DeviceOrientationEvent('deviceorientation',
                    {alpha:fixtureYaw,beta:0,gamma:0,absolute:false});
                if (window.fixtureCompass != null) {
                    Object.defineProperties(orientation, {
                        webkitCompassHeading: {value:window.fixtureCompass},
                        webkitCompassAccuracy: {value:5}
                    });
                }
                dispatchEvent(orientation);
                dispatchEvent(new DeviceMotionEvent('devicemotion',{acceleration:{x,y,z},
                    accelerationIncludingGravity:{x,y,z:9.81+z},
                    rotationRate:{alpha:0,beta:0,gamma:yawRate},interval:20}));
            },20);
        })()`);
        const startTracking = async (allowMotion = true, mode = 'gps') => {
            await mockSensors(allowMotion);
            await expectMode('gps', false);
            if (mode !== 'gps') {
                await click('#mode-' + mode);
                await expectMode(mode, false);
            }
            assert.deepEqual(await evaluate('motionPermissions'), [], 'Choosing a mode before start requests no access');
            await click('#start-tracking');
            await expectClosed();
            if (mode !== 'ins') await waitFor(() => evaluate("document.querySelector('#mark-button')?.disabled === false"), 'geolocation fix');
            assert.deepEqual(await evaluate('motionPermissions'), [true, true], 'Startup requests the acceleration ring during the gesture');
        };
        const reloadTracking = async (allowMotion = true, mode = 'gps') => {
            await reload();
            await startTracking(allowMotion, mode);
        };
        const flightLabels = async () => (await text('horizontal-label')) === 'Horizontal speed' &&
            (await text('vertical-label')) === 'Vertical speed';
        // Count actual pixels matching the numerical readout, keeping text in
        // the compass rim out of the sample. This checks both render paths.
        const paint = (readoutId, canvasId = 'hover-display') => evaluate(`(() => {
            const c=document.getElementById(${JSON.stringify(canvasId)}), ctx=c.getContext('2d');
            const isAcceleration=${JSON.stringify(readoutId)}==='acceleration-value';
            const isHome=${JSON.stringify(readoutId)}==='home';
            const day=document.body.classList.contains('light-theme')||document.documentElement.classList.contains('light-theme');
            const rgb=isHome?(day?[56,97,0]:[178,236,146]):isAcceleration?(day?[135,39,110]:[248,165,230]):
                getComputedStyle(document.getElementById('trend-value')).color.match(/\\d+/g).map(Number);
            const data=ctx.getImageData(0,0,c.width,c.height).data;
            let count=0,x=0,y=0,minX=c.width,maxX=0,minY=c.height,maxY=0;
            const radius=Math.min(c.width,c.height)*0.5;
            for(let yy=Math.ceil(c.height/2-radius);yy<c.height/2+radius;yy++){
                for(let xx=Math.ceil(c.width/2-radius);xx<c.width/2+radius;xx++){
                    const i=4*(yy*c.width+xx);
                    if(data[i]===rgb[0]&&data[i+1]===rgb[1]&&data[i+2]===rgb[2]){
                        count++;x+=xx+0.5-c.width/2;y+=yy+0.5-c.height/2;
                        minX=Math.min(minX,xx);maxX=Math.max(maxX,xx);
                        minY=Math.min(minY,yy);maxY=Math.max(maxY,yy);
                    }
                }
            }
            const centerX=Math.floor((minX+maxX)/2),centerY=Math.floor((minY+maxY)/2);
            const i=4*(centerY*c.width+centerX);
            const hollow=data[i]!==rgb[0]||data[i+1]!==rgb[1]||data[i+2]!==rgb[2];
            // The aircraft glyph covers part of a centered ring. Measure its
            // bounding box, since the visible stroke has an uneven pixel mass.
            const dx=isAcceleration?(minX+maxX+1-c.width)/2:x/count;
            const dy=isAcceleration?(minY+maxY+1-c.height)/2:y/count;
            return {rgb,count,x:count?dx:0,y:count?dy:0,hollow,width:c.width,height:c.height,
                right:maxX+0.5-c.width/2};
        })()`);
        const velocityPaint = () => paint('trend-value');
        const accelerationPaint = () => paint('acceleration-value');
        const homeInsetVisible = () => evaluate(`document.getElementById('home-inset')
            .checkVisibility({opacityProperty:true,visibilityProperty:true})`);
        const inputHeading = async degrees => {
            await openMenu();
            await click('#calibration-heading');
            await evaluate("document.querySelector('#calibration-heading').select()");
            await send('Input.insertText', {text: String(degrees)});
            await expectHeading(Math.round(degrees) % 360);
            assert.ok(await menuOpen(), 'Typing HDG applies the correction while the menu stays open');
        };
        const expectHeading = degrees => waitFor(async () => (await text('heading-value')) === degrees + '°',
            'tracked HDG ' + degrees + '°');
        const resetHeading = async () => {
            await openMenu();
            await click('#heading-reset');
            assert.ok(await menuOpen(), 'Reset keeps the menu open');
            await closeMenu();
        };
        const absoluteHeading = degrees => evaluate(`dispatchEvent(new DeviceOrientationEvent(
            'deviceorientationabsolute',{alpha:${(360 - degrees) % 360},beta:0,gamma:0,absolute:true}))`);
        const dragHeading = async () => {
            const point = await evaluate(`(() => {
                const r = document.getElementById('hover-display').getBoundingClientRect();
                return {x:r.left+r.width/2, y:r.top+r.height/4};
            })()`);
            await send('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', clickCount:1});
            await send('Input.dispatchMouseEvent', {type:'mouseMoved', x:point.x-50, y:point.y, buttons:1});
            await send('Input.dispatchMouseEvent', {type:'mouseReleased', x:point.x-50, y:point.y, button:'left'});
        };
        const checkAccelerationRing = async moving => {
            const ring = await waitFor(async () => {
                const ring = await accelerationPaint();
                if (ring.count <= 4 || !ring.hollow || ring.rgb[0] <= ring.rgb[1] || ring.rgb[2] <= ring.rgb[1]) return false;
                const appropriatePosition = moving ? ring.x > 8 && Math.abs(ring.y) < 3 : Math.hypot(ring.x,ring.y) < 2;
                return appropriatePosition && ring;
            }, moving ? 'displaced hollow acceleration ring' : 'centered hollow acceleration ring');
            const reading = await text('acceleration-value');
            assert.ok(reading.includes('m/s²') && (moving ? parseFloat(reading) > 0.4 : parseFloat(reading) === 0),
                'Acceleration readout matches the rendered ring');
            return ring;
        };
        const velocityAbsent = async () => (await text('trend-value')) === '—' && (await velocityPaint()).count === 0;
        await startTracking();
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return (await text('trend-value')) === '3.0 m/s' && arrow.count > 4 && arrow.rgb[2] > arrow.rgb[0] &&
                arrow.right > arrow.width * 0.39 && Math.abs(arrow.y) < arrow.x * 0.2;
        }, '3 m/s GPS velocity reaches the eastern rim on the initial fix');
        if (process.env.HOVER_SCREENSHOTS === '1') {
            const { data } = await send('Page.captureScreenshot', { format: 'png' });
            await fs.writeFile(path.join(dist, 'horizontal-3.png'), Buffer.from(data, 'base64'));
        }
        assert.match(await text('motion-status'), /GPS/);
        assert.equal(await text('horizontal-label'), 'Horizontal speed');
        await checkAccelerationRing(false);
        assert.equal(await text('heading-value'), '—', 'A north-up GPS display does not imply a known aircraft heading');
        await absoluteHeading(30);
        await expectHeading(30);
        await evaluate('window.fixtureYaw=350');
        await expectHeading(40);
        await absoluteHeading(40);
        await inputHeading(80);
        await expectMode('gps');
        await click('#heading-up');
        await expectHeading(81);
        await click('#heading-down');
        await expectHeading(80);
        await closeMenu();
        await fix(0, 3, 3);
        await waitFor(async () => {
            const arrow = await velocityPaint();
            // 90° true track is 4.5° right of the 80° magnetic heading.
            return arrow.y < -4 && Math.abs(Math.atan2(arrow.x, -arrow.y) * 180 / Math.PI - 4.5) < 2;
        }, 'manual magnetic heading turns the GPS arrow toward the nose');
        await dragHeading();
        await expectHeading(90);
        await absoluteHeading(130); // One 90° compass spike with no corresponding yaw.
        await delay(150);
        assert.equal(await text('heading-value'), '90°', 'A single compass spike cannot change the manual HDG');
        // The coordinates are unchanged. Only the velocity reported by the provider changes.
        const rightwardFix = () => fix(0, 2, 4, 0, 185.5);
        await rightwardFix();
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return (await text('trend-value')) === '4.0 m/s' && arrow.x > 8 && Math.abs(arrow.y) < 2;
        }, '185.5° true track is right of a 90° magnetic nose');
        await evaluate('window.accel={x:1.6,y:0,z:0}');
        await checkAccelerationRing(true);
        await delay(500);
        assert.equal(await text('trend-value'), '4.0 m/s', 'Acceleration does not change GPS speed');
        await evaluate('window.accel={x:0,y:0,z:0}');
        await checkAccelerationRing(false);
        await switchMode('hybrid');
        await checkAccelerationRing(false);
        await expectHeading(90);
        await waitFor(async () => {
            await rightwardFix();
            return (await text('motion-status')).includes('Hybrid') &&
                (await text('trend-value')) === '4.0 m/s';
        }, 'aligned GPS and motion sensors');
        await evaluate('window.accel={x:1.6,y:0,z:0}');
        await waitFor(async () => parseFloat(await text('trend-value')) > 4.3,
            'motion updates GPS speed between fixes');
        await switchMode('gps');
        await expectHeading(90);
        await rightwardFix();
        await checkAccelerationRing(true);
        await waitFor(async () => (await text('trend-value')) === '4.0 m/s', 'GPS mode restores provider speed');
        await evaluate('window.fixtureYaw=330');
        await expectHeading(110);
        await waitFor(velocityAbsent, 'stale GPS speed and arrow clear even during sustained acceleration');
        await fix(0, 3, 0);
        await waitFor(async () => (await text('trend-value')) === '0.0 m/s' && (await velocityPaint()).count === 0,
            'stationary GPS speed without track has a numeric zero and no arrow');
        await send('Emulation.setGeolocationOverride', { latitude: 50, longitude: 14, accuracy: 3, speed: 1.2 });
        await waitFor(async () => (await text('trend-value')) === '1.2 m/s' && (await velocityPaint()).count === 0,
            'a missing GPS track leaves speed visible without inventing a direction');
        console.log('PASS: GPS speed, independent acceleration ring, manual heading and Hybrid velocity');

        // The phone points roughly east and the provider keeps reporting that
        // same track even while the user moves south and then west.
        // This Chromium build sends POSITION_UNAVAILABLE before each new
        // emulation override. Supply the uninterrupted stream via watchPosition.
        await reload();
        await evaluate(`navigator.geolocation.watchPosition = success => {
            window.walkFix = (east, north) => success({ timestamp: Date.now() - 50, coords: {
                latitude: 50 + north / 111229, longitude: 14 + east / 71696,
                accuracy: 3, speed: 1.25, heading: 95.5
            } });
            return 1;
        }; void 0`);
        await startTracking();
        await evaluate('window.fixtureCompass=40'); // Plus the saved 50° offset.
        await expectHeading(90);
        await delay(250);
        for (const mode of ['gps', 'hybrid']) {
            if (mode === 'hybrid') await switchMode(mode);
            for (let i = 0; i <= 6; i++) {
                if (i) await delay(800);
                await evaluate(`window.walkFix(${mode === 'gps' ? 0 : -i}, ${mode === 'gps' ? -i : -6})`);
            }
            await waitFor(async () => {
                const arrow = await velocityPaint();
                const status = await text('motion-status');
                return status.includes('track from positions') && (mode === 'gps'
                    ? arrow.x > 4 && Math.abs(arrow.y) < 3
                    : status.includes('Hybrid') && arrow.y > 4 && Math.abs(arrow.x) < 3);
            }, mode + ' shows actual travel despite a stuck forward track');
        }
        console.log('PASS: GPS rightward and Hybrid rearward arrows with a fixed forward track');

        // The correction from 40°M to 90°M is a saved +50° offset, independent of the next startup pose.
        await fix(0, 3, 0); // Refresh the emulated location after the separate walking stream.
        await reloadTracking();
        await evaluate('window.fixtureCompass=20');
        await expectHeading(70);
        await resetHeading();
        await expectHeading(20);
        await openMenu();
        for (const type of ['keyDown','keyUp']) {
            await send('Input.dispatchKeyEvent', {type, key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
        }
        await expectClosed();
        await openMenu();
        const backdrop = await evaluate(`(() => {
            const r = document.getElementById('menu').getBoundingClientRect();
            return [{x:1,y:1},{x:innerWidth-1,y:innerHeight-1}].find(p =>
                p.x < r.left || p.x > r.right || p.y < r.top || p.y > r.bottom);
        })()`);
        assert.ok(backdrop, 'The mobile dialog leaves a clickable backdrop');
        for (const type of ['mousePressed', 'mouseReleased']) {
            await send('Input.dispatchMouseEvent', {type, ...backdrop, button:'left', clickCount:1});
        }
        await expectClosed();

        // Denying motion access still allows manual alignment and GPS speed.
        await fix(0, 3, 3);
        await reloadTracking(false);
        await inputHeading(84.5);
        await closeMenu();
        await expectHeading(85);
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return (await text('trend-value')) === '3.0 m/s' && arrow.y < -4 && Math.abs(arrow.x) < 2;
        }, 'GPS and manual HDG remain available if motion access is denied');
        assert.equal(await text('acceleration-value'), '—');

        // Repeat without a previously set HDG.
        await fix(0, 3, 3);
        await reloadTracking(true, 'hybrid');
        await click('#mark-button');
        await waitFor(async () => (await text('distance-value')) === '0.0 m', 'marked position');
        await waitFor(flightLabels, 'horizontal and vertical speed labels');
        assert.ok(await evaluate(`(() => {
            const label=document.querySelector('.acceleration-label');
            const symbol=getComputedStyle(label,'::before');
            return label.textContent==='Acceleration' && symbol.content!=='none' &&
                parseFloat(symbol.borderTopWidth)>0 && parseFloat(symbol.borderRadius)>0;
        })()`), 'Acceleration readout identifies the hollow ring');
        await waitFor(async () => (await text('motion-status')).includes('Set HDG'), 'in-flight heading prompt');
        await waitFor(homeInsetVisible, 'separate north-up home indicator after marking');
        await delay(500);
        assert.equal(await text('trend-value'), '3.0 m/s', 'Unaligned compass can display GPS speed');
        assert.equal(await text('vertical-value'), '—', 'Preexisting climb rate is unknown');
        assert.equal((await velocityPaint()).count, 0, 'No directional arrow until HDG is set');
        assert.equal((await gaugeReading()).visible, false, 'No marker before motion is available');
        await checkLayout(390, 844);
        await checkLayout(844, 390);
        await viewport(390, 844);
        await checkAccelerationRing(false);
        await evaluate('window.fixtureCompass=35');
        await expectHeading(35);
        await waitFor(async () => !(await homeInsetVisible()), 'compass alignment restores the mark on the main display');
        await evaluate('window.fixtureCompass=null');
        // The tablet can start at any yaw on the pilot's thigh. A new HDG
        // captures its current pose, including when a turn crosses north.
        await evaluate('window.fixtureYaw=41');
        await expectHeading(354);
        await inputHeading(350);
        await closeMenu();
        await expectHeading(350);
        await evaluate('window.fixtureYaw=21');
        await expectHeading(10);
        await dragHeading();
        await expectHeading(20);
        await evaluate('window.fixtureYaw=36');
        await expectHeading(5);
        await inputHeading(180);
        await closeMenu();
        await expectHeading(180);
        await evaluate('window.fixtureYaw=46');
        await expectHeading(170);
        assert.equal(await homeInsetVisible(), false, 'A magnetic heading locates the mark on the main compass');
        assert.equal(await text('distance-value'), '0.0 m');
        await evaluate('window.fixtureYaw=0');
        await expectHeading(216);
        await fix(30, 2);
        await waitFor(async () => {
            const home = await paint('home');
            return parseFloat(await text('distance-value')) > 5 && home.x > 3 && home.y < -3;
        }, 'off-scale westward home is ahead and right on the southwest-facing compass');
        assert.equal(await text('bearing-value'), '265°', 'Westward GPS bearing uses magnetic north');
        await evaluate('window.accel={x:1.6,y:0,z:1.5}');
        await checkAccelerationRing(true);
        await delay(350); // Allow the inertial estimator to register a sustained impulse.
        assert.equal(await text('vertical-value'), '—', 'A change in velocity alone cannot establish climb rate');
        assert.equal((await gaugeReading()).visible, false, 'No marker for an unknown starting speed');
        await waitFor(velocityAbsent, 'acceleration alone cannot supply horizontal speed');
        await evaluate('window.accel={x:0,y:0,z:0}');
        await checkAccelerationRing(false);
        await fix(30, 2, 3.5, 0, 221.5);
        const flightPaint = await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.y < -4 && Math.abs(arrow.x) < 3 && arrow;
        }, 'GPS velocity points forward on a 216° magnetic heading');
        await openMenu();
        await click('#theme-toggle');
        const nightMode = await evaluate("document.getElementById('theme-toggle').getAttribute('aria-checked')");
        assert.equal(nightMode, await evaluate("String(!document.documentElement.classList.contains('light-theme'))"));
        await checkMenuLayout(390, 844);
        await closeMenu();
        await waitFor(async () => {
            const paint = await velocityPaint();
            return String(paint.rgb) !== String(flightPaint.rgb) && paint.rgb[2] > paint.rgb[0] && paint.count > 4;
        }, 'contrasting in-flight arrow and matching readout after theme switch');
        await checkAccelerationRing(false);
        await inputHeading(90);
        await closeMenu();
        await waitFor(async () => !(await homeInsetVisible()) && (await paint('home')).y > 5,
            'westward home appears aft on east-facing aligned compass');
        const alignedHome = await paint('home');
        assert.ok(alignedHome.y > alignedHome.height * 0.30 && alignedHome.y < alignedHome.height / 2 - 3,
            'Off-scale home remains visible near the aft rim');
        assert.ok(await flightLabels(), 'Heading alignment keeps the in-flight readouts');
        await fix(30, 3, 4, 0, 185.5);
        await waitFor(async () => (await velocityPaint()).x > 8, 'rightward GPS velocity after realigning HDG');
        await evaluate('window.fixtureYaw=270');
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.count > 4 && arrow.y < -4 && Math.abs(arrow.x) < 3;
        }, 'turning right brings the existing earth-fixed motion up in the nose frame');
        await fix(30, 3);
        await waitFor(async () => await velocityAbsent() && (await text('vertical-value')) === '—',
            'missing GPS speed clears velocity and climb rate remains unknown', 5500);
        await checkAccelerationRing(false);
        await evaluate('window.fixtureYaw=0');
        await expectHeading(90); // The next orientation event must precede manual alignment.
        await inputHeading(90);
        await click('#motion-calibrate');
        await expectClosed();
        assert.deepEqual(await evaluate('motionPermissions'), [true, true], 'Setup reuses granted permission');
        await waitFor(async () => (await text('motion-status')).includes('Motion ready'), 'calibration completion');
        await expectHeading(90);
        await dragHeading();
        await expectHeading(100);
        await evaluate('window.fixtureYaw=350');
        await expectHeading(110);
        await inputHeading(270);
        await closeMenu();
        await evaluate('window.fixtureYaw=0');
        await expectHeading(260);
        assert.equal(await text('trend-value'), '—');
        assert.equal(await text('vertical-value'), '0 ft/min');
        const restingGauge = await gaugeReading();
        assert.ok(restingGauge.visible && Math.abs(restingGauge.position - restingGauge.zero) < 1,
            'Calibrated stationary marker lies on zero');
        await checkAccelerationRing(false);
        console.log('Stationary after calibration:', await text('motion-status'));
        await fix(30, 4);
        await waitFor(async () => (await text('accuracy-status'))?.includes('4m'), 'fresh stationary GPS fix');
        await click('#mark-button');
        await waitFor(async () => (await text('distance-value')) === '0.0 m', 'fresh ground reference');
        await fix(35, 5);
        await waitFor(async () => (await text('accuracy-status'))?.includes('5m'), 'five-metre GPS change');
        assert.equal(await text('trend-value'), '—', 'A change in coordinates cannot turn on the arrow');
        assert.ok(parseFloat(await text('distance-value')) < 4.8, 'A single 5 m fix does not move the house 5 m');
        await evaluate('window.accel = {x:1.6,y:0,z:1.5}');
        await waitFor(async () => (await text('vertical-value')).startsWith('+'), 'climb');
        await checkGaugeDirection(1);
        await checkAccelerationRing(true);
        assert.ok(await velocityAbsent(), 'Ground calibration cannot replace missing GPS velocity');
        await fix(35, 5, 2.5);
        const groundPaint = await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.count > 4 && arrow.rgb[2] > arrow.rgb[0] && arrow;
        }, 'calibrated canvas arrow and text share a blue color');
        console.log('Moving:', await text('trend-value'), await text('vertical-value'), 'arrow pixels:', groundPaint.count);
        await evaluate('window.accel.x = 0; window.accel.targetZ = -2.5');
        await waitFor(async () => (await text('vertical-value')).startsWith('−'), 'descent');
        await checkGaugeDirection(-1);
        await waitFor(async () => (await gaugeReading()).speed < -1000, 'descent beyond scale');
        await checkGaugeDirection(-1);
        await evaluate('window.accel.targetZ = 5');
        await waitFor(async () => (await gaugeReading()).speed > 200, 'climb beyond scale');
        await checkGaugeDirection(1);
        await waitFor(velocityAbsent, 'Hybrid velocity clears when GPS speed is stale');
        await fix(35, 5, 14, 0, 355.5); // HDG 260° M + 5.5° declination + 90° right.
        await evaluate('window.accel = {x:5,y:0,z:0}');
        await waitFor(async () => parseFloat(await text('trend-value')) >= 12, 'numeric speed beyond the 3 m/s compass scale');
        const rimArrow = await velocityPaint(), rimRing = await checkAccelerationRing(true);
        for (const [radius, symbol] of [[rimArrow.right, rimArrow], [rimRing.x, rimRing]]) {
            assert.ok(radius > symbol.width * 0.29 && radius < symbol.width / 2 - 3,
                'Overscale motion is visible near the compass rim');
        }
        // Headless tabs do not necessarily transition visibility when focus moves.
        // Deliver the DOM lifecycle signal deterministically to the live application.
        const hidePage = () => evaluate(`Object.defineProperty(document,'hidden',{configurable:true,value:true});
            document.dispatchEvent(new Event('visibilitychange')); window.accel={x:0,y:0,z:0};`);
        const showPage = () => evaluate("delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))");
        await hidePage();
        await waitFor(async () => (await text('trend-value')) === '—' &&
            (await text('vertical-value')) === '—', 'suspension clearing both trends');
        assert.equal((await gaugeReading()).visible, false, 'No marker for suspended sensors');
        await fix(35, 5);
        await showPage();
        await waitFor(async () => (await text('gps-status')).includes('Connected'), 'resumed position tracking');
        await waitFor(flightLabels, 'resume in flight mode after suspension');
        assert.equal(await text('trend-value'), '—');
        assert.equal(await text('vertical-value'), '—');
        assert.equal((await velocityPaint()).count, 0);
        await evaluate('window.accel={x:1,y:0,z:1}');
        await checkAccelerationRing(true);
        assert.ok(await velocityAbsent(), 'Resume requires a fresh GPS speed');
        await inputHeading(345);
        await click('#motion-calibrate');
        await expectClosed();
        await waitFor(async () => (await text('motion-status')).includes('Ground calibration failed'),
            'moving tablet cannot establish rest');
        await evaluate('window.fixtureYaw=340');
        await expectHeading(5);
        await evaluate('window.accel={x:0,y:0,z:0}; window.fixtureYaw=0');
        await checkAccelerationRing(false);
        await inputHeading(0);
        await closeMenu();
        await expectHeading(0);
        await delay(150);
        // A 0° magnetic nose points 5.5° east of true north.
        const seatEast = 4 * Math.sin(5.5 * Math.PI / 180), seatNorth = 4 * Math.cos(5.5 * Math.PI / 180);
        await fix(seatEast, 1, undefined, seatNorth);
        await waitFor(async () => (await text('accuracy-status')).includes('1m'), 'GPS at initial seat position');
        await click('#mark-button');
        await waitFor(async () => (await text('gps-status')).endsWith('CG') && (await text('distance-value')) === '0.0 m',
            'mark belongs to the center of gravity');
        await evaluate('window.turnStart=performance.now()');
        for (const target of [20, 45, 70]) {
            await waitFor(async () => parseInt(await text('heading-value'),10) >= target, 'physical yaw turn');
            assert.equal(parseFloat(await text('acceleration-value')), 0, 'pure yaw has zero indicated CG acceleration');
            assert.equal(await text('trend-value'), '—', 'pure yaw does not start a CG velocity arrow');
        }
        await expectHeading(90);
        await delay(250);
        await fix(seatNorth, 2, undefined, -seatEast); // Tablet after a right quarter turn around the same CG.
        await waitFor(async () => (await text('accuracy-status')).includes('2m'), 'GPS at final seat position');
        assert.ok((await text('gps-status')).endsWith('CG'));
        assert.equal(await text('distance-value'), '0.0 m', 'a physical quarter turn preserves the marked CG');

        // Start with a working location watch and enough motion to prevent initial calibration.
        await evaluate(`window.turnStart=null; window.fixtureYaw=0; window.accel={x:1.6,y:0,z:0};
            window.locationCalls=[];
            for (const method of ['getCurrentPosition','watchPosition','clearWatch']) {
                const original = navigator.geolocation[method].bind(navigator.geolocation);
                navigator.geolocation[method] = (...args) => { locationCalls.push(method); return original(...args); };
            }`);
        const insReady = () => waitFor(async () => (await text('motion-status')).includes('INS ready'),
            'INS calibration completion');
        const checkINS = async () => {
            await insReady();
            assert.equal(await text('horizontal-label'), 'INS speed');
            assert.equal(await text('trend-value'), '0.0 m/s');
            assert.deepEqual(await evaluate('locationCalls'), ['clearWatch'], 'No location requests in INS');
            assert.match(await text('gps-status'), /Paused/);
            assert.ok(await evaluate("document.getElementById('mark-button').disabled"));
            assert.equal(await text('distance-value'), '--');
            assert.equal(await text('bearing-value'), '--');
            assert.equal(await homeInsetVisible(), false);
        };
        await expectHeading(0);
        await openMenu();
        await click('#mode-ins');
        await expectMode('ins');
        await waitFor(() => evaluate("locationCalls.includes('clearWatch')"), 'switching to INS pauses GPS immediately');
        assert.ok(await menuOpen(), 'The menu remains open during the mode change');
        await expectHeading(0);
        // Clear the temporary manual alignment before introducing magnetic north.
        await click('#heading-reset');
        await closeMenu();
        await evaluate('window.fixtureCompass=123');
        await fix(100, 8, 8);
        await delay(400);
        await evaluate('window.accel={x:0,y:0,z:0}');
        await checkINS();
        await expectHeading(123);
        await evaluate('window.fixtureCompass=null');
        await hidePage();
        await showPage();
        await checkINS();
        await inputHeading(350);
        await closeMenu();
        await expectHeading(350);
        // A compass arriving after a manual alignment must not overwrite the pilot's offset.
        await absoluteHeading(143);
        await evaluate('window.fixtureYaw=340');
        await expectHeading(10);
        await evaluate('window.fixtureYaw=0');
        await expectHeading(350);
        assert.deepEqual(await evaluate('locationCalls'), ['clearWatch'], 'INS heading changes keep GPS paused');
        await send('Emulation.setGeolocationOverride');
        await evaluate('window.insMotionStartedAt=performance.now(); window.accel={x:0.12,y:0,z:0}');
        const detectionTime = await waitFor(() => evaluate(`(() => {
            const acceleration = parseFloat(document.getElementById('acceleration-value').textContent);
            const speed = parseFloat(document.getElementById('trend-value').textContent);
            return acceleration >= 0.1 && speed >= 0.1 && performance.now() - insMotionStartedAt;
        })()`), 'gentle walking acceleration and speed without GPS');
        assert.ok(detectionTime >= 1000 && detectionTime < 1800,
            `expected a confirmed INS start in the second second, took ${Math.round(detectionTime)} ms`);
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.count > 4 && arrow.rgb[2] > arrow.rgb[0];
        }, 'blue arrow at slow walking speed');
        await dragHeading();
        await expectHeading(0);
        await fix(150, 6);
        await switchMode('hybrid');
        await waitFor(flightLabels, 'return to Hybrid after INS');
        await waitFor(async () => (await text('accuracy-status')).includes('6m') &&
            await evaluate("!document.getElementById('mark-button').disabled"), 'Hybrid resumes location tracking');
        await delay(700);
        assert.equal(await text('trend-value'), '—', 'INS speed does not carry into Hybrid');
        assert.deepEqual(await evaluate('motionPermissions'), [true, true], 'Resume reuses granted permission');
        assert.deepEqual(exceptions, []);
        console.log(`PASS: Hybrid, CG compensation and INS readouts without GPS in ${Math.round(detectionTime)} ms`);

        // Supply surveyed heights through the browser's position callback.
        // Some Chromium builds omit altitudeAccuracy from emulated fixes.
        await reload();
        await evaluate(`navigator.geolocation.watchPosition = success => {
            window.levelFix = () => success({ timestamp: Date.now(), coords: {
                latitude: 50, longitude: 14, accuracy: 3, speed: 0, heading: null,
                altitude: 300, altitudeAccuracy: 1
            } });
            return 1;
        }; void 0`);
        await startTracking(true, 'hybrid');
        let lastLevelFix;
        for (let i = 0; i < 13; i++) {
            await delay(i ? 1000 : 400);
            lastLevelFix = Date.now();
            await evaluate('window.levelFix()');
        }
        await waitFor(async () => (await text('motion-status')).includes('VS IMU + GPS alt') &&
            (await text('vertical-value')) === '0 ft/min', 'Hybrid hover with GPS height and IMU');
        // One second at −0.10 m/s² gives roughly −20 ft/min. No further GPS fixes.
        await evaluate('window.accel.z=-0.10; setTimeout(() => { window.accel.z=0; }, 1000)');
        await waitFor(async () => (await gaugeReading()).speed <= -8, 'gentle descent from IMU', 1800);
        await checkGaugeDirection(-1);
        await waitFor(async () => (await text('motion-status')).includes('VS IMU prediction') &&
            Math.abs((await gaugeReading()).speed + 20) < 8, 'brief descent prediction after GPS expiry');
        await waitFor(async () => (await text('vertical-value')) === '—' && !(await gaugeReading()).visible,
            'vertical prediction expires during extended GPS loss');
        assert.ok(Date.now() - lastLevelFix >= 4900, 'Prediction bridges the short gap after the last good fix');
        console.log('PASS: Hybrid GPS height, gentle descent and bounded IMU prediction');

        // Start in a steady descent. The phone's accelerometer sees no vertical
        // impulse and geolocation supplies no altitude. Only the pressure changes.
        await fix(0, 3, 0);
        await reload();
        await evaluate(`Object.defineProperty(navigator, 'barometer', { value: {
            watchPressure(success) {
                const start = performance.now();
                return window.pressureTimer = setInterval(() => {
                    const timestamp = performance.now();
                    const height = -2.54 * (timestamp - start) / 1000;
                    success({ val: 1000 * Math.exp(-height / 8430), timestamp, unit: 'hPa' });
                }, 200);
            },
            clearWatch(id) { clearInterval(id); }
        } }); void 0`);
        await startTracking();
        await evaluate('window.fixtureCompass=0');
        const steadyDescent = async () => {
            const g = await gaugeReading();
            return g.visible && Math.abs(g.speed + 500) <= 10;
        };
        await waitFor(steadyDescent, 'pressure-derived −500 ft/min descent');
        assert.match(await text('vertical-value'), /^−\d+ ft\/min$/);
        assert.match(await text('motion-status'), /VS baro/);
        for (const [width, height] of [[390, 844], [844, 390]]) {
            await fix(0, 3, 0);
            await checkLayout(width, height);
            await waitFor(steadyDescent, 'descent after resize');
            await checkGaugeDirection(-1);
            if (process.env.HOVER_SCREENSHOTS === '1') {
                const { data } = await send('Page.captureScreenshot', { format: 'png' });
                await fs.writeFile(path.join(dist, 'vertical-' + width + '.png'), Buffer.from(data, 'base64'));
            }
        }
        await evaluate('clearInterval(window.pressureTimer)');
        await waitFor(async () => (await text('vertical-value')) === '—' && !(await gaugeReading()).visible,
            'stale pressure clears the vertical speed and marker');
        await viewport(390, 844);
        await switchMode('ins');
        await waitFor(steadyDescent, 'pressure-derived descent with GPS paused');
        assert.match(await text('motion-status'), /IMU \+ baro/);
        assert.match(await text('gps-status'), /Paused/);
        await evaluate('clearInterval(window.pressureTimer)');
        await waitFor(async () => (await text('vertical-value')) === '—' && !(await gaugeReading()).visible,
            'INS does not substitute zero for a lost descent reference');
        await switchMode('hybrid');
        await waitFor(steadyDescent, 'pressure-derived descent in Hybrid');
        assert.match(await text('motion-status'), /VS IMU \+ baro/);
        console.log('PASS: Barometric descent in GPS, INS and Hybrid, asymmetric scale and pressure timeout');

        // INS starts even on a device with no geolocation API. Only the heading correction persists.
        await send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete Navigator.prototype.geolocation;' });
        await reloadTracking(true, 'ins');
        assert.equal(await evaluate("'geolocation' in navigator"), false);
        await insReady();
        assert.equal(await text('horizontal-label'), 'INS speed');
        await openMenu();
        await expectMode('ins');
        await click('#motion-calibrate');
        await expectClosed();
        await waitFor(async () => (await text('motion-status')).toLowerCase().includes('calibrat'),
            'INS recalibration starts without a heading');
        await insReady();
        await reload();
        await expectMode('gps', false);
        assert.equal(await evaluate("document.getElementById('theme-toggle').getAttribute('aria-checked')"), nightMode);
        assert.deepEqual(exceptions, []);
        console.log('PASS: INS startup and recalibration without geolocation, GPS selected on reload');

        await click('#calibration-heading');
        await send('Input.insertText', {text:'360'});
        await expectHeading(0);
        await click('#heading-down');
        await expectHeading(359);
        await click('#heading-up');
        await expectHeading(0);
        await click('#calibration-heading');
        await evaluate("document.querySelector('#calibration-heading').select()");
        await send('Input.insertText', {text:'365'});
        assert.equal(await text('heading-value'), '0°', 'Out-of-range input leaves the last valid heading unchanged');
        await startTracking(true, 'ins');
        await insReady();
        await expectHeading(0);
        await evaluate('window.fixtureCompass=80');
        await delay(250);
        await expectHeading(0);
        await openMenu();
        assert.equal(await text('heading-offset'), 'Offset -80°');
        assert.deepEqual(exceptions, []);
        console.log('PASS: startup HDG, input validation, north crossing and saved display theme');
    } catch (error) {
        if (evaluate && ws?.readyState === WebSocket.OPEN) {
            console.error('Page state:', await evaluate("document.body.innerText.slice(0,1000)").catch(() => 'unavailable'));
        }
        throw error;
    } finally {
        if (send && ws.readyState === WebSocket.OPEN) {
            send('Browser.close').catch(() => {});
            await Promise.race([closed, delay(1200)]);
        }
        ws?.close();
        if (chrome.exitCode === null) chrome.kill();
        await Promise.race([closed, delay(1200)]);
        chrome.unref();
        server.close();
        server.closeAllConnections();
        // Remove only the new, private profile created by this invocation.
        if (path.dirname(profile) === path.resolve(os.tmpdir()) && path.basename(profile).startsWith('hover-smoke-')) {
            await fs.rm(profile, {recursive:true, force:true, maxRetries:3, retryDelay:150});
        }
    }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
