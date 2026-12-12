import assert from 'node:assert/strict';
import test from 'node:test';
import { DisplayManager } from '../src/core/DisplayManager.js';
import { fromLocalMeters } from '../src/core/LocalPosition.js';

function createScene() {
    const calls = [];
    const ctx = new Proxy({}, {
        get(target, key) {
            if (key === 'stroke' || key === 'fill') {
                return () => calls.push([key, key === 'stroke' ? target.strokeStyle : target.fillStyle]);
            }
            return key in target ? target[key] : (...args) => calls.push([key, ...args]);
        }
    });
    const display = new DisplayManager();
    const canvas = new EventTarget();
    Object.assign(canvas, {
        width: 400, height: 400, style: {}, getContext: () => ctx,
        parentElement: { getBoundingClientRect: () => ({ width: 400, height: 400 }) },
        getBoundingClientRect: () => ({ top: 0, left: 0 })
    });
    display.canvas = canvas;
    display.ctx = ctx;
    display.setupCanvas();
    return { display, canvas, calls };
}

function trend(east, north) {
    return { active: true, quality: 'good', east, north, speed: Math.hypot(east, north) };
}

function near(actual, expected) {
    assert.ok(Math.abs(actual - expected) < 1e-8, `Expected ${expected}, received ${actual}`);
}

const declination = 5.5 * Math.PI / 180;

function glyphRange(radius) {
    return radius - Math.max(4, Math.min(8, radius * 0.045)) - 4;
}

function homeCenter(calls, radius, light = false) {
    const stroke = calls.findIndex(([fn, c]) => fn === 'stroke' && c === (light ? '#386100' : '#b2ec92'));
    if (stroke === -1) return null;
    const path = calls.slice(0, stroke);
    const roof = path.slice(path.findLastIndex(([fn]) => fn === 'beginPath')).find(([fn]) => fn === 'moveTo');
    return [roof[1], roof[2] + Math.min(15, Math.max(7.5, 0.09 * radius))];
}

test('aircraft stays centered; the marked home moves opposite the aircraft, with or without IMU', () => {
    const { display, calls } = createScene();
    const positions = [
        ['N', 0, 1, { latitude: 0.00001, longitude: 0 }],
        ['E', 1, 0, { latitude: 0, longitude: 0.00001 }],
        ['S', 0, -1, { latitude: -0.00001, longitude: 0 }],
        ['W', -1, 0, { latitude: 0, longitude: -0.00001 }]
    ];
    const screenDirections = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    for (let h = 0; h < 4; h++) {
        display.selectedHeading = h * 90;
        for (const [i, [label, east, north, position]] of positions.entries()) {
            const [dx, dy] = screenDirections[(i - h + 4) % 4];
            const gx = dx * Math.cos(declination) + dy * Math.sin(declination);
            const gy = -dx * Math.sin(declination) + dy * Math.cos(declination);
            display.updatePosition({ latitude: 0, longitude: 0 }, position);
            display.setMotionTrend(null);
            calls.length = 0;
            display.draw();
            const [, , labelX, labelY] = calls.find(([fn, text]) => fn === 'fillText' && text === label);
            near((labelX - 200) / (display.compassRadius + 12), dx);
            near((labelY - 200) / (display.compassRadius + 12), dy);
            const [houseX, houseY] = homeCenter(calls, display.compassRadius);
            const radius = Math.hypot(houseX - 200, houseY - 200);
            near((houseX - 200) / radius, -gx);
            near((houseY - 200) / radius, -gy);
            near(calls.find(([fn]) => fn === 'ellipse')[1], 200);
            display.setMotionTrend({ ...trend(east, north), acceleration: { east, north } });
            calls.length = 0;
            display.draw();
            assert.deepEqual(calls.find(([fn]) => fn === 'translate'), ['translate', 200, 200]);
            assert.equal(calls.filter(([fn]) => fn === 'arc').length, 4); // two speed rings, compass and acceleration
            assert.deepEqual(homeCenter(calls, display.compassRadius), [houseX, houseY]);
            const [, ringX, ringY] = calls.filter(([fn]) => fn === 'arc').at(-1);
            near((ringX - 200) / (glyphRange(display.compassRadius) / 2), gx);
            near((ringY - 200) / (glyphRange(display.compassRadius) / 2), gy);
            const [, angle] = calls.find(([fn]) => fn === 'rotate');
            near(Math.cos(angle), gx);
            near(Math.sin(angle), gy);
        }
    }
});

