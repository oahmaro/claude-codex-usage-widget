import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import {
  cardSettings, initialState, refreshFrequency, render, resetUnderPointer, updateState,
} from '../widget/index.jsx';
import { createMotion } from './motion.js';

const rootElement = document.getElementById('root');
let root = createRoot(rootElement);
window.addEventListener('error', (event) => {
  post({ type: 'log', message: String(event.error?.stack || event.message) });
});
// The app sets window.ccuSettings before this script runs, so the very first
// paint already follows the right-click switches.
let state = updateState(
  { type: 'ccu', patch: { settings: cardSettings(window.ccuSettings) } },
  initialState,
);
let reportedWidth = 0;
let reportedHeight = 0;
// null while animations are switched off: nothing moves and nothing asks for frames.
let motion = state.settings.animations ? createMotion() : null;

// Motion is decoration: if it breaks, log it and leave the card standing still.
function moveSafely(step) {
  try {
    return step();
  } catch (error) {
    post({ type: 'log', message: String(error?.stack || error) });
    return 0;
  }
}

// The app calls this once per picture while the card is moving. It paints the
// next frame and says how many pictures a second to take next, 0 to stop.
window.motionFrame = () => (motion ? moveSafely(() => motion.frame()) : 0);

function post(message) {
  window.webkit?.messageHandlers?.app?.postMessage(message);
}

function reportSize() {
  const card = document.querySelector('.ccu');
  if (!card) return;
  const rect = card.getBoundingClientRect();
  const shadowRoom = 56;
  const width = Math.ceil(rect.width + shadowRoom * 2);
  const height = Math.ceil(rect.height + shadowRoom * 2);
  if (Math.abs(width - reportedWidth) < 2 && Math.abs(height - reportedHeight) < 2) return;
  reportedWidth = width;
  reportedHeight = height;
  post({ type: 'resize', width, height });
}

// reason is 'data' when a refresh brought new numbers. Only those play the
// one-shot motion; the always-moving effects carry on through any redraw.
function draw(reason = 'ui') {
  window.scrollTo(0, 0);
  try {
    flushSync(() => {
      root.render(render(state, dispatch));
    });
  } catch (error) {
    const message = String(error?.stack || error);
    root.render(<pre style={{ color: '#fff', whiteSpace: 'pre-wrap' }}>{message}</pre>);
    post({ type: 'log', message });
  }
  const moving = motion ? moveSafely(() => motion.afterRender(reason)) : 0;
  window.scrollTo(0, 0);
  reportSize();
  post({ type: 'painted' });
  if (moving) post({ type: 'motion' });
}

function dispatch(event) {
  state = updateState(event, state);
  draw();
}

window.applyFetchOutput = (output) => {
  state = updateState({ type: 'UB/COMMAND_RAN', output: String(output ?? '') }, state);
  draw('data');
};

// The card on screen is a picture of this page, so the page never sees the
// pointer itself. The app reports it here, or null once it leaves the card.
window.pointerAt = (x, y) => {
  const hit = x == null ? null : document.elementFromPoint(x, y);
  const openReset = resetUnderPointer(hit);
  if (openReset !== state.openReset) dispatch({ type: 'ccu', patch: { openReset } });
};

// The app calls this whenever a right-click switch changes.
window.applySettings = (raw) => {
  const settings = cardSettings(raw);
  if (!settings.animations && motion) {
    // Stop at once and start the page afresh, so no in-between number or
    // spark is left behind: React redraws its own final values.
    moveSafely(() => motion.dispose());
    motion = null;
    root.unmount();
    root = createRoot(rootElement);
  } else if (settings.animations && !motion) {
    motion = createMotion();
  }
  state = updateState({ type: 'ccu', patch: { settings } }, state);
  draw();
};

draw();
post({ type: 'ready', refreshMs: refreshFrequency });
