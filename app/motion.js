// The card on screen is a still picture of this page, taken after each redraw.
// To show motion, the app calls motionFrame() over and over and takes a new
// picture after each call. Each call says how many pictures a second it wants
// next, and 0 once the card is still. So nothing here runs on a timer: each
// call paints the card as it should look at that moment.
//
// Some motion plays once, after a refresh that changed a number:
// - bars spring to their new value and the numbers count to it,
// - a thin light runs down the card, bar by bar,
// - a bar that reaches 100% throws a few sparks back off the end,
// - a bar whose window reset drains back with a green wash.
// The first time numbers arrive, the rows fade up and the bars fill in.
//
// Some keeps going for as long as its reason lasts, at half the frame rate:
// - while an app is working, a soft light drifts through its bars,
// - while any app is working, the dot by LIVE pings,
// - while a bar is red (past 85%), tiny embers float up off its end.
//
// React owns the card's markup. Moving a bar means writing its width for a
// moment and putting back exactly what React wrote once it lands, so React and
// the page never disagree. Everything else moves through CSS custom properties
// (--ccu-wave, --ccu-trail-*, --ccu-cap, --ccu-flow, --ccu-ping-*) that the
// card's styles read.

export const SETTLE_MS = 1000;
export const COUNT_MS = 900;
export const RESET_MS = 950;
export const FLASH_MS = 1600;
export const CAP_MS = 500;
export const ROW_MS = 560;
export const ROW_STAGGER_MS = 55;
export const OPENING_DELAY_MS = 280;
// A drop this large in one refresh means the window reset, not normal use.
export const RESET_DROP = 25;
// Pictures a second: one-shot motion runs smooth; the always-moving effects
// are slow, so half the rate is enough and saves battery.
export const MOTION_FPS = 60;
export const AMBIENT_FPS = 30;
// The light in a working app's bars: one pass every FLOW_MS, moving for the
// first FLOW_SHARE of it, then resting off the end. Neighbouring bars start
// their passes at different moments so they don't move in lockstep.
export const FLOW_MS = 3200;
const FLOW_SHARE = 0.68;
const FLOW_STAGGER_MS = 430;
const SEGMENT_STAGGER_MS = 610;
// The Live dot's ring grows and fades over the first PING_SHARE of each PING_MS.
export const PING_MS = 2400;
const PING_SHARE = 0.7;
const PING_GROWTH = 2.4;
// Seconds between embers off a red bar; a full bar smoulders a little slower.
const EMBER_EVERY = 0.3;
const EMBER_EVERY_FULL = 0.42;

const WAVE_WIDTH = 56;
const WAVE_SPEED = 0.32; // px per ms
const WAVE_STAGGER = 1.7; // ms of delay per px further down the card
const SPARK_ROOM = 24; // the spark canvas reaches this far past the card
// The spark canvas sits over the bars but under the resets popover (z-index 30
// in the card's styles), so sparks never fly across an open popover.
export const SPARK_LAYER = 20;

// The CSS cubic-bezier() timing function, solved for y at a given x.
export function cubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const xAt = (s) => ((ax * s + bx) * s + cx) * s;
  const yAt = (s) => ((ay * s + by) * s + cy) * s;
  const slopeAt = (s) => (3 * ax * s + 2 * bx) * s + cx;
  const solve = (x) => {
    let s = x;
    for (let i = 0; i < 8; i += 1) {
      const error = xAt(s) - x;
      if (Math.abs(error) < 1e-6) return s;
      const slope = slopeAt(s);
      if (Math.abs(slope) < 1e-6) break;
      s -= error / slope;
    }
    let lo = 0;
    let hi = 1;
    s = x;
    while (hi - lo > 1e-6) {
      if (xAt(s) < x) lo = s; else hi = s;
      s = (lo + hi) / 2;
    }
    return s;
  };
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    return yAt(solve(t));
  };
}

export const springEase = cubicBezier(0.3, 1.3, 0.5, 1);
const drainEase = cubicBezier(0.65, 0, 0.35, 1);
const waveEase = cubicBezier(0.45, 0, 0.25, 1);
const rowEase = cubicBezier(0.2, 0.7, 0.2, 1);
const flowEase = cubicBezier(0.45, 0, 0.55, 1);
const pingEase = cubicBezier(0, 0, 0.2, 1);
const countEase = (t) => 1 - (1 - t) ** 3;
const clamp01 = (t) => Math.min(1, Math.max(0, t));

// How a part moves from one reading to the next.
export function changeKind(from, to) {
  if (Math.abs(to - from) < 0.005) return 'none';
  if (from - to >= RESET_DROP) return 'reset';
  if (from < 100 && to >= 100) return 'hit';
  return 'settle';
}