test('rings labelled 1 and 2 mark the arrow length in m/s, with full scale at 3 m/s', () => {
    const { display, calls } = createScene();
    display.updatePosition({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.00001 });
    const fullScale = display.compassRadius - 3;
    for (const speed of [0, 0.5, 1, 1.5, 2, 3, 5]) {
        display.setMotionTrend(trend(0, speed));
        calls.length = 0;
        display.draw();
        const rings = calls.filter(([fn]) => fn === 'arc');
        assert.equal(rings.length, 3);
        const labels = calls.filter(([fn, label]) => fn === 'fillText' && /^\d/.test(label));
        assert.deepEqual(labels.map(([, label]) => label), ['1', '2']);
        for (const [i, [, label, x, y]] of labels.entries()) {
            const [, cx, cy, radius] = rings[i];
            near(radius, fullScale * Number(label) / 3);
            near(Math.hypot(x - cx, y - cy), radius);
        }
        const rotation = calls.findIndex(([fn]) => fn === 'rotate');
        if (speed === 0) {
            assert.equal(rotation, -1);
            continue;
        }
        near(calls[rotation][1], -Math.PI / 2 - declination);
        const path = calls.slice(rotation, calls.findIndex(([fn], i) => i > rotation && fn === 'closePath'));
        const tip = Math.max(...path.filter(([fn]) => fn === 'lineTo').map(([, x]) => x));
        near(tip, fullScale * Math.min(speed / 3, 1));
    }
});

test('the arrow stays centered before a mark and while home is off scale', () => {
    const { display, calls } = createScene();
    display.setMotionTrend(trend(5, 0));
    const drawOrigin = () => {
        calls.length = 0;
        display.draw();
        return calls.find(([fn]) => fn === 'translate');
    };
    assert.deepEqual(drawOrigin(), ['translate', 200, 200]);
    display.updatePosition({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.0002 });
    assert.deepEqual(drawOrigin(), ['translate', 200, 200]);
    display.updatePosition({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.000032 });
    assert.deepEqual(drawOrigin(), ['translate', 200, 200]);
});

test('an inactive, unreliable, invalid or zero velocity clears the arrow immediately', () => {
    const { display, calls } = createScene();
    const good = trend(1, 0);
    for (const state of [null, { ...good, active: false }, { ...good, quality: 'poor' },
        { ...good, east: NaN }, { ...good, north: Infinity }, { ...good, speed: null }, trend(0, 0)]) {
        display.setMotionTrend(good);
        display.setMotionTrend(state);
        calls.length = 0;
        display.draw();
        assert.ok(!calls.some(([fn]) => fn === 'rotate'));
    }
});

test('acceleration is hollow, linear through 2 m/s², clipped beyond, and visible without known speed', () => {
    const { display, calls } = createScene();
    for (const [east, factor] of [[0, 0], [1, 0.5], [2, 1], [5, 1]]) {
        display.setMotionTrend({ quality: 'good', observed: false, active: false, acceleration: { east, north: 0 } });
        calls.length = 0;
        display.draw();
        const index = calls.findLastIndex(([fn]) => fn === 'arc');
        near(calls[index][1], 200 + factor * glyphRange(display.compassRadius) * Math.cos(declination));
        near(calls[index][2], 200 - factor * glyphRange(display.compassRadius) * Math.sin(declination));
        const ring = calls.slice(index, calls.findIndex(([fn], i) => i > index && fn === 'beginPath'));
        assert.ok(!ring.some(([fn]) => fn === 'fill'));
        assert.ok(ring.some(([fn, color]) => fn === 'stroke' && color === '#f8a5e6'));
        assert.ok(!calls.some(([fn]) => fn === 'rotate'));
    }
    display.setMotionTrend({ quality: 'stale', acceleration: { east: 1, north: 0 } });
    assert.equal(display.motionTrend, null);
});

