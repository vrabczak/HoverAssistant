// Build first, then run: node tests/browser-smoke.cjs [path-to-Chrome-or-Edge]
// A local, isolated Chromium profile exercises the production UI with synthetic sensors.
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
        const fix = (offsetEast, accuracy, speed = 0, offsetNorth = 0) => send('Emulation.setGeolocationOverride',
            { latitude: 50 + offsetNorth / 111229, longitude: 14 + offsetEast / 71696, accuracy, speed, heading: 90 });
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
            const fraction = Math.max(-1, Math.min(1, reading.speed / 5));
            const expected = reading.zero - fraction * reading.height / 2;
            assert.ok(Math.abs(reading.position - expected) < 2 + reading.height * 0.005,
                'Rendered marker matches the signed value on the ±5 m/s scale');
            console.log('Vertical marker', Math.round(reading.position - reading.zero), 'px from zero');
        };
        const checkLayout = async (width, height) => {
            await viewport(width, height);
            await delay(150);
            const boxes = await evaluate(`(() => {
                const ids = ['mark-button','motion-setup','hover-display','trend-value','vertical-value','bearing-value',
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
            assert.ok(Math.abs(centerY(zero) - (rail.top + rail.height / 2)) <= 2,
                'Zero tick at the midpoint of the rail');
            for (const id of ['trend-value', 'vertical-value', 'bearing-value', 'acceleration-value']) {
                const readout = boxes.boxes.find(b => b.id === id);
                assert.ok(readout.y >= Math.max(canvas.y + canvas.h, gauge.y + gauge.h) - 1,
                    id + ' is below the compass and gauge');
            }
            console.log('Mobile layout', width + '×' + height, 'canvas', canvas.w, canvas.h);
        };
        await send('Runtime.enable');
        await send('Page.enable');
        await send('Browser.grantPermissions', {origin, permissions: ['geolocation']});
        await viewport(390, 844);
        await fix(0, 3, 3); // Start while GPS reports travel at constant speed.
        await send('Page.navigate', {url: origin + '/HoverAssistant/'});
        await waitFor(() => evaluate("document.querySelector('#permission-modal:not(.hidden)') !== null"), 'location dialog');
        // Simulate the iOS permission gesture contract. Inject only browser sensor
        // data; calibration, MARK, rendering and lifecycle use the application's UI.
        await evaluate(`(() => {
            window.motionPermissions = [];
            for (const api of [DeviceMotionEvent, DeviceOrientationEvent]) {
                Object.defineProperty(api,'requestPermission',{value:async () => {
                    motionPermissions.push(navigator.userActivation.isActive);
                    return navigator.userActivation.isActive ? 'granted' : 'denied';
                }});
            }
            window.accel = {x:0,y:0,z:0};
            window.fixtureYaw = 0;
            window.fixtureTimer = setInterval(() => {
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
                dispatchEvent(new DeviceOrientationEvent('deviceorientation',{alpha:fixtureYaw,beta:0,gamma:0,absolute:false}));
                dispatchEvent(new DeviceMotionEvent('devicemotion',{acceleration:{x,y,z},
                    accelerationIncludingGravity:{x,y,z:9.81+z},
                    rotationRate:{alpha:0,beta:0,gamma:yawRate},interval:20}));
            },20);
        })()`);
        await click('#grant-permission');
        await waitFor(() => evaluate('motionPermissions.length === 2'), 'initial gesture requests both sensor permissions');
        assert.deepEqual(await evaluate('motionPermissions'), [true, true]);
        await waitFor(() => evaluate("document.querySelector('#mark-button')?.disabled === false"), 'geolocation fix');
        await click('#mark-button');
        await waitFor(async () => (await text('distance-value')) === '0.0 m', 'marked position');
        const relativeLabels = async () => {
            const labels = await Promise.all(['horizontal-label','vertical-label'].map(text));
            return labels.every(label => /Δv|change|delta/i.test(label));
        };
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
            return {rgb,count,x:count?x/count:0,y:count?y/count:0,hollow,width:c.width,height:c.height,
                right:maxX+0.5-c.width/2};
        })()`);
        const velocityPaint = () => paint('trend-value');
        const accelerationPaint = () => paint('acceleration-value');
        const homeInsetVisible = () => evaluate(`document.getElementById('home-inset')
            .checkVisibility({opacityProperty:true,visibilityProperty:true})`);
        const inputHeading = async degrees => {
            await click('#motion-setup');
            await click('#calibration-heading');
            await evaluate("document.querySelector('#calibration-heading').select()");
            await send('Input.insertText', {text: String(degrees)});
        };
        const expectHeading = degrees => waitFor(async () => (await text('heading-value')) === degrees + '°',
            'tracked HDG ' + degrees + '°');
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
        const relativeArrowVisible = async () => {
            const {rgb, count} = await velocityPaint();
            return rgb[0] > rgb[1] && rgb[1] > rgb[2] && count > 4;
        };
        await waitFor(relativeLabels, 'relative velocity-change readouts after initial permission');
        assert.equal(await text('horizontal-label'), 'Uncalibrated Δv');
        assert.ok(await evaluate(`(() => {
            const label=document.querySelector('.acceleration-label');
            const symbol=getComputedStyle(label,'::before');
            return label.textContent==='Acceleration' && symbol.content!=='none' &&
                parseFloat(symbol.borderTopWidth)>0 && parseFloat(symbol.borderRadius)>0;
        })()`), 'Acceleration readout identifies the hollow ring');
        await waitFor(async () => (await text('motion-status')).includes('In flight'), 'direct in-flight startup');
        await waitFor(homeInsetVisible, 'separate north-up home indicator after marking');
        await delay(500);
        assert.equal(await text('trend-value'), '—', 'Preexisting horizontal velocity is unknown');
        assert.equal(await text('vertical-value'), '—', 'Preexisting climb rate is unknown');
        assert.equal(await relativeArrowVisible(), false);
        assert.equal((await gaugeReading()).visible, false, 'No marker before motion is available');
        await checkLayout(390, 844);
        await checkLayout(844, 390);
        await viewport(390, 844);
        await checkAccelerationRing(false);
        // The tablet can start at any yaw on the pilot's thigh. A new HDG
        // captures its current pose, including when a turn crosses north.
        await evaluate('window.fixtureYaw=41');
        await delay(150);
        await inputHeading(350);
        await click('#motion-align');
        await expectHeading(350);
        await evaluate('window.fixtureYaw=21');
        await expectHeading(10);
        await dragHeading();
        await expectHeading(20);
        await evaluate('window.fixtureYaw=36');
        await expectHeading(5);
        await inputHeading(180);
        await click('#motion-align');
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
        await waitFor(async () => parseFloat(await text('trend-value')) > 0.15 &&
            (await text('vertical-value')).startsWith('+') && await relativeArrowVisible(),
        'in-flight startup detects relative acceleration without ground calibration');
        const flightPaint = await velocityPaint();
        assert.ok(flightPaint.x > 4 && Math.abs(flightPaint.y) < 3, 'Rightward acceleration gives a rightward nose-frame arrow');
        await checkAccelerationRing(true);
        await click('#theme-toggle');
        await waitFor(async () => {
            const paint = await velocityPaint();
            return String(paint.rgb) !== String(flightPaint.rgb) && paint.rgb[0] > paint.rgb[1] &&
                paint.rgb[1] > paint.rgb[2] && paint.count > 4;
        }, 'contrasting in-flight arrow and matching readout after theme switch');
        await checkAccelerationRing(true);
        await inputHeading(90);
        await click('#motion-align');
        await waitFor(async () => !(await homeInsetVisible()) && (await paint('home')).y > 5,
            'westward home appears aft on east-facing aligned compass');
        const alignedHome = await paint('home');
        assert.ok(alignedHome.y > alignedHome.height * 0.30 && alignedHome.y < alignedHome.height / 2 - 3,
            'Off-scale home remains visible near the aft rim');
        assert.equal(await relativeArrowVisible(), true, 'Aligning magnetic heading preserves the live amber trend');
        assert.ok(await relativeLabels(), 'Heading alignment keeps the in-flight estimators');
        console.log('In-flight change:', await text('trend-value'), await text('vertical-value'));
        await evaluate('window.accel={x:0,y:0,z:0}; window.fixtureYaw=270');
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.count > 4 && arrow.y < -4 && Math.abs(arrow.x) < 3;
        }, 'turning right brings the existing earth-fixed motion up in the nose frame');
        await fix(30, 3);
        await waitFor(async () => (await text('trend-value')) === '—' &&
            (await text('vertical-value')) === '—' && !(await relativeArrowVisible()),
        'unconfirmed in-flight change expires during constant velocity', 5500);
        await checkAccelerationRing(false);
        await evaluate('window.fixtureYaw=0');
        await inputHeading(90);
        await click('#motion-form button[type=submit]');
        assert.deepEqual(await evaluate('motionPermissions'), [true, true], 'Setup reuses granted permission');
        await waitFor(async () => (await text('motion-status')).includes('Motion ready'), 'calibration completion');
        await expectHeading(90);
        await dragHeading();
        await expectHeading(100);
        await evaluate('window.fixtureYaw=350');
        await expectHeading(110);
        await inputHeading(270);
        await click('#motion-align');
        await evaluate('window.fixtureYaw=0');
        await expectHeading(260);
        assert.equal(await text('trend-value'), '—');
        assert.equal(await text('vertical-value'), '0.0 m/s');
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
        assert.equal(await text('trend-value'), '—', 'GPS alone cannot turn on the arrow');
        assert.ok(parseFloat(await text('distance-value')) < 4.8, 'A single 5 m fix does not move the house 5 m');
        await evaluate('window.accel = {x:1.6,y:0,z:1.5}');
        await waitFor(async () => parseFloat(await text('trend-value')) > 0.2 &&
            (await text('vertical-value')).startsWith('+'), 'horizontal motion and climb');
        await checkGaugeDirection(1);
        const groundPaint = await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.count > 4 && arrow.rgb[2] > arrow.rgb[0] && arrow;
        }, 'calibrated canvas arrow and text share a blue color');
        await checkAccelerationRing(true);
        console.log('Moving:', await text('trend-value'), await text('vertical-value'), 'arrow pixels:', groundPaint.count);
        await evaluate('window.accel = {x:0,y:0,z:-2.5}');
        await waitFor(async () => (await text('vertical-value')).startsWith('−'), 'descent');
        await checkGaugeDirection(-1);
        await waitFor(async () => (await gaugeReading()).speed < -5.2, 'descent beyond scale');
        await checkGaugeDirection(-1);
        await evaluate('window.accel = {x:0,y:0,z:5}');
        await waitFor(async () => (await gaugeReading()).speed > 5.2, 'climb beyond scale');
        await checkGaugeDirection(1);
        await evaluate('window.accel = {x:5,y:0,z:0}');
        await waitFor(async () => parseFloat(await text('trend-value')) >= 12, 'numeric speed beyond the 10 m/s compass scale');
        const rimArrow = await velocityPaint(), rimRing = await checkAccelerationRing(true);
        for (const [radius, symbol] of [[rimArrow.right, rimArrow], [rimRing.x, rimRing]]) {
            assert.ok(radius > symbol.width * 0.29 && radius < symbol.width / 2 - 3,
                'Overscale motion is visible near the compass rim');
        }
        // Headless tabs do not necessarily transition visibility when focus moves.
        // Deliver the DOM lifecycle signal deterministically to the live application.
        await evaluate(`Object.defineProperty(document,'hidden',{configurable:true,value:true});
            document.dispatchEvent(new Event('visibilitychange')); window.accel={x:0,y:0,z:0};`);
        await waitFor(async () => (await text('trend-value')) === '—' &&
            (await text('vertical-value')) === '—', 'suspension clearing both trends');
        assert.equal((await gaugeReading()).visible, false, 'No marker for suspended sensors');
        await evaluate("delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))");
        await waitFor(async () => (await text('gps-status')).includes('Connected'), 'resumed position tracking');
        await waitFor(relativeLabels, 'resume in flight mode after suspension');
        assert.equal(await text('trend-value'), '—');
        assert.equal(await text('vertical-value'), '—');
        assert.equal(await relativeArrowVisible(), false);
        await evaluate('window.accel={x:1,y:0,z:1}');
        await waitFor(relativeArrowVisible, 'resumed inertial detection without recalibration');
        await inputHeading(345);
        await click('#motion-form button[type=submit]');
        await waitFor(async () => (await text('motion-status')).includes('Ground calibration failed'),
            'moving tablet cannot establish rest');
        await evaluate('window.fixtureYaw=340');
        await expectHeading(5);
        await evaluate('window.accel={x:0,y:0,z:0}; window.fixtureYaw=0');
        await click('#motion-setup');
        await click('#motion-flight');
        await delay(200);
        await inputHeading(0);
        await click('#motion-align');
        await expectHeading(0);
        await delay(150);
        // A 0° magnetic nose points 5.5° east of true north.
        const seatEast = 4 * Math.sin(5.5 * Math.PI / 180), seatNorth = 4 * Math.cos(5.5 * Math.PI / 180);
        await fix(seatEast, 1, 0, seatNorth);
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
        await fix(seatNorth, 2, 0, -seatEast); // Tablet after a right quarter turn around the same CG.
        await waitFor(async () => (await text('accuracy-status')).includes('2m'), 'GPS at final seat position');
        assert.ok((await text('gps-status')).endsWith('CG'));
        assert.equal(await text('distance-value'), '0.0 m', 'a physical quarter turn preserves the marked CG');

        await evaluate('window.turnStart=null; window.fixtureYaw=0; window.accel={x:0,y:0,z:0}');
        await send('Emulation.setGeolocationOverride');
        await waitFor(async () => !(await text('gps-status')).includes('Connected'), 'unavailable GPS indoors');
        await click('#motion-setup');
        await click('#walk-test');
        await waitFor(async () => (await text('motion-status')).includes('Walk test ready'), 'walk calibration');
        assert.equal(await text('horizontal-label'), 'Walking speed');
        assert.equal(await text('trend-value'), '0.0 m/s');
        await evaluate('window.walkMotionStartedAt=performance.now(); window.accel={x:0.12,y:0,z:0}');
        const detectionTime = await waitFor(() => evaluate(`(() => {
            const acceleration = parseFloat(document.getElementById('acceleration-value').textContent);
            const speed = parseFloat(document.getElementById('trend-value').textContent);
            return acceleration >= 0.1 && speed >= 0.1 && performance.now() - walkMotionStartedAt;
        })()`), 'gentle walking acceleration and speed without GPS');
        assert.ok(detectionTime <= 1000, `walking readouts took ${Math.round(detectionTime)} ms`);
        await waitFor(async () => {
            const arrow = await velocityPaint();
            return arrow.count > 4 && arrow.rgb[2] > arrow.rgb[0];
        }, 'blue arrow at slow walking speed');
        await click('#motion-setup');
        await click('#motion-flight');
        await waitFor(relativeLabels, 'return to aircraft motion after the walk test');
        await delay(700);
        assert.equal(await text('trend-value'), '—', 'walk test sensitivity does not carry into flight mode');
        assert.deepEqual(await evaluate('motionPermissions'), [true, true], 'Resume reuses granted permission');
        assert.deepEqual(exceptions, []);
        console.log(`PASS: aircraft inertial cues, CG compensation and walking readouts without GPS in ${Math.round(detectionTime)} ms`);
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