// When the refresh wave reaches a bar, and how long it takes to cross it.
export function waveTiming({ top, width }, firstTop) {
  return {
    delay: (top - firstTop) * WAVE_STAGGER,
    duration: (width + WAVE_WIDTH * 2) / WAVE_SPEED,
  };
}

// Where the light is in a working bar at a moment: 0 just off the start, 1
// just past the end, or null while it rests between passes.
export function flowAt(now, offset = 0) {
  const t = (((now + offset) % FLOW_MS) + FLOW_MS) % FLOW_MS / FLOW_MS;
  return t < FLOW_SHARE ? flowEase(t / FLOW_SHARE) : null;
}

// How far through its ping the Live dot's ring is: 0 just leaving the dot,
// 1 grown and gone (also the rest between pings).
export function pingAt(now) {
  const t = ((now % PING_MS) + PING_MS) % PING_MS / PING_MS;
  return t < PING_SHARE ? pingEase(t / PING_SHARE) : 1;
}

// The first text node holding a number, written in place so React keeps
// its own node.
function numberNode(el) {
  for (const node of el.childNodes) {
    if (node.nodeType === 3 && /\d/.test(node.nodeValue)) return node;
  }
  return null;
}

// Every part that can move, keyed by the data-motion name the card gives it.
function readParts(card) {
  const parts = [];
  for (const host of card.querySelectorAll('[data-motion]')) {
    const name = host.dataset.motion;
    const fill = host.querySelector('.ccu-fill');
    if (fill) parts.push({ key: `${name}:fill`, kind: 'width', el: fill, track: fill.parentElement, isFill: true });
    const over = host.querySelector('.ccu-over');
    if (over) parts.push({ key: `${name}:over`, kind: 'width', el: over });
    for (const segment of host.querySelectorAll('[data-segment]')) {
      parts.push({ key: `${name}:${segment.dataset.segment}`, kind: 'width', el: segment });
    }
    const count = host.querySelector('.ccu-meter-value, .ccu-hero-value');
    const node = count && numberNode(count);
    if (node) parts.push({ key: `${name}:count`, kind: 'count', el: count, node });
  }
  for (const part of parts) {
    part.final = part.kind === 'width' ? part.el.style.width : part.node.nodeValue;
    part.value = part.kind === 'width' ? parseFloat(part.final) : Number(part.final.match(/\d+/)[0]);
  }
  return parts.filter((part) => Number.isFinite(part.value));
}

function makeTween(part, from, to, start) {
  const duration = part.kind === 'count' ? COUNT_MS : SETTLE_MS;
  const ease = part.kind === 'count' ? countEase : springEase;
  const shown = () => (part.kind === 'count' ? part.node.nodeValue : part.el.style.width);
  let written = null;
  const tween = {
    part, from, to, current: from,
    step(now) {
      const t = clamp01((now - start) / duration);
      tween.current = from + (to - from) * ease(t);
      if (part.kind === 'count') {
        part.node.nodeValue = part.final.replace(/\d+/, String(Math.round(tween.current)));
      } else {
        part.el.style.width = `${Math.max(0, tween.current)}%`;
      }
      written = shown();
      return t < 1;
    },
    finish() {
      if (part.kind === 'count') part.node.nodeValue = part.final;
      else part.el.style.width = part.final;
    },
    // Puts back what React wrote, unless React has written something newer.
    restore() {
      if (written !== null && shown() === written) tween.finish();
    },
  };
  return tween;
}

// The refresh wave: one pass of light per bar, lower bars a moment later.
function waveEffect(card, start) {
  const hosts = [...card.querySelectorAll('.ccu-stack, .ccu-track')].map((el) => {
    const rect = el.getBoundingClientRect();
    return { el, top: rect.top, width: rect.width };
  });
  if (hosts.length === 0) return null;
  const firstTop = Math.min(...hosts.map((host) => host.top));
  for (const host of hosts) Object.assign(host, waveTiming(host, firstTop));
  return {
    step(now) {
      let busy = false;
      for (const host of hosts) {
        const t = (now - start - host.delay) / host.duration;
        if (t < 1) busy = true;
        if (t <= 0 || t >= 1) {
          host.el.style.removeProperty('--ccu-wave');
        } else {
          const x = -WAVE_WIDTH + (host.width + WAVE_WIDTH * 2) * waveEase(t);
          host.el.style.setProperty('--ccu-wave', `${x}px`);
        }
      }
      return busy;
    },
    finish() {
      for (const host of hosts) host.el.style.removeProperty('--ccu-wave');
    },
  };
}