test('airborne compass keeps the nose up, omits GPS, and distinguishes relative from calibrated speed in each theme', () => {
    const { display, calls } = createScene();
    const heading = {};
    let light = false;
    globalThis.document = {
        getElementById: () => heading, documentElement: { classList: { contains: () => light } }
    };
    try {
        display.setSelectedHeading(217);
        display.updatePosition({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.00001 });
        const motion = { ...trend(2, 0), observed: true, acceleration: { east: 0, north: 1 } };
        for (const daytime of [false, true]) {
            light = daytime;
            display.updateThemeColors();
            display.setInFlightFrame(true, 90);
            assert.equal(heading.textContent, '—');
            display.setMotionTrend({ ...motion, relative: true });
            calls.length = 0;
            display.draw();
            const [, , fx, fy] = calls.find(([fn, s]) => fn === 'fillText' && s === 'F');
            near(fx, 200);
            assert.ok(fy < 200);
            assert.ok(!calls.some(([fn, s]) => fn === 'fillText' && s === 'N'));
            near(calls.find(([fn]) => fn === 'rotate')[1], -Math.PI / 2);
            const [, rx, ry] = calls.filter(([fn]) => fn === 'arc').at(-1);
            near(rx, 200 - glyphRange(display.compassRadius) / 2);
            near(ry, 200);
            assert.equal(calls.filter(([fn]) => fn === 'arc').length, 4);
            assert.deepEqual(calls.filter(([fn]) => fn === 'fillText').map(([, label]) => label),
                ['1', '2', 'F', 'R', 'A', 'L']);
            assert.ok(calls.some(([fn, c]) => fn === 'fill' && c === (light ? '#884600' : '#ffb84d')));
            assert.ok(calls.some(([fn, c]) => fn === 'stroke' && c === (light ? '#87276e' : '#f8a5e6')));
            display.setInFlightFrame(true, null);
            calls.length = 0;
            display.draw();
            assert.ok(!calls.some(([fn]) => fn === 'rotate'));
            assert.equal(calls.filter(([fn]) => fn === 'arc').length, 3);
            display.setInFlightFrame(false);
            assert.equal(heading.textContent, '217°');
            display.setMotionTrend(motion);
            calls.length = 0;
            display.draw();
            assert.ok(calls.some(([fn, c]) => fn === 'fill' && c === (light ? '#005b80' : '#78eaff')));
        }
    } finally {
        delete globalThis.document;
    }
});

test('resize keeps one compass drag handler and destroy removes all input and resize listeners', async () => {
    const { display, canvas } = createScene();
    const uiWindow = new EventTarget();
    globalThis.document = {
        getElementById: id => id === 'hover-display' ? canvas : null,
        documentElement: { classList: { contains: () => false } }
    };
    globalThis.window = uiWindow;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    let slotChange, disconnected = false;
    globalThis.ResizeObserver = class {
        constructor(callback) { slotChange = callback; }
        observe(node) { assert.equal(node, canvas.parentElement); }
        disconnect() { disconnected = true; }
    };
    let resizeCalls = 0;
    const resize = display.handleResize;
    display.handleResize = () => {
        resizeCalls++;
        resize();
    };
    let layouts = 0;
    let slotHeight = 400;
    canvas.parentElement.getBoundingClientRect = () => {
        layouts++;
        return { width: 400, height: slotHeight };
    };
    function mouse(type, x, y) {
        canvas.dispatchEvent(Object.assign(new Event(type), { clientX: x, clientY: y }));
    }
    try {
        await display.init();
        uiWindow.dispatchEvent(new Event('resize'));
        uiWindow.dispatchEvent(new Event('resize'));
        assert.equal(layouts, 3);
        mouse('mousedown', 200, 100);
        mouse('mousemove', 210, 100);
        mouse('mouseup', 210, 100);
        assert.equal(display.getSelectedHeading(), 358);
        slotHeight = 215;
        slotChange();
        assert.deepEqual([canvas.width, canvas.height], [215, 215]);
        display.destroy();
        mouse('mousedown', 200, 100);
        mouse('mousemove', 210, 100);
        uiWindow.dispatchEvent(new Event('resize'));
        assert.equal(display.getSelectedHeading(), 358);
        assert.equal(layouts, 4);
        assert.equal(resizeCalls, 3);
        assert.equal(disconnected, true);
    } finally {
        delete globalThis.requestAnimationFrame;
        delete globalThis.ResizeObserver;
        delete globalThis.cancelAnimationFrame;
        delete globalThis.window;
        delete globalThis.document;
    }
});

