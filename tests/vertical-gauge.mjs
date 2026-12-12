import assert from 'node:assert/strict';
import test from 'node:test';
import { UIManager } from '../src/core/UIManager.js';

function fixture() {
    const ui = new UIManager();
    const style = new Map();
    const gauge = { dataset: {}, style: { setProperty: (key, value) => style.set(key, value) } };
    const value = { textContent: '' };
    ui.elements = { verticalGauge: gauge, verticalValue: value, trendValue: {}, motionStatus: {},
        accelerationValue: {}, horizontalLabel: {} };
    return { gauge, value, style, show: (state, inFlight) => ui.showTrends(null, state, '', inFlight) };
}

test('vertical speed uses +200 to −1000 ft/min, clamping only the pointer', () => {
    const { gauge, value, style, show } = fixture();
    for (const [speed, level, text] of [
        [-7, 100, '−1378 ft/min'], [-5.08, 100, '−1000 ft/min'], [-2.54, 700 / 12, '−500 ft/min'],
        [-0.508, 25, '−100 ft/min'], [0, 100 / 6, '0 ft/min'], [0.508, 100 / 12, '+100 ft/min'],
        [1.016, 0, '+200 ft/min'], [2.54, 0, '+500 ft/min'], [8, 0, '+1575 ft/min']
    ]) {
        show({ active: speed !== 0, quality: 'good', speed });
        assert.equal(gauge.dataset.available, 'true');
        const pointer = style.get('--level');
        assert.match(pointer, /^\d+(?:\.\d+)?%$/);
        assert.ok(Math.abs(parseFloat(pointer) - level) < 1e-8);
        assert.equal(value.textContent, text);
    }
});

test('unknown initial speed hides the gauge until an absolute rate is available', () => {
    const { gauge, value, show } = fixture();
    const state = { quality: 'good', observed: true, speed: -0.508 };
    show({ ...state, relative: true }, true);
    assert.equal(gauge.dataset.available, 'false');
    assert.equal(value.textContent, '—');
    show({ ...state, relative: false }, true);
    assert.equal(gauge.dataset.available, 'true');
    assert.equal(value.textContent, '−100 ft/min');
    show({ ...state, speed: -0.001, relative: false }, true);
    assert.equal(value.textContent, '0 ft/min');
});

test('loss of a reliable finite estimate hides the last pointer and clears its speed', () => {
    const { gauge, value, show } = fixture();
    for (const state of [null, { active: true, quality: 'stale', speed: 2 },
        { quality: 'good', speed: 2, observed: false }, { quality: 'good', speed: 2, relative: true },
        { active: true, quality: 'uncertain', speed: 2 }, { quality: 'good', speed: NaN },
        { quality: 'good', speed: Infinity }, { quality: 'good', speed: null }]) {
        show({ active: true, quality: 'good', speed: 2 });
        assert.equal(gauge.dataset.available, 'true');
        show(state);
        assert.equal(gauge.dataset.available, 'false');
        assert.equal(value.textContent, '—');
    }
});
