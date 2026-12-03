import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AMBIENT_FPS, FLOW_MS, MOTION_FPS, PING_MS, RESET_DROP, SPARK_LAYER,
  changeKind, createMotion, cubicBezier, flowAt, pingAt, springEase, waveTiming,
} from '../app/motion.js';

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-3, `${message ?? ''} ${actual} ≉ ${expected}`);

test('a cubic-bezier curve starts at 0 and ends at 1', () => {
  const curve = cubicBezier(0.65, 0, 0.35, 1);
  assert.equal(curve(0), 0);
  assert.equal(curve(1), 1);
  near(curve(0.5), 0.5, 'a symmetric curve passes the middle at the middle');
});

test('a straight cubic-bezier is linear', () => {
  const linear = cubicBezier(0, 0, 1, 1);
  for (const t of [0.1, 0.3, 0.7, 0.9]) near(linear(t), t);
});

test('the settle spring overshoots a little, then lands', () => {
  const samples = Array.from({ length: 201 }, (_, i) => springEase(i / 200));
  const peak = Math.max(...samples);
  assert.ok(peak > 1.02 && peak < 1.12, `peak ${peak}`);
  assert.equal(springEase(1), 1);
  assert.ok(samples.indexOf(peak) < 150, 'the overshoot comes early and settles back');
});

test('only a real change moves a bar', () => {
  assert.equal(changeKind(64, 64), 'none');
  assert.equal(changeKind(64, 64.001), 'none');
  assert.equal(changeKind(64, 67), 'settle');
  assert.equal(changeKind(67, 64), 'settle');
});

test('a big drop is a reset, smaller drops just settle', () => {
  assert.equal(RESET_DROP, 25);
  assert.equal(changeKind(92, 2), 'reset');
  assert.equal(changeKind(100, 0), 'reset');
  assert.equal(changeKind(30, 5), 'reset');
  assert.equal(changeKind(30, 6), 'settle');
});

test('reaching 100 hits the wall; staying there does not', () => {
  assert.equal(changeKind(97, 100), 'hit');
  assert.equal(changeKind(40, 100), 'hit');
  assert.equal(changeKind(100, 100), 'none');
});

test('the refresh wave reaches lower bars later and crosses wider bars for longer', () => {
  const top = waveTiming({ top: 100, width: 150 }, 100);
  const lower = waveTiming({ top: 200, width: 150 }, 100);
  const wide = waveTiming({ top: 100, width: 308 }, 100);
  assert.equal(top.delay, 0);
  assert.ok(lower.delay > top.delay);
  assert.ok(wide.duration > top.duration);
  // Same speed on every bar, so the light does not race across the short ones.
  near((150 + 112) / top.duration, (308 + 112) / wide.duration);
});

test('the light in a working bar crosses it, then rests before the next pass', () => {
  near(flowAt(0), 0, 'starts just off the start');
  assert.ok(flowAt(FLOW_MS * 0.34) > 0.4 && flowAt(FLOW_MS * 0.34) < 0.6, 'mid-way at mid-pass');
  assert.equal(flowAt(FLOW_MS * 0.8), null, 'resting off the end');
  near(flowAt(FLOW_MS * 5 + 100), flowAt(100), 'repeats every pass');
  // A later bar starts its pass at another moment, so bars don't move in lockstep.
  assert.notEqual(flowAt(100, 430), flowAt(100));
});

test('the Live dot pings outward, fades, and waits before the next ping', () => {
  assert.equal(pingAt(0), 0);
  assert.ok(pingAt(PING_MS * 0.35) > 0.5 && pingAt(PING_MS * 0.35) < 1);
  assert.equal(pingAt(PING_MS * 0.9), 1);
  near(pingAt(PING_MS * 3 + 200), pingAt(200));
});

test('always-moving effects take half as many pictures as one-shot motion', () => {
  assert.equal(MOTION_FPS, 60);
  assert.equal(AMBIENT_FPS, 30);
});

test('sparks fly under the resets popover but over the bars', () => {
  const styles = readFileSync(new URL('../widget/index.jsx', import.meta.url), 'utf8');
  const layerOf = (selector) => Number(styles.match(new RegExp(`${selector}[^{]*\\{[^}]*z-index: (\\d+)`))[1]);
  assert.ok(SPARK_LAYER < layerOf('\\.ccu-reset-tip'), 'an open popover covers the sparks');
  assert.ok(SPARK_LAYER > layerOf('\\.ccu-track::after'), 'the sparks still show over the bars');
});