test('drag aligns from the displayed heading across north and holds its preview through sensor updates', async () => {
    const { display, canvas } = createScene();
    const headingElement = {};
    globalThis.document = {
        getElementById: id => id === 'hover-display' ? canvas : id === 'heading-value' ? headingElement : null,
        documentElement: { classList: { contains: () => false } }
    };
    globalThis.window = new EventTarget();
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    const selections = [];
    display.onManualHeadingChange = chosen => selections.push(chosen);
    const mouse = (type, x) => canvas.dispatchEvent(Object.assign(new Event(type), { clientX: x, clientY: 100 }));
    const touch = (type, x) => canvas.dispatchEvent(Object.assign(new Event(type), {
        touches: x == null ? [] : [{ clientX: x, clientY: 100 }]
    }));
    try {
        await display.init();
        display.setInFlightFrame(true, 38, 358);
        mouse('mousedown', 200);
        mouse('mousemove', 180);
        assert.equal(headingElement.textContent, '2°');
        display.setInFlightFrame(true, 40, 0);
        assert.equal(headingElement.textContent, '2°');
        near(display.mapHeading, 7.5); // Drag preview at 2°M controls the GPS overlay.
        mouse('mousemove', 160);
        assert.equal(headingElement.textContent, '6°');
        assert.deepEqual(selections, []);
        mouse('mouseup', 160);
        assert.deepEqual(selections, [6]);
        assert.equal(headingElement.textContent, '6°');
        display.setInFlightFrame(true, 45, 11);
        assert.equal(headingElement.textContent, '11°');

        touch('touchstart', 160);
        touch('touchmove', 140);
        assert.equal(headingElement.textContent, '15°');
        touch('touchcancel');
        assert.equal(headingElement.textContent, '11°');
        assert.deepEqual(selections, [6]);
        display.setSelectedHeading(0);
        display.setInFlightFrame(true, 0);
        touch('touchstart', 140);
        touch('touchmove', 150);
        touch('touchend');
        assert.deepEqual(selections, [6, 358]);
        assert.equal(headingElement.textContent, '358°');
        display.setInFlightFrame(false);
        assert.equal(headingElement.textContent, '0°');
    } finally {
        display.destroy();
        delete globalThis.requestAnimationFrame;
        delete globalThis.cancelAnimationFrame;
        delete globalThis.window;
        delete globalThis.document;
    }
});

test('a same-location mark appears immediately, then home moves linearly through five metres and stays inside the rim', () => {
    const { display, calls } = createScene();
    const current = { latitude: 50, longitude: 15 };
    display.isInitialized = true;
    display.setMarkedPosition(current);
    assert.deepEqual(homeCenter(calls, display.compassRadius), [200, 200]);
    const r = display.compassRadius;
    const size = Math.min(15, Math.max(7.5, 0.09 * r));
    const range = r - size - 3.5;
    for (const distance of [2.5, 5, 100]) {
        const mark = fromLocalMeters(current, distance / Math.SQRT2, distance / Math.SQRT2);
        display.updatePosition(mark, current);
        calls.length = 0;
        display.draw();
        const [hx, hy] = homeCenter(calls, r);
        const radial = Math.hypot(hx - 200, hy - 200);
        assert.ok(Math.abs(radial - range * Math.min(distance / 5, 1)) < 0.00001);
        assert.ok(radial + size + 2 <= r - 1);
        near(calls.find(([fn]) => fn === 'ellipse')[2], 200); // geographic rotor conveys no nose heading
    }
    calls.length = 0;
    display.setMarkedPosition(current);
    assert.deepEqual(homeCenter(calls, r), [200, 200]);
});