// A reset: the bar is already at its new value; a green wash covers what it
// used to fill and drains back toward it.
function trailEffect(track, from, to, start) {
  const style = track.style;
  return {
    step(now) {
      const t = clamp01((now - start) / RESET_MS);
      const e = drainEase(t);
      style.setProperty('--ccu-trail-left', `${to}%`);
      style.setProperty('--ccu-trail-width', `${from - to}%`);
      style.setProperty('--ccu-trail-scale', String(1 - e));
      style.setProperty('--ccu-trail-opacity', String(0.95 - 0.8 * e));
      return t < 1;
    },
    finish() {
      for (const name of ['left', 'width', 'scale', 'opacity']) style.removeProperty(`--ccu-trail-${name}`);
    },
  };
}

// The number of a bar that reset holds green for a moment, then fades back.
function flashEffect(el, start) {
  return {
    step(now) {
      const t = clamp01((now - start) / FLASH_MS);
      const green = t < 0.55 ? 100 : 100 * (1 - countEase((t - 0.55) / 0.45));
      el.style.color = `color-mix(in srgb, var(--ccu-good) ${green.toFixed(1)}%, var(--ccu-ink))`;
      return t < 1;
    },
    finish() {
      el.style.removeProperty('color');
    },
  };
}

// A bar on its way to 100% keeps its bright end hidden until it gets there.
// Arriving from a refresh also throws sparks back off the end.
function arrivalEffect(tween, track, sparks, onHit, isCurrent) {
  let hitAt = null;
  track.style.setProperty('--ccu-cap', '0');
  return {
    step(now) {
      if (hitAt == null) {
        if (!isCurrent(tween)) return false;
        if (tween.current < 99.9) return true;
        hitAt = now;
        if (sparks) onHit(track);
      }
      const t = clamp01((now - hitAt) / CAP_MS);
      track.style.setProperty('--ccu-cap', String(t));
      return t < 1;
    },
    finish() {
      track.style.removeProperty('--ccu-cap');
    },
  };
}

// The opening: rows fade up one after another. Filter, not opacity, so a row
// the card has dimmed on purpose stays dimmed.
function rowsEffect(card, start) {
  const rows = [...card.querySelectorAll(
    '.ccu-switch, .ccu-weekly, .ccu-column, .ccu-row, .ccu-notices, .ccu-gh, .ccu-totals, .ccu-live-head, .ccu-app',
  )];
  return {
    step(now) {
      let busy = false;
      rows.forEach((row, index) => {
        const t = clamp01((now - start - index * ROW_STAGGER_MS) / ROW_MS);
        if (t < 1) busy = true;
        const e = rowEase(t);
        row.style.transform = `translateY(${(6 * (1 - e)).toFixed(2)}px)`;
        row.style.filter = `blur(${(3 * (1 - e)).toFixed(2)}px) opacity(${e.toFixed(3)})`;
      });
      return busy;
    },
    finish() {
      for (const row of rows) {
        row.style.removeProperty('transform');
        row.style.removeProperty('filter');
      }
    },
  };
}