// A stand-in for the card React draws: one meter with a number and a bar.
// Like React, render() writes to the page only when its own value changes.
function fakeCard(percent) {
  const text = { nodeType: 3, nodeValue: '' };
  const count = { childNodes: [text] };
  const fill = { parentElement: {}, style: { width: '' } };
  const host = {
    dataset: { motion: 'claude-weekly' },
    querySelector: (selector) => ({ '.ccu-fill': fill, '.ccu-meter-value, .ccu-hero-value': count })[selector] ?? null,
    querySelectorAll: () => [],
  };
  const card = {
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '[data-motion]' ? [host] : []),
  };
  let rendered = null;
  const render = (value) => {
    if (value === rendered) return;
    rendered = value;
    text.nodeValue = `${value}%`;
    fill.style.width = `${value}%`;
  };
  render(percent);
  return {
    doc: { querySelector: (selector) => (selector === '.ccu' ? card : null) },
    render,
    shown: () => ({ number: text.nodeValue, width: fill.style.width }),
  };
}

// Motion reads performance.now(); the tests move that clock by hand.
function withClock(run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  let now = 1_000;
  Object.defineProperty(globalThis, 'performance', { value: { now: () => now }, configurable: true });
  try {
    run({ advance: (ms) => { now += ms; } });
  } finally {
    Object.defineProperty(globalThis, 'performance', original);
  }
}

function settledCard(motion, page, clock) {
  motion.afterRender('data');
  clock.advance(5_000);
  motion.frame();
}

test('a number that changes while the card is out of sight still lands on the new value', () => {
  withClock((clock) => {
    const page = fakeCard(93);
    const motion = createMotion(page.doc);
    settledCard(motion, page, clock);
    assert.deepEqual(page.shown(), { number: '93%', width: '93%' });

    page.render(94);
    // The count starts, then the app stops asking for frames: nobody can see the card.
    motion.afterRender('data');
    clock.advance(30_000);
    // The next refresh brings the same 94, so React writes nothing.
    motion.afterRender('data');
    assert.deepEqual(page.shown(), { number: '94%', width: '94%' });
  });
});

test('a redraw in the middle of a count lets it carry on to the new value', () => {
  withClock((clock) => {
    const page = fakeCard(50);
    const motion = createMotion(page.doc);
    settledCard(motion, page, clock);

    page.render(80);
    motion.afterRender('data');
    clock.advance(300);
    motion.frame();
    const midway = page.shown();
    assert.notEqual(midway.number, '80%');
    // A hover redraws the card without new numbers; it must not freeze the count.
    motion.afterRender('ui');
    assert.deepEqual(page.shown(), midway);
    clock.advance(2_000);
    motion.frame();
    assert.deepEqual(page.shown(), { number: '80%', width: '80%' });
  });
});

// A card with one nearly-full bar, so embers start and the spark canvas appears.
function emberPage() {
  const appended = [];
  let removed = 0;
  const noop = () => {};
  const context = new Proxy({}, {
    get: (_, key) => (key === 'createRadialGradient' ? () => ({ addColorStop: noop }) : noop),
    set: () => true,
  });
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const track = {
    getBoundingClientRect: () => rect(10, 50, 190, 4),
    classList: { contains: () => false },
    querySelector: () => null,
  };
  const card = {
    getBoundingClientRect: () => rect(0, 0, 300, 200),
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '.ccu-level-crit .ccu-track' ? [track] : []),
  };
  const doc = {
    querySelector: (selector) => (selector === '.ccu' ? card : null),
    body: { appendChild: (node) => appended.push(node) },
    createElement: () => ({ style: {}, width: 0, height: 0, getContext: () => context, remove: () => { removed += 1; } }),
  };
  return { doc, appended, removed: () => removed };
}

test('dispose takes the spark canvas off the page and stops motion', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalRandom = Math.random;
  Object.defineProperty(globalThis, 'window', { value: { devicePixelRatio: 1 }, configurable: true });
  Math.random = () => 0;
  try {
    withClock((clock) => {
      const page = emberPage();
      const motion = createMotion(page.doc);
      for (let i = 0; i < 20 && page.appended.length === 0; i += 1) {
        motion.frame();
        clock.advance(50);
      }
      assert.equal(page.appended.length, 1, 'embers drew the spark canvas');

      motion.dispose();
      assert.equal(page.removed(), 1);
      assert.equal(motion.frame(), 0);
      assert.equal(motion.afterRender('data'), 0);
      assert.equal(page.appended.length, 1, 'no new canvas after dispose');
    });
  } finally {
    Math.random = originalRandom;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});