test('GPS home projects true north into the magnetic inset and tracks the aligned compass across north', () => {
    const { display, calls } = createScene();
    const inset = createScene();
    const headingElement = {};
    globalThis.document = { getElementById: () => headingElement };
    display.homeInset = { hidden: true };
    display.insetCanvas = Object.assign(inset.canvas, { width: 64, height: 64 });
    display.insetCtx = inset.display.ctx;
    const current = { latitude: 50, longitude: 15 };
    const mark = fromLocalMeters(current, 0, 5);
    try {
        display.setInFlightFrame(true, 180);
        display.updatePosition(mark, current);
        display.draw();
        assert.equal(display.homeInset.hidden, false);
        assert.equal(homeCenter(calls, display.compassRadius), null);
        const [ix, iy] = homeCenter(inset.calls, 30);
        const insetDistance = Math.hypot(ix - 32, iy - 32);
        near((ix - 32) / insetDistance, -Math.sin(declination));
        near((iy - 32) / insetDistance, -Math.cos(declination));
        assert.equal(headingElement.textContent, '—');
        for (const [heading, dx, dy] of [[0, -Math.sin(declination), -Math.cos(declination)],
            [354.5, 0, -1], [84.5, -1, 0], [264.5, 1, 0]]) {
            display.setInFlightFrame(true, 180, heading);
            display.setMotionTrend({ ...trend(0, 1), relative: true });
            calls.length = 0;
            display.draw();
            assert.equal(display.homeInset.hidden, true);
            assert.equal(headingElement.textContent, `${Math.round(heading)}°`);
            const [x, y] = homeCenter(calls, display.compassRadius);
            const d = Math.hypot(x - 200, y - 200);
            near((x - 200) / d, dx);
            near((y - 200) / d, dy);
            near(calls.find(([fn]) => fn === 'rotate')[1], Math.PI / 2);
        }
        // A ground-calibrated velocity stays nose-up as the GPS home rotates with magnetic HDG.
        display.setInFlightFrame(false, 180, 0);
        display.setMotionTrend(trend(0, 1));
        calls.length = 0;
        display.draw();
        assert.equal(headingElement.textContent, '0°');
        const [, , nx, ny] = calls.find(([fn, text]) => fn === 'fillText' && text === 'N');
        near(nx, 200);
        assert.ok(ny < 200);
        assert.ok(homeCenter(calls, display.compassRadius)[0] < 200);
        near(calls.find(([fn]) => fn === 'rotate')[1], Math.PI / 2);
        display.setInFlightFrame(false, 180);
        calls.length = 0;
        display.draw();
        assert.equal(display.homeInset.hidden, false);
        assert.equal(homeCenter(calls, display.compassRadius), null);
        display.setInFlightFrame(false, null, 275);
        calls.length = 0;
        display.draw();
        assert.equal(headingElement.textContent, '275°');
        assert.equal(display.homeInset.hidden, true);
        assert.ok(homeCenter(calls, display.compassRadius));
        // A temporary ground-session attitude outage keeps the aircraft frame active.
        display.setSelectedHeading(217);
        display.setInFlightFrame(false, 180, 75, true);
        display.setMotionTrend(trend(0, 1));
        display.setInFlightFrame(false, null, null, true);
        display.setMotionTrend(trend(0, 1));
        calls.length = 0;
        display.draw();
        assert.equal(headingElement.textContent, '—');
        assert.ok(calls.some(([fn, label]) => fn === 'fillText' && label === 'F'));
        assert.equal(display.motionTrend, null);
        assert.equal(display.homeInset.hidden, false);
        assert.equal(homeCenter(calls, display.compassRadius), null);
        display.setInFlightFrame(false);
        assert.equal(headingElement.textContent, '217°');
        display.setInFlightFrame(true, 180, null);
        calls.length = inset.calls.length = 0;
        display.isInitialized = true;
        display.setMarkedPosition(current);
        assert.equal(headingElement.textContent, '—');
        assert.equal(homeCenter(calls, display.compassRadius), null);
        assert.deepEqual(homeCenter(inset.calls, 30), [32, 32]);
    } finally {
        delete globalThis.document;
    }
});