// Sparks and the flash where a bar meets the end, and embers off red bars,
// drawn on one canvas laid over the card. It exists only while something is
// flying.
function createSparks(doc) {
  let canvas = null;
  let particles = [];
  let flashes = [];
  const HOT = [255, 236, 226];
  const RED = [255, 69, 58];
  const mix = (t) => HOT.map((v, i) => Math.round(v + (RED[i] - v) * t)).join(',');

  function burst(card, track) {
    const cardRect = card.getBoundingClientRect();
    const rect = track.getBoundingClientRect();
    const x = rect.right - cardRect.left;
    const y = rect.top - cardRect.top + rect.height / 2;
    for (let i = 0; i < 16; i += 1) {
      const angle = Math.PI + (Math.random() - 0.5) * 2.1;
      const speed = 35 + Math.random() * 85;
      particles.push({
        x: x - 0.5,
        y: y + (Math.random() - 0.5) * rect.height,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        fall: 95,
        drag: 3.2,
        life: 0.45 + Math.random() * 0.5,
        age: 0,
        r: 0.5 + Math.random() * 0.7,
        burst: true,
      });
    }
    flashes.push({ x, y, h: rect.height, age: 0, life: 0.6 });
  }

  // One ember leaves the end of the fill and drifts up, swaying a little.
  function ember(card, track) {
    const cardRect = card.getBoundingClientRect();
    const rect = track.getBoundingClientRect();
    const fill = track.querySelector('.ccu-fill');
    const tip = track.classList.contains('is-full') || !fill
      ? rect.right - 1
      : fill.getBoundingClientRect().right;
    particles.push({
      x: tip - cardRect.left - Math.random() * 2,
      y: rect.top - cardRect.top + Math.random() * rect.height,
      vx: (Math.random() - 0.55) * 7,
      vy: -(5 + Math.random() * 7),
      fall: -3,
      drag: 0.5,
      life: 0.9 + Math.random() * 0.7,
      age: 0,
      r: 0.6 + Math.random() * 0.6,
      sway: Math.random() * Math.PI * 2,
    });
  }

  // Paints one frame and returns the pictures a second it needs next.
  function draw(card, dt) {
    if (particles.length === 0 && flashes.length === 0) {
      canvas?.remove();
      canvas = null;
      return 0;
    }
    const rect = card.getBoundingClientRect();
    const width = rect.width + SPARK_ROOM * 2;
    const height = rect.height + SPARK_ROOM * 2;
    const scale = window.devicePixelRatio || 1;
    if (!canvas) {
      canvas = doc.createElement('canvas');
      canvas.style.cssText = `position:fixed;pointer-events:none;z-index:${SPARK_LAYER}`;
      doc.body.appendChild(canvas);
    }
    canvas.style.left = `${rect.left - SPARK_ROOM}px`;
    canvas.style.top = `${rect.top - SPARK_ROOM}px`;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, SPARK_ROOM * scale, SPARK_ROOM * scale);
    ctx.clearRect(-SPARK_ROOM, -SPARK_ROOM, width, height);
    ctx.globalCompositeOperation = 'lighter';

    for (const p of particles) {
      p.age += dt;
      const t = p.age / p.life;
      if (t >= 1) continue;
      const damp = Math.exp(-p.drag * dt);
      p.vx *= damp;
      p.vy = p.vy * damp + p.fall * dt;
      p.x += p.vx * dt + (p.sway == null ? 0 : Math.sin(p.age * 5 + p.sway) * 0.06);
      p.y += p.vy * dt;
      const color = mix(Math.min(1, t * 1.6));
      const alpha = (1 - t) ** 1.5;
      ctx.fillStyle = `rgba(${color},${alpha * 0.16})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * 3.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = `rgba(${color},${alpha})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    particles = particles.filter((p) => p.age < p.life);

    for (const f of flashes) {
      f.age += dt;
      const t = Math.min(1, f.age / f.life);
      const a = (1 - t) ** 2;
      const glow = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, 11);
      glow.addColorStop(0, `rgba(${HOT},${a * 0.85})`);
      glow.addColorStop(0.45, `rgba(${RED},${a * 0.3})`);
      glow.addColorStop(1, `rgba(${RED},0)`);
      ctx.fillStyle = glow;
      ctx.fillRect(f.x - 11, f.y - 11, 22, 22);
      ctx.fillStyle = `rgba(${HOT},${a})`;
      const stretch = 3 * (1 - t);
      ctx.fillRect(f.x - 0.75, f.y - f.h / 2 - stretch, 1.5, f.h + stretch * 2);
    }
    flashes = flashes.filter((f) => f.age < f.life);
    if (flashes.length > 0 || particles.some((p) => p.burst)) return MOTION_FPS;
    return particles.length > 0 ? AMBIENT_FPS : 0;
  }

  // Drops every spark and takes the canvas off the page.
  function clear() {
    particles = [];
    flashes = [];
    canvas?.remove();
    canvas = null;
  }

  return { burst, ember, draw, clear };
}

// The effects that keep going while their reason lasts. Each frame finds its
// parts afresh, so a bar that stops being red or an app that goes idle simply
// drops out, and React can redraw the card at any time.
function createAmbient(sparks) {
  let lit = new Set();
  const lastEmber = new WeakMap();

  function setFlow(el, at) {
    if (at == null) el.style.removeProperty('--ccu-flow');
    else el.style.setProperty('--ccu-flow', at.toFixed(4));
  }

  // Paints this moment and says whether anything is still going on.
  function step(card, now, dt) {
    let going = false;
    const next = new Set();
    const flows = [
      [card.querySelectorAll('[data-working] .ccu-fill'), FLOW_STAGGER_MS],
      [card.querySelectorAll('.ccu-stack-segment[data-working]'), SEGMENT_STAGGER_MS],
    ];
    for (const [els, stagger] of flows) {
      els.forEach((el, index) => {
        next.add(el);
        setFlow(el, flowAt(now, index * stagger));
      });
    }
    for (const el of lit) {
      if (!next.has(el)) setFlow(el, null);
    }
    lit = next;
    if (lit.size > 0) going = true;

    const dot = card.querySelector('.ccu-live-dot');
    if (dot) {
      going = true;
      const ping = pingAt(now);
      dot.style.setProperty('--ccu-ping-scale', (1 + PING_GROWTH * ping).toFixed(3));
      dot.style.setProperty('--ccu-ping-opacity', (0.5 * (1 - ping)).toFixed(3));
    }

    for (const track of card.querySelectorAll('.ccu-level-crit .ccu-track')) {
      going = true;
      const waited = (lastEmber.get(track) ?? 0) + dt;
      const every = track.classList.contains('is-full') ? EMBER_EVERY_FULL : EMBER_EVERY;
      if (waited >= every * (0.6 + Math.random() * 0.8)) {
        lastEmber.set(track, 0);
        sparks.ember(card, track);
      } else {
        lastEmber.set(track, waited);
      }
    }
    return going;
  }

  return { step };
}

