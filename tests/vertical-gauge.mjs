import assert from 'node:assert/strict';
import test from 'node:test';
import { UIManager } from '../src/core/UIManager.js';

function fixture() {
    const ui = new UIManager();
    const style = new Map();
    const gauge = { dataset: {}, style: { setProperty: (key, value) => style.set(key, value) } };
    const value = { textContent: '', dataset: {} };
    ui.elements = { verticalGauge: gauge, verticalValue: value, trendValue: {}, motionStatus: {},
        accelerationValue: {}, motionReadout: { dataset: {} }, horizontalLabel: {}, verticalLabel: {} };
    return { gauge, value, style, show: state => ui.showTrends(null, state, '') };
}

test('vertical speed moves the gauge up for climb, down for descent, and clamps only the pointer', () => {
    const { gauge, value, style, show } = fixture();
    for (const [speed, level, text] of [
        [-7, 100, '−7.0 m/s'], [-5, 100, '−5.0 m/s'], [-2.5, 75, '−2.5 m/s'],
        [0, 50, '0.0 m/s'], [2.5, 25, '+2.5 m/s'], [5, 0, '+5.0 m/s'], [8, 0, '+8.0 m/s']
    ]) {
        show({ active: speed !== 0, quality: 'good', speed });
        assert.equal(gauge.dataset.available, 'true');
        const pointer = style.get('--level');
        assert.match(pointer, /^\d+(?:\.\d+)?%$/);
        assert.equal(parseFloat(pointer), level);
        assert.equal(value.textContent, text);
    }
});

test('loss of a reliable finite estimate hides the last pointer and clears its speed', () => {
    const { gauge, value, show } = fixture();
    for (const state of [null, { active: true, quality: 'stale', speed: 2 },
        { active: true, quality: 'uncertain', speed: 2 }, { quality: 'good', speed: NaN },
        { quality: 'good', speed: Infinity }, { quality: 'good', speed: null }]) {
        show({ active: true, quality: 'good', speed: 2 });
        assert.equal(gauge.dataset.available, 'true');
        show(state);
        assert.equal(gauge.dataset.available, 'false');
        assert.equal(value.textContent, '—');
    }
});