export function createMotion(doc = document) {
  const known = new Map(); // part key -> its last reading
  const tweens = new Map(); // part key -> the move in progress
  let effects = [];
  const sparks = createSparks(doc);
  const ambient = createAmbient(sparks);
  let lastFrame = 0;
  let disposed = false;

  const card = () => doc.querySelector('.ccu');

  // Called right after every redraw. reason is 'data' when a refresh brought
  // new numbers, anything else for a click or hover. Paints the first frame
  // and returns the pictures a second the app should keep taking, 0 for none.
  function afterRender(reason) {
    if (disposed) return 0;
    // A move in progress, or one paused while the card was out of sight, has its
    // own in-between value in the page. React only rewrites a value that changed,
    // so read past that to React's value. The frame painted below puts any move
    // that carries on back where it was.
    for (const tween of tweens.values()) tween.restore();
    const root = card();
    const parts = root ? readParts(root) : [];
    if (parts.length === 0) return frame();
    const now = performance.now();
    const fromRefresh = reason === 'data';
    const opening = fromRefresh && known.size === 0;
    let changed = false;

    for (const part of parts) {
      const running = tweens.get(part.key);
      const previous = known.get(part.key);
      known.set(part.key, part.value);
      // Still on its way to the same place: let it carry on. Otherwise React
      // has just written the new value itself, so the old move simply stops.
      if (running && running.part.el === part.el && running.to === part.value) continue;
      if (running) tweens.delete(part.key);
      if (!fromRefresh) continue;

      const from = opening || previous == null
        ? 0
        : (running && running.part.el === part.el ? running.current : previous);
      const kind = changeKind(from, part.value);
      if (kind === 'none') continue;
      if (!opening) changed = true;
      if (kind === 'reset' && !opening) {
        if (part.kind === 'count') {
          tweens.set(part.key, makeTween(part, from, part.value, now));
          effects.push(flashEffect(part.el, now));
        } else if (part.isFill) {
          effects.push(trailEffect(part.track, from, part.value, now));
        }
        continue;
      }
      const tween = makeTween(part, from, part.value, opening ? now + OPENING_DELAY_MS : now);
      tweens.set(part.key, tween);
      if (part.isFill && part.value >= 100) {
        effects.push(arrivalEffect(
          tween,
          part.track,
          kind === 'hit' && !opening,
          (track) => sparks.burst(root, track),
          (candidate) => tweens.get(part.key) === candidate || candidate.current >= 99.9,
        ));
      }
    }

    if (opening) effects.push(rowsEffect(root, now));
    if (changed) {
      const wave = waveEffect(root, now);
      if (wave) effects.push(wave);
    }
    return frame();
  }

  function frame() {
    if (disposed) return 0;
    const now = performance.now();
    const dt = lastFrame ? Math.min(0.05, Math.max(0, (now - lastFrame) / 1000)) : 0;
    lastFrame = now;
    let fps = 0;
    for (const [key, tween] of tweens) {
      if (tween.step(now)) {
        fps = MOTION_FPS;
      } else {
        tween.finish();
        tweens.delete(key);
      }
    }
    effects = effects.filter((effect) => {
      if (effect.step(now)) {
        fps = MOTION_FPS;
        return true;
      }
      effect.finish();
      return false;
    });
    const root = card();
    if (root && ambient.step(root, now, dt)) fps = Math.max(fps, AMBIENT_FPS);
    if (root) fps = Math.max(fps, sparks.draw(root, dt));
    if (fps === 0) lastFrame = 0;
    return fps;
  }

  // Animations were switched off: stop for good and leave nothing on the page.
  // The caller redraws the card, so React's own values replace any in-between.
  function dispose() {
    disposed = true;
    tweens.clear();
    effects = [];
    sparks.clear();
  }

  return { afterRender, frame, dispose };
}
