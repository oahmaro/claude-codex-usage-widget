import {
  CLAUDE_LOGIN_COLORS,
  GITHUB_PIECES,
  PROVIDER_COLORS,
  WEEK_DAYS,
  agedBars,
  combinedDailyNewTokens,
  combinedDailyTokenTotal,
  combinedMonthlyNewTokens,
  combinedMonthlyTokenTotal,
  formatCountdown,
  formatMonthlyNewActivity,
  formatResetCredits,
  formatTokenCount,
  githubActionsView,
  levelFor,
  liveSessionView,
  monthLongLabel,
  monthShortLabel,
  providerGroupPresentation,
  weeklyDaysStarted,
  weeklySummaryView,
  workingProviders,
} from './lib/format.mjs';
import {
  buildSpendView, chartIndex, formatCodexCreditEstimate, formatUsd, formatUsdExact, groupInteger,
  longDay, SPEND_RANGES, spendWindowDays,
} from './lib/spend-view.mjs';

// Countdowns are minute resolution, so the native app refreshes every 30 seconds.
export const refreshFrequency = 30000;

// Shown alone when this Mac has neither Claude Code nor Codex set up.
export const NOTHING_SET_UP = 'Install Claude Code or Codex and sign in to see your usage.';

// The switches in the app's right-click menu. The app sends them before the
// first paint; anything missing or not a boolean falls back to these.
export const DEFAULT_SETTINGS = Object.freeze({ fiveHour: true, animations: false });

export function cardSettings(raw) {
  const pick = (key) => (typeof raw?.[key] === 'boolean' ? raw[key] : DEFAULT_SETTINGS[key]);
  return { fiveHour: pick('fiveHour'), animations: pick('animations') };
}

export const initialState = {
  settings: DEFAULT_SETTINGS,
  output: '',
  error: null,
  face: 'limits',
  metric: 'usd',
  days: 30,
  hidden: [],
  selected: null,
  hover: null,
  rangeOpen: false,
  openReset: null,
};

// Command results are merged onto the current face, range, and chart selection
// so a refresh does not snap the card back to Limits.
export const updateState = (event, previousState) => {
  const previous = {
    ...initialState,
    ...(previousState && typeof previousState === 'object' ? previousState : {}),
  };
  if (!event || typeof event !== 'object') return previous;
  if (event.type === 'ccu' && event.patch && typeof event.patch === 'object') {
    return { ...previous, ...event.patch };
  }
  if (event.type === 'UB/COMMAND_RAN') {
    if (event.error) return { ...previous, error: event.error };
    return {
      ...previous,
      error: null,
      output: typeof event.output === 'string' ? event.output : previous.output,
    };
  }
  return previous;
};

// The card inside this box draws the complete interface.
export const className = `
  top: 20px;
  left: 20px;
`;

// Dark for now. Set to 'auto' to follow the Mac's Light/Dark setting instead.
const APPEARANCE = 'dark';
const DARK_MEDIA = APPEARANCE === 'auto' ? '(prefers-color-scheme: dark)' : 'all';

// Modelled on the macOS Screen Time and Calendar widgets: a card in the Mac's
// own widget colours (light or dark, per APPEARANCE), one big number, and a
// grey tray for activity. Everything is prefixed `ccu-` to keep styles local.
const STYLES = `
  .ccu {
    --ccu-card: #ffffff;
    --ccu-tray: #efeff1;
    --ccu-ink: #1d1d1f;
    --ccu-ink-2: #6e6e73;
    --ccu-ink-3: #8e8e93;
    --ccu-hair: rgba(0, 0, 0, 0.12);
    --ccu-track: #e8e8ed;
    --ccu-claude: #d97757;
    --ccu-codex: #0088ff;
    --ccu-good: #34c759;
    --ccu-warn: #ff8d28;
    --ccu-crit: #ff383c;
    --ccu-pill-ink: #0060c7;
    --ccu-notice-ink: #9a4a00;
    --ccu-tip-bg: #ffffff;
    --ccu-tip-ring: rgba(0, 0, 0, 0.08);
    --ccu-seg: #e8e8ed;
    --ccu-seg-on: #ffffff;
    --ccu-shadow: 0 0.5px 1px rgba(0, 0, 0, 0.10), 0 10px 30px rgba(0, 0, 0, 0.22);
    width: 340px;
    border-radius: 24px;
    background: var(--ccu-card);
    color: var(--ccu-ink);
    box-shadow: var(--ccu-shadow);
    font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
    color-scheme: light;
    position: relative;
  }
  @media ${DARK_MEDIA} {
    .ccu {
      color-scheme: dark;
      --ccu-card: #1e1e20;
      --ccu-tray: #28282b;
      --ccu-ink: #f5f5f7;
      --ccu-ink-2: #a1a1a6;
      --ccu-ink-3: #7c7c81;
      --ccu-hair: rgba(255, 255, 255, 0.14);
      --ccu-track: #38383b;
      --ccu-claude: #d4714f;
      --ccu-codex: #0a84ff;
      --ccu-good: #30d158;
      --ccu-warn: #ff9f0a;
      --ccu-crit: #ff453a;
      --ccu-pill-ink: #6cb4ff;
      --ccu-notice-ink: #ffb454;
      --ccu-tip-bg: #2c2c2f;
      --ccu-tip-ring: rgba(255, 255, 255, 0.10);
      --ccu-seg: rgba(0, 0, 0, 0.28);
      --ccu-seg-on: #343438;
      --ccu-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.07), 0 10px 30px rgba(0, 0, 0, 0.45);
    }
  }
  .ccu-loading { padding: 16px; font-size: 12px; color: var(--ccu-ink-2); }
  .ccu-top { position: relative; padding: 16px 16px 18px; }

  .ccu-hero { display: flex; align-items: baseline; gap: 8px; }
  .ccu-hero-value { font-size: 26px; line-height: 1; font-weight: 400; letter-spacing: -0.01em; }
  .ccu-hero-label { font-size: 12px; color: var(--ccu-ink-2); text-transform: lowercase; }
  .ccu-stack {
    position: relative; display: flex; height: 4px; margin-top: 12px; border-radius: 2px;
    background: var(--ccu-track); overflow: hidden;
  }
  .ccu-stack-segment { position: relative; height: 100%; flex: none; overflow: hidden; }
  .ccu-stack-segment + .ccu-stack-segment { border-left: 1px solid var(--ccu-card); }
  .ccu-stack-segment:last-child { border-radius: 0 2px 2px 0; }

  .ccu-columns { display: grid; column-gap: 20px; margin-top: 18px; align-items: stretch; position: relative; }
  .ccu-column { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .ccu-column-head { display: flex; align-items: center; gap: 6px; height: 18px; min-width: 0; }
  .ccu-swatch { width: 9px; height: 9px; border-radius: 3px; flex: none; }
  .ccu-name { font-size: 12px; font-weight: 600; flex: none; }
  .ccu-account {
    flex: 1; min-width: 0; font-size: 11px; color: var(--ccu-ink-2);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ccu-empty { font-size: 11px; color: var(--ccu-ink-2); }

  .ccu-meter-line { display: flex; align-items: baseline; gap: 6px; margin-bottom: 4px; }
  .ccu-meter-label { font-size: 11px; color: var(--ccu-ink-2); flex: none; }
  .ccu-meter-countdown {
    flex: 1; min-width: 0; font-size: 11px; color: var(--ccu-ink-3); font-variant-numeric: tabular-nums;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ccu-meter-value { flex: none; font-size: 12px; font-weight: 400; font-variant-numeric: tabular-nums; }
  .ccu-meter-value.is-none { color: var(--ccu-ink-3); }
  .ccu-track {
    position: relative; height: 4px; border-radius: 2px; overflow: hidden;
    background: color-mix(in srgb, var(--ccu-fill) 17%, var(--ccu-card));
  }
  .ccu-fill { position: relative; height: 100%; border-radius: 2px; background: var(--ccu-fill); overflow: hidden; }
  /* A paced track is cut into equal pieces, each a fair share of its window:
     a Weekly track into seven days, GitHub Actions into tenths of the month.
     The fill ends square so a used-up piece reads as one whole chunk. */
  .ccu-day-cut {
    position: absolute; top: 0; bottom: 0; z-index: 2; width: 2px; margin-left: -1px;
    background: var(--ccu-card); pointer-events: none;
  }
  .ccu-track.is-days .ccu-fill { position: relative; border-radius: 0; }
  /* Pieces already begun, the current one included, sit brighter than those
     still to come, so a fill short of the bright part is under pace. */
  .ccu-track.is-paced { background: color-mix(in srgb, var(--ccu-fill) 9%, var(--ccu-card)); }
  .ccu-allow {
    position: absolute; top: 0; bottom: 0; left: 0;
    background: color-mix(in srgb, var(--ccu-fill) 48%, var(--ccu-card));
  }
  /* Fill past the current piece's share is pieces still to come already used,
     drawn red so over pace looks different from on pace. */
  .ccu-over { position: absolute; top: 0; bottom: 0; background: var(--ccu-crit); }
  /* Motion. app/motion.js sets these custom properties for a moment after a
     refresh; at rest they draw nothing. The refresh wave is a light that
     crosses each bar once. Overlay blending brightens the colour and barely
     touches the empty track. */
  .ccu-track::after, .ccu-stack::after {
    content: ''; position: absolute; inset: 0; z-index: 3; pointer-events: none;
    background: linear-gradient(90deg, rgba(255, 255, 255, 0), rgba(255, 255, 255, 0.75), rgba(255, 255, 255, 0)) no-repeat;
    background-size: 56px 100%;
    background-position: var(--ccu-wave, -56px) 0;
    mix-blend-mode: overlay;
  }
  /* After a window resets, a green wash covers what the bar used to fill and
     drains back to its new value. It sits under the day cuts. */
  .ccu-track::before {
    content: ''; position: absolute; top: 0; bottom: 0; z-index: 1; pointer-events: none;
    left: var(--ccu-trail-left, 0); width: var(--ccu-trail-width, 0);
    transform: scaleX(var(--ccu-trail-scale, 1)); transform-origin: left center;
    opacity: var(--ccu-trail-opacity, 0);
    background: linear-gradient(90deg, var(--ccu-good), color-mix(in srgb, var(--ccu-good) 20%, transparent));
  }
  /* A full bar keeps a faint bright edge where it meets the end. */
  .ccu-track.is-full .ccu-fill,
  .ccu-track.is-full .ccu-over {
    background-image: linear-gradient(90deg, transparent calc(100% - 8px), rgba(255, 236, 230, calc(0.6 * var(--ccu-cap, 1))));
  }
  /* While an app is working, a soft light drifts through its bars every few
     seconds. --ccu-flow runs from 0 (just off the start) to 1 (just past the end). */
  [data-working] .ccu-fill::before,
  .ccu-stack-segment[data-working]::before {
    content: ''; position: absolute; top: 0; bottom: 0; width: 70px; pointer-events: none;
    left: calc(var(--ccu-flow, 0) * (100% + 70px) - 70px);
    background: linear-gradient(90deg, rgba(255, 255, 255, 0), rgba(255, 255, 255, 0.34), rgba(255, 255, 255, 0));
    mix-blend-mode: screen;
  }
  .ccu-level-good { --ccu-fill: var(--ccu-good); }
  .ccu-level-warn { --ccu-fill: var(--ccu-warn); }
  .ccu-level-crit { --ccu-fill: var(--ccu-crit); }
  .ccu-level-none { --ccu-fill: var(--ccu-ink-3); }

  /* A resets pill takes its column's colour. Codex keeps its own blue ink;
     a Claude pill's ink is its colour, deepened toward the text colour. */
  .ccu-reset {
    --ccu-reset-hue: var(--ccu-codex);
    --ccu-reset-ink: color-mix(in srgb, var(--ccu-reset-hue) 72%, var(--ccu-ink));
    display: inline-flex; align-items: center; gap: 3px; flex: none; cursor: default;
    height: 17px; padding: 0 6px 0 5px; border-radius: 9px;
    background: color-mix(in srgb, var(--ccu-reset-hue) 13%, var(--ccu-card));
    color: var(--ccu-reset-ink); font-size: 11px; font-weight: 600;
  }
  .ccu-reset[data-group="codex"] { --ccu-reset-ink: var(--ccu-pill-ink); }
  .ccu-reset svg { display: block; flex: none; width: 10px; height: 10px; }
  .ccu-reset-count { font-variant-numeric: tabular-nums; }
  .ccu-reset-tip {
    display: none; position: absolute; top: 26px; left: -6px; right: -6px; z-index: 30;
    padding: 9px 11px; border-radius: 10px; background: var(--ccu-tip-bg); color: var(--ccu-ink);
    box-shadow: 0 0 0 0.5px var(--ccu-tip-ring), 0 8px 24px rgba(0, 0, 0, 0.18);
    font-size: 11px; font-weight: 400; line-height: 1.45;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none;
  }
  .ccu-reset-line { display: flex; align-items: center; gap: 7px; }
  .ccu-reset-line + .ccu-reset-line { margin-top: 4px; }
  .ccu-reset-line svg { width: 11px; height: 11px; color: var(--ccu-reset-ink); }
  /* The desktop app shows a picture of this page, whose own hover can be stale,
     so there the app reports the pointer and sets is-open instead. */
  .ccu-reset.is-open .ccu-reset-tip,
  :root:not(.ccu-app) .ccu-reset:hover .ccu-reset-tip { display: block; }

  /* A reading that is not current gets a tinted row, like Calendar's all-day events. */
  .ccu-notices { display: flex; flex-direction: column; gap: 6px; margin-top: 16px; }
  .ccu-notice {
    display: flex; align-items: center; gap: 7px; min-width: 0;
    height: 26px; padding: 0 10px 0 8px; border-radius: 13px;
    background: color-mix(in srgb, var(--ccu-warn) 13%, var(--ccu-card));
    color: var(--ccu-notice-ink); font-size: 11px; font-weight: 500;
  }
  .ccu-notice-stale { background: color-mix(in srgb, var(--ccu-ink-3) 13%, var(--ccu-card)); color: var(--ccu-ink-2); }
  .ccu-notice svg { flex: none; width: 13px; height: 13px; }
  .ccu-notice-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ccu-notice-detail { flex: none; margin-left: auto; font-weight: 400; font-variant-numeric: tabular-nums; }

  /* GitHub Actions sits under a hairline so it reads as its own thing, not a
     third AI provider. Its track runs the full width and is paced like the
     Weekly bars. */
  .ccu-gh {
    margin-top: 16px; padding-top: 12px; border-top: 0.5px solid var(--ccu-hair);
  }
  .ccu-gh.is-stale { opacity: 0.55; }
  .ccu-gh-head { display: flex; align-items: center; gap: 6px; min-width: 0; margin-bottom: 6px; }
  .ccu-gh-mark { display: block; flex: none; width: 12px; height: 12px; color: var(--ccu-ink); }
  .ccu-gh .ccu-meter-countdown { flex: 1; }
  .ccu-gh-value { flex: none; font-size: 12px; font-variant-numeric: tabular-nums; }
  .ccu-gh-unit { color: var(--ccu-ink-2); }

  .ccu-tray { background: var(--ccu-tray); padding: 14px 16px 16px; border-radius: 0 0 24px 24px; }
  .ccu-totals { display: grid; grid-template-columns: 1fr 1fr; column-gap: 20px; margin-bottom: 14px; }
  .ccu-total-label { font-size: 11px; color: var(--ccu-ink-2); }
  .ccu-total-value { font-size: 15px; font-weight: 400; margin-top: 1px; }
  .ccu-live-head {
    display: flex; align-items: center; margin-bottom: 2px;
    font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--ccu-ink-2);
  }
  .ccu-live-rule { width: 1px; height: 11px; margin: 0 7px; background: var(--ccu-hair); }
  /* Shown while an app is working. Its ring pings outward and fades. */
  .ccu-live-dot {
    position: relative; flex: none; width: 6px; height: 6px; margin-right: 7px;
    border-radius: 50%; background: var(--ccu-good);
  }
  .ccu-live-dot::after {
    content: ''; position: absolute; inset: 0; border-radius: 50%; background: var(--ccu-good);
    transform: scale(var(--ccu-ping-scale, 1)); opacity: var(--ccu-ping-opacity, 0);
  }
  .ccu-live-total {
    margin-left: auto; font-size: 11px; font-weight: 400; letter-spacing: 0; text-transform: none;
    color: var(--ccu-ink); font-variant-numeric: tabular-nums;
  }
  .ccu-app { display: flex; align-items: center; gap: 10px; margin-top: 9px; }
  .ccu-app.is-stale { opacity: 0.55; }
  .ccu-icon {
    display: grid; place-items: center; flex: none; width: 26px; height: 26px; border-radius: 7px;
    box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.08);
  }
  .ccu-icon svg { display: block; width: 18px; height: 18px; }
  /* The app icons' own colours, so they look the same in light and dark. */
  .ccu-icon-claude { background: linear-gradient(180deg, #d97757, #db6944); }
  .ccu-icon-codex { background: linear-gradient(180deg, #ffffff, #e6e6ea); }
  .ccu-app-text { display: flex; flex-direction: column; flex: 1; min-width: 0; }
  .ccu-app-name { font-size: 12px; font-weight: 400; line-height: 1.25; }
  .ccu-app-detail {
    font-size: 11px; line-height: 1.3; color: var(--ccu-ink-2);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ccu-app-value { flex: none; font-size: 12px; font-weight: 400; font-variant-numeric: tabular-nums; }

  .ccu button { font-family: inherit; appearance: none; -webkit-appearance: none; }
  .ccu-switch {
    display: flex; padding: 2px; margin-bottom: 14px; border-radius: 10px; background: var(--ccu-seg);
  }
  .ccu-switch button {
    flex: 1; height: 24px; border: 0; border-radius: 8px; background: transparent;
    color: var(--ccu-ink-2); font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .ccu-switch button.is-on {
    background: var(--ccu-seg-on); color: var(--ccu-ink);
    box-shadow: inset 0 0 0 0.5px var(--ccu-hair), 0 0.5px 1px rgba(0, 0, 0, 0.12);
  }
  /* Right under the column's bars, so Codex's credits sit level with Claude's
     second bar instead of hanging at the bottom of an emptier column. The 1px
     matches a bar's line, whose 12px percent sits its text that much lower. */
  .ccu-aside {
    padding-top: 1px; font-size: 11px; color: var(--ccu-ink-2);
    font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  /* The dollar figure stays whole; a huge credit count is what ellipsizes. */
  .ccu-credits { display: flex; align-items: baseline; min-width: 0; max-width: 100%; }
  /* In a column the label lines up under the bar names and pushes the
     figures right, where a bar keeps its percent. */
  .ccu-credits-label { flex: none; margin-right: auto; padding-right: 6px; }
  .ccu-credits-count { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  /* pre keeps the space before the dot, which starts this flex item. */
  .ccu-credits-usd { flex: none; white-space: pre; }
  /* With two Claude columns, Codex lies on its side under them, ruled off like
     GitHub Actions, so the Claude columns look the same with or without it. */
  .ccu-row {
    position: relative; display: flex; flex-direction: column; gap: 8px;
    margin-top: 16px; padding-top: 12px; border-top: 0.5px solid var(--ccu-hair);
  }
  .ccu-row-account { flex: none; font-size: 11px; color: var(--ccu-ink-2); }
  .ccu-row-aside {
    flex: 0 1 auto; min-width: 0; margin-left: auto; font-size: 11px; color: var(--ccu-ink-2);
    font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .ccu-spend-value { font-size: 26px; line-height: 1; font-weight: 400; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .ccu-star { font-size: 11px; color: var(--ccu-ink-3); vertical-align: super; margin-left: 1px; }
  .ccu-spend-note { margin-top: 5px; font-size: 12px; color: var(--ccu-ink-2); }
  .ccu-yours { margin-top: 3px; font-size: 12px; font-weight: 600; color: var(--ccu-good); }
  .ccu-controls { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; }
  .ccu-seg { display: inline-flex; padding: 2px; border-radius: 8px; background: var(--ccu-seg); }
  .ccu-seg button {
    height: 18px; padding: 0 8px; border: 0; border-radius: 6px;
    background: transparent; color: var(--ccu-ink-2); font-size: 11px; font-weight: 600; cursor: pointer;
  }
  .ccu-seg button.is-on { background: var(--ccu-seg-on); color: var(--ccu-ink); box-shadow: inset 0 0 0 0.5px var(--ccu-hair); }
  .ccu-range { position: relative; z-index: 3; display: inline-flex; align-items: center; }
  .ccu-range-btn {
    display: inline-flex; align-items: center; gap: 6px;
    height: 22px; margin: 0; padding: 0 8px; border: 0; border-radius: 8px;
    background: var(--ccu-seg); color: var(--ccu-ink);
    font-family: inherit; font-size: 11px; font-weight: 600; line-height: 22px;
    cursor: pointer;
  }
  .ccu-range-btn svg { width: 8px; height: 8px; color: var(--ccu-ink-2); pointer-events: none; }
  .ccu-range-backdrop {
    position: absolute; inset: 0; z-index: 2; border: 0; padding: 0;
    background: transparent; cursor: default;
  }
  .ccu-range-menu {
    position: absolute; z-index: 4; top: 26px; right: 0; min-width: 72px;
    margin: 0; padding: 4px; border-radius: 10px; background: var(--ccu-tip-bg);
    box-shadow: 0 0 0 0.5px var(--ccu-tip-ring), 0 8px 24px rgba(0, 0, 0, 0.28);
  }
  .ccu-range-menu button {
    display: block; width: 100%; height: 22px; padding: 0 8px; border: 0; border-radius: 6px;
    background: transparent; color: var(--ccu-ink-2); font-family: inherit;
    font-size: 11px; font-weight: 600; text-align: left; cursor: pointer;
  }
  .ccu-range-menu button.is-on { background: var(--ccu-seg-on); color: var(--ccu-ink); }
  .ccu-agents { display: flex; flex-direction: column; margin-top: 8px; }
  .ccu-agent {
    display: flex; align-items: center; gap: 6px; width: calc(100% + 8px); height: 24px;
    margin: 0 -4px; padding: 0 4px; border: 0; border-radius: 6px; background: transparent;
    color: inherit; font-size: 12px; text-align: left; cursor: pointer;
  }
  .ccu-agent.is-off { opacity: 0.38; }
  .ccu-agent-name { flex: 1; }
  .ccu-agent-val { font-variant-numeric: tabular-nums; }
  .ccu-agent-share { width: 34px; text-align: right; color: var(--ccu-ink-2); font-size: 11px; font-variant-numeric: tabular-nums; }
  .ccu-dot { width: 8px; height: 8px; border-radius: 2px; flex: none; }
  .ccu-plot { position: relative; margin-top: 4px; cursor: pointer; }
  .ccu-plot svg { display: block; width: 100%; }
  .ccu-x {
    display: flex; justify-content: space-between; margin-top: 4px;
    font-size: 10px; color: var(--ccu-ink-3); font-variant-numeric: tabular-nums;
  }
  .ccu-float {
    position: absolute; z-index: 3; min-width: 138px; padding: 7px 9px 8px; border-radius: 10px;
    background: var(--ccu-tip-bg); color: var(--ccu-ink); pointer-events: none;
    box-shadow: 0 0 0 0.5px var(--ccu-tip-ring), 0 8px 24px rgba(0, 0, 0, 0.28);
    font-size: 11px; transform: translateX(-50%);
  }
  .ccu-float-h { font-weight: 600; margin-bottom: 3px; }
  .ccu-float-row { display: flex; align-items: center; gap: 6px; margin-top: 2px; }
  .ccu-float-row b { margin-left: auto; font-weight: 400; font-variant-numeric: tabular-nums; }
  .ccu-day { margin-top: 8px; padding: 8px 10px 9px; border-radius: 12px; background: var(--ccu-tray); }
  .ccu-day-h { display: flex; align-items: center; font-size: 12px; font-weight: 600; }
  .ccu-day-x {
    margin-left: auto; width: 18px; height: 18px; border: 0; border-radius: 5px;
    background: transparent; color: var(--ccu-ink-2); cursor: pointer; font-size: 14px; line-height: 1;
  }
  .ccu-day-row {
    display: flex; align-items: center; gap: 6px; margin-top: 3px;
    font-size: 11px; font-variant-numeric: tabular-nums;
  }
  .ccu-day-row span:last-child { margin-left: auto; }
  .ccu-day-total {
    margin-top: 4px; padding-top: 4px; border-top: 0.5px solid var(--ccu-hair);
    text-align: right; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums;
  }
  .ccu-stats {
    display: grid; grid-template-columns: 1fr 1fr; gap: 8px 16px; margin-top: 12px;
    padding: 10px 0 8px; border-top: 0.5px solid var(--ccu-hair);
  }
  .ccu-save {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    padding-bottom: 8px; border-bottom: 0.5px solid var(--ccu-hair); font-size: 12px;
  }
  .ccu-save-label { color: var(--ccu-ink-2); font-size: 11px; }
  .ccu-save-value { color: var(--ccu-good); font-variant-numeric: tabular-nums; font-weight: 600; }
  .ccu-stat-label { display: block; font-size: 10px; color: var(--ccu-ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ccu-stat-value { display: block; margin-top: 1px; font-size: 13px; font-variant-numeric: tabular-nums; }
  .ccu-block { margin-top: 14px; }
  .ccu-kicker {
    margin: 0 0 2px; font-size: 11px; font-weight: 600; letter-spacing: .04em;
    text-transform: uppercase; color: var(--ccu-ink-2);
  }
  .ccu-line { padding: 5px 0 2px; }
  .ccu-line-top { display: flex; align-items: baseline; gap: 6px; font-size: 12px; }
  .ccu-line-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ccu-line-share { color: var(--ccu-ink-2); font-size: 11px; font-variant-numeric: tabular-nums; }
  .ccu-line-val { min-width: 52px; text-align: right; font-variant-numeric: tabular-nums; }
  .ccu-line-track { height: 4px; margin-top: 4px; border-radius: 2px; background: color-mix(in srgb, var(--ccu-ink) 8%, transparent); overflow: hidden; }
  .ccu-line-fill { height: 100%; border-radius: 2px; }
  .ccu-fine { margin-top: 12px; font-size: 10px; line-height: 1.35; color: var(--ccu-ink-3); }
`;

function Card({ children }) {
  return (
    <div className="ccu">
      <style>{STYLES}</style>
      {children}
    </div>
  );
}

// A null percent means the account reports no plan window (API billing), which
// is not the same as 0% used.
function reportsPercent(bar) {
  return typeof bar?.percent === 'number' && Number.isFinite(bar.percent);
}

// A provider whose subscription has lapsed drops out of the widget entirely
// rather than sitting there as an empty column. fetch.mjs decides when that has
// happened and marks the block dormant; every zone below simply draws whichever
// providers are left, so one lapsing changes the layout and nothing else.
const CLAUDE_PROVIDER = { key: 'claude', title: 'Claude', shortWindowKey: 'session', showRateLimit: true };
const CODEX_PROVIDER = { key: 'codex', title: 'Codex', shortWindowKey: '5h', dimStaleBars: true };
const PROVIDERS = [CLAUDE_PROVIDER, CODEX_PROVIDER];

// group names the provider a column belongs to, so the Live list and the asides
// still find "claude" when there is more than one Claude column.
function providerEntry(provider, block, nowSec, extra = {}) {
  return {
    ...provider,
    group: provider.group ?? provider.key,
    color: provider.color ?? PROVIDER_COLORS[provider.key],
    block,
    view: providerGroupPresentation(block, nowSec, { ...provider, ...extra }),
  };
}

// Two or more Claude logins get a column each, named after the login. A login
// that can't be read shows its last reading, with windows since reset drawn empty.
function claudeLoginEntries(logins, nowSec) {
  return logins.map((login, index) => {
    const unreadable = login.unreadable === true;
    const block = unreadable ? { ...login, bars: agedBars(login.bars, nowSec) } : login;
    return providerEntry({
      ...CLAUDE_PROVIDER,
      key: `claude-${index}`,
      group: 'claude',
      title: typeof login.label === 'string' && login.label ? login.label : 'Claude',
      email: typeof login.email === 'string' ? login.email : null,
      color: CLAUDE_LOGIN_COLORS[index % CLAUDE_LOGIN_COLORS.length],
    }, block, nowSec, { unreadable, lastReadAt: login.last_read_at });
  });
}

function shownProviders(data, nowSec) {
  const logins = Array.isArray(data?.claude_logins) && data.claude_logins.length > 0
    ? data.claude_logins
    : null;
  if (!logins) {
    return PROVIDERS
      .filter(({ key }) => data?.[key]?.dormant !== true)
      .map((provider) => providerEntry(provider, data?.[provider.key], nowSec, {
        lastReadAt: data?.[provider.key]?.last_read_at,
      }));
  }
  const codex = data?.codex?.dormant === true
    ? []
    : [providerEntry({ ...CODEX_PROVIDER, asRow: logins.length > 1 }, data?.codex, nowSec)];
  return [...claudeLoginEntries(logins, nowSec), ...codex];
}

// Trimmed so a whole week reads '100%' rather than '100.0000%'.
function percentWidth(value) {
  return `${Number(value.toFixed(4))}%`;
}

function pieceShare(count, pieces) {
  return percentWidth((count * 100) / pieces);
}

// A paced track is cut into equal pieces, each a fair share of its window:
// Weekly into seven days, GitHub Actions into tenths of the month. The cuts
// are in the card's own colour, the same way the headline separates Claude from
// Codex. Pieces already begun sit brighter, and fill past them is drawn red.
function PacedTrack({ percent, pieces, started }) {
  const shareSoFar = started != null ? (started * 100) / pieces : null;
  const over = shareSoFar != null && percent > shareSoFar ? percent - shareSoFar : 0;
  const classes = ['ccu-track', 'is-days'];
  if (started != null) classes.push('is-paced');
  if (percent >= 100) classes.push('is-full');
  return (
    <div className={classes.join(' ')}>
      {started != null && <div className="ccu-allow" style={{ width: pieceShare(started, pieces) }} />}
      <div className="ccu-fill" style={{ width: percentWidth(percent) }} />
      {over > 0 && <div className="ccu-over" style={{ left: pieceShare(started, pieces), width: percentWidth(over) }} />}
      {Array.from({ length: pieces - 1 }, (_, index) => (
        <div key={index} className="ccu-day-cut" style={{ left: pieceShare(index + 1, pieces) }} />
      ))}
    </div>
  );
}

// ── Headline: the combined weekly figure ─────────────────────────────────────
function WeeklySummary({ providers, working }) {
  const view = weeklySummaryView(providers);
  const groupOf = Object.fromEntries(providers.map((provider) => [provider.key, provider.group]));
  return (
    <div className="ccu-weekly" data-motion="hero">
      <div className="ccu-hero">
        <span className="ccu-hero-value">{view.percent}%</span>
        <span className="ccu-hero-label">{view.label}</span>
      </div>
      {/* An empty share draws nothing, so no gap opens at the start of the track. */}
      <div className="ccu-stack">
        {view.segments.filter((segment) => segment.width > 0).map((segment) => (
          <div
            key={segment.key}
            className="ccu-stack-segment"
            data-segment={segment.key}
            data-working={working.includes(groupOf[segment.key]) || undefined}
            style={{ width: `${segment.width}%`, background: segment.color }}
          />
        ))}
      </div>
    </div>
  );
}

// ── Per-provider limit columns ───────────────────────────────────────────────
// motionKey names the bar for app/motion.js, the same on every refresh.
const SHOW_COUNTDOWN = new Set(['session', '5h', 'weekly']);

function ColumnBar({ bar, opacity = 1, placeholder = false, motionKey }) {
  const reported = reportsPercent(bar);
  const pct = reported ? Math.max(0, Math.min(100, bar.percent)) : 0;
  const nowSec = Date.now() / 1000;
  const countdown = SHOW_COUNTDOWN.has(bar.key) ? formatCountdown(bar.resets_at, nowSec) : null;
  const weekly = reported && bar.key === 'weekly';
  return (
    <div
      className={`ccu-meter ccu-level-${reported ? levelFor(pct) : 'none'}`}
      data-motion={placeholder ? undefined : motionKey}
      aria-hidden={placeholder || undefined}
      style={placeholder ? { visibility: 'hidden' } : { opacity }}
    >
      <div className="ccu-meter-line">
        <span className="ccu-meter-label">{bar.label}</span>
        <span className="ccu-meter-countdown">{countdown || ''}</span>
        <span
          className={reported ? 'ccu-meter-value' : 'ccu-meter-value is-none'}
          title={reported ? undefined : 'this account has no plan limits to report'}
        >
          {reported ? `${pct}%` : '—'}
        </span>
      </div>
      {weekly
        ? <PacedTrack percent={pct} pieces={WEEK_DAYS} started={weeklyDaysStarted(bar.resets_at, nowSec)} />
        : (
          <div className={reported && pct >= 100 ? 'ccu-track is-full' : 'ccu-track'}>
            {reported && <div className="ccu-fill" style={{ width: `${pct}%` }} />}
          </div>
        )}
    </div>
  );
}

// Short-window limits (Claude's session, Codex's 5-hour) show only while the
// 5-hour switch is on. Keep scoped model limits visible even at 0%, so Claude
// always shows every weekly allowance it reports.
function visibleBars(block, settings = DEFAULT_SETTINGS) {
  return (block?.bars || []).filter((b) => settings.fiveHour || (b.key !== 'session' && b.key !== '5h'));
}

const PLACEHOLDER_BAR = { key: 'placeholder', label: '—', percent: 0, resets_at: null };

// null marks a reserved-but-empty row, which renders as an invisible bar so it
// takes exactly the height of a real one.
function columnRows(bars, shortWindowKey, reserveShortWindow) {
  if (!reserveShortWindow) return bars;
  const short = bars.find((b) => b.key === shortWindowKey) ?? null;
  return [short, ...bars.filter((b) => b.key !== shortWindowKey)];
}

// A 310deg ring with a filled arrowhead, rather than the usual two-stroke
// elbow. This renders at 10-11px, where a stroked elbow collapses into a stray
// tick; a filled triangle stays a readable arrow at that size.
function ResetIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        d="M4.01 9.09A8.5 8.5 0 1 0 9.09 4.01"
      />
      <path fill="currentColor" d="M5.71 5.24 8.17 1.48 10.02 6.55Z" />
    </svg>
  );
}

// data-reset names the pill, so the desktop app can open just the one it points at.
function ResetCredits({
  resets, id, group, color, openReset,
}) {
  const view = formatResetCredits(resets, Date.now() / 1000);
  if (!view) return null;
  return (
    <span
      className={openReset === id ? 'ccu-reset is-open' : 'ccu-reset'}
      data-reset={id}
      data-group={group}
      style={{ '--ccu-reset-hue': color }}
    >
      <ResetIcon />
      <span className="ccu-reset-count">{view.value}</span>
      <span className="ccu-reset-tip">
        {/* Keyed by place: two resets ending the same minute read the same,
            and rows sharing a key piled up in the popover on every redraw. */}
        {view.lines.map((line, index) => (
          <div key={index} className="ccu-reset-line">
            <ResetIcon />
            {line}
          </div>
        ))}
      </span>
    </span>
  );
}

// A column names Codex's credits in a label of their own; the Codex row says
// "credits" after the count, since its header has no room for a label.
function asideText(provider, inColumn = false) {
  const group = provider.group ?? provider.key;
  if (group === 'claude') {
    const extra = provider.block?.extra_usage;
    if (!extra || !(extra.used_credits > 0 || extra.monthly_limit > 0)) return '';
    return `Extra ${formatUsdExact(extra.used_credits / 100)} of ${formatUsdExact(extra.monthly_limit / 100)}`;
  }
  if (group === 'codex') {
    const balance = provider.block?.credits_balance;
    const estimate = formatCodexCreditEstimate(balance);
    if (estimate == null) return '';
    return (
      <span className="ccu-credits">
        {inColumn && <span className="ccu-credits-label">Credits</span>}
        <span className="ccu-credits-count">{inColumn ? groupInteger(balance) : `${groupInteger(balance)} credits`}</span>
        <span className="ccu-credits-usd" title="About 4¢ per credit">{` · ${estimate}`}</span>
      </span>
    );
  }
  return '';
}

function ProviderColumn({
  title, color, group, block, view, bars, shortWindowKey, reserveShortWindow = false, aside = null,
  resetKey, openReset = null, email = null, motionKey, working = false,
}) {
  const rows = columnRows(bars, shortWindowKey, reserveShortWindow);
  const account = typeof block?.account === 'string' ? block.account : '';
  return (
    <div className="ccu-column" data-working={working || undefined}>
      <div className="ccu-column-head" title={email || undefined}>
        <span className="ccu-swatch" style={{ background: color }} />
        <span className="ccu-name">{title}</span>
        <span className="ccu-account" title={account || undefined}>{account}</span>
        <ResetCredits resets={block?.resets} id={resetKey} group={group} color={color} openReset={openReset} />
      </div>
      {bars.length > 0
        ? rows.map((b, index) => (b
          ? <ColumnBar key={b.key} bar={b} opacity={view.barOpacity} motionKey={`${motionKey}:${b.key}`} />
          : <ColumnBar key={`reserved-${index}`} bar={PLACEHOLDER_BAR} placeholder />))
        : <div className="ccu-empty">{view.empty}</div>}
      {aside ? <div className="ccu-aside">{aside}</div> : null}
    </div>
  );
}

// Claude's rolling session window and Codex's 5-hour window mean the same thing,
// so they share the first row and the Weekly bars stay level beneath them.
// Alone, a column has nothing to stay level with and reserves no row.
function ProviderColumns({ providers, openReset, working, settings }) {
  const columns = providers
    .filter((provider) => !provider.asRow)
    .map((provider) => ({ ...provider, bars: visibleBars(provider.block, settings) }));
  const reserveShortWindow = columns.length > 1
    && columns.some(({ bars, shortWindowKey }) => bars.some((b) => b.key === shortWindowKey));
  return (
    <div className="ccu-columns" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
      {columns.map((column) => {
        const { key, ...props } = column;
        return (
          <ProviderColumn
            key={key}
            motionKey={key}
            resetKey={key}
            {...props}
            reserveShortWindow={reserveShortWindow}
            aside={asideText(column, true)}
            openReset={openReset}
            working={working.includes(column.group)}
          />
        );
      })}
    </div>
  );
}

// A provider drawn as one full-width row instead of a column: name, plan,
// banked resets and credits on one line, then its bars at full width.
function ProviderRow({ provider, openReset, working, settings }) {
  if (!provider) return null;
  const { block, view, color, title } = provider;
  const bars = visibleBars(block, settings);
  const account = typeof block?.account === 'string' ? block.account : '';
  const aside = asideText(provider);
  return (
    <div className="ccu-row" data-working={working.includes(provider.group) || undefined}>
      <div className="ccu-column-head">
        <span className="ccu-swatch" style={{ background: color }} />
        <span className="ccu-name">{title}</span>
        <span className="ccu-row-account">{account}</span>
        <ResetCredits
          resets={block?.resets}
          id={provider.key}
          group={provider.group}
          color={color}
          openReset={openReset}
        />
        {aside ? <span className="ccu-row-aside">{aside}</span> : null}
      </div>
      {bars.length > 0
        ? bars.map((b) => <ColumnBar key={b.key} bar={b} opacity={view.barOpacity} motionKey={`${provider.key}:${b.key}`} />)
        : <div className="ccu-empty">{view.empty}</div>}
    </div>
  );
}

function NoticeIcon({ kind }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      {kind === 'limited'
        ? (
          <path
            d="M8 4.8V8l2.2 1.4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )
        : [
          <path key="bar" d="M8 4.7v4.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />,
          <circle key="dot" cx="8" cy="11.2" r="0.95" fill="currentColor" />,
        ]}
    </svg>
  );
}

// Full width under both columns, so "retry 3m" is never cut off by a narrow header.
function LimitNotices({ providers }) {
  const noticed = providers.filter(({ view }) => view.notice);
  if (noticed.length === 0) return null;
  return (
    <div className="ccu-notices">
      {noticed.map(({ key, view: { notice } }) => (
        <div key={key} className={`ccu-notice ccu-notice-${notice.kind}`}>
          <NoticeIcon kind={notice.kind} />
          <span className="ccu-notice-text">{notice.text}</span>
          {notice.detail && <span className="ccu-notice-detail">{notice.detail}</span>}
        </div>
      ))}
    </div>
  );
}

// ── GitHub Actions: this month's minutes against the plan's allowance ────────
function GitHubMark() {
  return (
    <svg className="ccu-gh-mark" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  );
}

function GitHubActionsLine({ github }) {
  const view = githubActionsView(github, Date.now() / 1000);
  if (!view) return null;
  return (
    <div className={`ccu-gh ccu-level-${view.level}${view.stale ? ' is-stale' : ''}`} title={view.title} data-motion="github">
      <div className="ccu-gh-head">
        <GitHubMark />
        <span className="ccu-name">GitHub Actions</span>
        <span className="ccu-meter-countdown">{`${view.countdown} · ${view.perDay}`}</span>
        <span className="ccu-gh-value">
          {`${view.used} / ${view.included}`}
          <span className="ccu-gh-unit"> min</span>
        </span>
      </div>
      <PacedTrack percent={view.percent} pieces={GITHUB_PIECES} started={view.piecesStarted} />
    </div>
  );
}

// ── Activity tray (live sessions + token totals) ─────────────────────────────
// Each provider wears its own app icon. Claude: the spark from the Claude
// app's own About window, cream on its coral tile. Codex is part of ChatGPT,
// so it wears the ChatGPT app icon: the dark knot on a light tile.
const ICONS = {
  claude: (
    <svg viewBox="0 0 248 248" aria-hidden="true">
      <path
        fill="#fdf7f5"
        d="M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z"
      />
    </svg>
  ),
  codex: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#1d1f26"
        d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"
      />
    </svg>
  ),
};

function tokenAsOfLabel(asOf) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(asOf || ''));
  if (!match) return null;
  const month = monthShortLabel(`${match[1]}-${match[2]}`);
  return month ? `${month} ${Number(match[3])}` : null;
}

function ActivityRow({ row, metric, month, liveWindow }) {
  const monthlyOk = metric?.ok && typeof metric.tokens === 'number' && Number.isFinite(metric.tokens);
  const asOf = tokenAsOfLabel(metric?.as_of);
  // Scope (local/account) lives in the tooltip only — it made the row too long.
  const sub = [row.detail, formatMonthlyNewActivity(metric, month)].filter(Boolean).join(' · ');
  const source = metric?.scope === 'local'
    ? 'this Mac only'
    : metric?.scope === 'account'
      ? 'account total, all machines'
      : metric?.scope === 'account+local'
        ? 'account total through yesterday, this Mac today'
        : null;
  // The new-token count always comes from this Mac's session files, so when the
  // total beside it does not, the tooltip has to say so — otherwise the two read
  // as a whole and its part when they cover different machines.
  const newTokens = typeof metric?.new_tokens === 'number' && Number.isFinite(metric.new_tokens)
    ? `${metric.new_tokens.toLocaleString()} not served from cache${metric.scope === 'local' ? '' : ', counted on this Mac'}`
    : null;
  const rawLiveTokens = typeof row.raw_window_tokens === 'number' && Number.isFinite(row.raw_window_tokens)
    ? `${row.raw_window_tokens.toLocaleString()} tokens including cached re-reads in the ${liveWindow}`
    : null;
  const title = [
    monthlyOk ? `${metric.tokens.toLocaleString()} tokens including cached re-reads` : null,
    source,
    newTokens,
    asOf,
    rawLiveTokens,
  ].filter(Boolean).join(' · ') || undefined;
  return (
    <div className={row.stale ? 'ccu-app is-stale' : 'ccu-app'}>
      <span className={`ccu-icon ccu-icon-${row.key}`}>{ICONS[row.key]}</span>
      <span className="ccu-app-text" title={title}>
        <span className="ccu-app-name">{row.label}</span>
        <span className="ccu-app-detail">{sub}</span>
      </span>
      <span className="ccu-app-value">{row.value}</span>
    </div>
  );
}

function Total({ label, tokens, title }) {
  return (
    <div className="ccu-total" title={title}>
      <div className="ccu-total-label">{label}</div>
      <div className="ccu-total-value">{formatTokenCount(tokens)}</div>
    </div>
  );
}

// A raw token count is dominated by cached context being re-read, so the totals
// lead with the tokens that were actually new and keep the all-in number, which
// is the one both providers price against, in the tooltip.
function totalTitle(newTokens, allTokens, suffix) {
  const all = typeof allTokens === 'number' && Number.isFinite(allTokens)
    ? ` · ${allTokens.toLocaleString()} including cached re-reads`
    : '';
  return `${newTokens.toLocaleString()} tokens ${suffix} that were not served from cache${all}`;
}

function Activity({ live, tokens, providerKeys, working }) {
  const view = liveSessionView(live, providerKeys);
  const month = monthShortLabel(tokens?.month);
  const day = tokens?.day;
  const metricFor = { claude: tokens?.claude, codex: tokens?.codex };
  // Only the providers still on screen. A total that insisted on a dropped one
  // would blank itself for good rather than for the moment it is missing.
  const shown = providerKeys.map((key) => metricFor[key]);
  const dailyNew = combinedDailyNewTokens(shown, day);
  const monthlyNew = combinedMonthlyNewTokens(shown);
  return (
    <div className="ccu-tray">
      {(dailyNew !== null || monthlyNew !== null) && (
        <div className="ccu-totals">
          {dailyNew !== null && (
            <Total
              label="Today"
              tokens={dailyNew}
              title={totalTitle(dailyNew, combinedDailyTokenTotal(shown, day), 'today')}
            />
          )}
          {monthlyNew !== null && (
            <Total
              label={monthLongLabel(tokens?.month) || 'Month'}
              tokens={monthlyNew}
              title={totalTitle(monthlyNew, combinedMonthlyTokenTotal(shown), 'this month')}
            />
          )}
        </div>
      )}
      <div className="ccu-live-head">
        {providerKeys.some((key) => working.includes(key)) && <span className="ccu-live-dot" />}
        <span>Live</span>
        <span className="ccu-live-rule" />
        <span className="ccu-live-window">{view.window}</span>
        <span className="ccu-live-total">{view.header === 'idle' ? 'Idle' : view.header}</span>
      </div>
      {view.rows.map((row) => (
        <ActivityRow key={row.key} row={row} metric={metricFor[row.key]} month={month} liveWindow={view.window} />
      ))}
    </div>
  );
}

const AGENT_COLOR = { claude: 'var(--ccu-claude)', codex: 'var(--ccu-codex)' };

function patch(dispatch, next) {
  if (typeof dispatch === 'function') dispatch({ type: 'ccu', patch: next });
}

function FaceSwitch({ face, dispatch }) {
  const choose = (next) => {
    if (next === face) return;
    patch(dispatch, { face: next, hover: null, rangeOpen: false });
  };
  return (
    <div className="ccu-switch" role="tablist">
      <button type="button" role="tab" aria-selected={face === 'limits'} className={face === 'limits' ? 'is-on' : ''} onClick={() => choose('limits')}>Limits</button>
      <button type="button" role="tab" aria-selected={face === 'spend'} className={face === 'spend' ? 'is-on' : ''} onClick={() => choose('spend')}>Spend</button>
    </div>
  );
}

function toggleHidden(hidden, agent) {
  const current = Array.isArray(hidden) ? hidden.filter((key) => key === 'claude' || key === 'codex') : [];
  if (current.includes(agent)) return current.filter((key) => key !== agent);
  if (current.length >= 1) return current;
  return [...current, agent];
}

function RankList({ title, items, colorFor }) {
  if (!items.length) return null;
  const max = items.reduce((peak, item) => Math.max(peak, item.value), 0);
  return (
    <div className="ccu-block">
      <div className="ccu-kicker">{title}</div>
      {items.map((item) => {
        const width = max > 0 && item.value > 0 ? Math.max(2, (100 * item.value) / max) : 0;
        return (
          <div key={`${item.agent || 'project'}|${item.name}`} className="ccu-line" title={`${formatUsd(item.usd)} · ${formatTokenCount(item.tokens)}`}>
            <div className="ccu-line-top">
              {item.agent && <span className="ccu-dot" style={{ background: AGENT_COLOR[item.agent] }} />}
              <span className="ccu-line-name">{item.name}</span>
              <span className="ccu-line-share">{item.share}%</span>
              <span className="ccu-line-val">{item.label}</span>
            </div>
            <div className="ccu-line-track">
              <div className="ccu-line-fill" style={{ width: `${width}%`, background: colorFor(item) }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function SpendChart({ view, hover, dispatch }) {
  const { chart, rows } = view;
  const hoverIndex = Number.isInteger(hover) && hover >= 0 && hover < rows.length ? hover : null;
  const pointIndex = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
    return chartIndex(ratio, rows.length);
  };
  const selectedIndex = view.selected ? rows.findIndex((row) => row.day === view.selected.day) : -1;
  const tip = hoverIndex == null ? null : rows[hoverIndex];
  const tipX = hoverIndex == null ? 0 : chart.xOf[hoverIndex];
  return (
    <div
      className="ccu-plot"
      onMouseMove={(event) => {
        const index = pointIndex(event);
        if (index !== hoverIndex) patch(dispatch, { hover: index });
      }}
      onMouseLeave={() => { if (hoverIndex != null) patch(dispatch, { hover: null }); }}
      onClick={(event) => {
        const index = pointIndex(event);
        const day = rows[index]?.day ?? null;
        patch(dispatch, { hover: index, selected: view.selected?.day === day ? null : day });
      }}
    >
      <svg viewBox={`0 0 ${chart.width} ${chart.height}`} preserveAspectRatio="none" style={{ height: chart.height }}>
        <defs>
          {chart.bands.map((band) => (
            <linearGradient key={band.agent} id={`ccu-fill-${band.agent}`} x1="0" y1="0" x2="0" y2="1" gradientUnits="objectBoundingBox">
              <stop offset="0%" stopColor={AGENT_COLOR[band.agent]} stopOpacity="0.45" />
              <stop offset="100%" stopColor={AGENT_COLOR[band.agent]} stopOpacity="0.03" />
            </linearGradient>
          ))}
        </defs>
        {chart.grid.map((y) => (
          <line key={y} x1="0" y1={y} x2={chart.width} y2={y} stroke="var(--ccu-hair)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        ))}
        {chart.bands.map((band) => (
          <path key={`${band.agent}-fill`} d={band.fill} fill={`url(#ccu-fill-${band.agent})`} />
        ))}
        {chart.bands.map((band) => (
          <path key={`${band.agent}-line`} d={band.line} fill="none" stroke={AGENT_COLOR[band.agent]} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        ))}
        {selectedIndex >= 0 && (
          <line x1={chart.xOf[selectedIndex]} y1="1" x2={chart.xOf[selectedIndex]} y2={chart.height - 1} stroke="var(--ccu-ink-2)" strokeDasharray="3 3" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        )}
        {hoverIndex != null && chart.bands.map((band) => (
          <circle key={`${band.agent}-dot`} cx={band.points[hoverIndex].x} cy={band.points[hoverIndex].y} r="3" fill={AGENT_COLOR[band.agent]} stroke="var(--ccu-card)" strokeWidth="1.5" />
        ))}
      </svg>
      {tip && (
        <div className="ccu-float" style={{ left: `${Math.min(78, Math.max(22, (tipX / chart.width) * 100))}%`, top: 8 }}>
          <div className="ccu-float-h">{longDay(tip.day)}</div>
          {chart.bands.map((band) => (
            <div key={band.agent} className="ccu-float-row">
              <span className="ccu-dot" style={{ background: AGENT_COLOR[band.agent] }} />
              <span>{band.agent === 'claude' ? 'Claude' : 'Codex'}</span>
              <b>{formatUsd(tip[band.agent]?.usd)} · {formatTokenCount(tip[band.agent]?.tokens)}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SpendFace({ payload, ui, absent = [], dispatch }) {
  const view = buildSpendView(payload, {
    metric: ui.metric,
    days: ui.days,
    hidden: ui.hidden,
    selected: ui.selected,
    absent,
  });
  if (!view.ok) {
    return (
      <div className="ccu-top">
        <FaceSwitch face="spend" dispatch={dispatch} />
        <div className="ccu-empty">{view.error || 'No local session logs in this window'}</div>
      </div>
    );
  }
  const chooseRange = (days) => {
    const count = spendWindowDays(days);
    const visible = (payload?.days || []).slice(-count);
    const selected = visible.some((row) => row.day === ui.selected) ? ui.selected : null;
    patch(dispatch, { days: count, selected, hover: null, rangeOpen: false });
  };
  const currentRange = SPEND_RANGES.find((range) => range.days === view.dayCount) || SPEND_RANGES[1];
  return (
    <div className="ccu-top">
      <FaceSwitch face="spend" dispatch={dispatch} />
      <div className="ccu-spend-value">
        {view.approximate && view.star ? '~' : ''}
        {view.hero}
        {view.star && <span className="ccu-star">*</span>}
      </div>
      <div className="ccu-spend-note">{view.note}</div>
      {view.yours && <div className="ccu-yours">{view.yours}</div>}
      {ui.rangeOpen && (
        <button type="button" className="ccu-range-backdrop" aria-label="Close range" onClick={() => patch(dispatch, { rangeOpen: false })} />
      )}
      <div className="ccu-controls">
        <div className="ccu-seg">
          <button type="button" className={view.metric === 'usd' ? 'is-on' : ''} onClick={() => patch(dispatch, { metric: 'usd', hover: null })}>Cost</button>
          <button type="button" className={view.metric === 'tokens' ? 'is-on' : ''} onClick={() => patch(dispatch, { metric: 'tokens', hover: null })}>Tokens</button>
        </div>
        <div className="ccu-range">
          <button
            type="button"
            className="ccu-range-btn"
            aria-label="Range"
            aria-expanded={ui.rangeOpen ? 'true' : 'false'}
            onClick={() => patch(dispatch, { rangeOpen: !ui.rangeOpen, hover: null })}
          >
            {currentRange.label}
            <svg viewBox="0 0 8 8" aria-hidden="true">
              <path d="M1 2.6 L4 5.4 L7 2.6" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {ui.rangeOpen && (
            <div className="ccu-range-menu" role="listbox">
              {SPEND_RANGES.map((range) => (
                <button
                  key={range.days}
                  type="button"
                  role="option"
                  aria-selected={range.days === view.dayCount}
                  className={range.days === view.dayCount ? 'is-on' : ''}
                  onClick={() => chooseRange(range.days)}
                >
                  {range.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="ccu-agents">
        {view.agents.map((agent) => (
          <button
            key={agent.key}
            type="button"
            className={agent.off ? 'ccu-agent is-off' : 'ccu-agent'}
            onClick={() => patch(dispatch, { hidden: toggleHidden(ui.hidden, agent.key), hover: null })}
          >
            <span className="ccu-dot" style={{ background: AGENT_COLOR[agent.key] }} />
            <span className="ccu-agent-name">{agent.label}</span>
            <span className="ccu-agent-val">{agent.value}</span>
            <span className="ccu-agent-share">{agent.share}%</span>
          </button>
        ))}
      </div>
      <SpendChart view={view} hover={ui.hover} dispatch={dispatch} />
      <div className="ccu-x">
        {view.chart.ticks.map((tick) => <span key={tick.day}>{tick.label}</span>)}
      </div>
      {view.selected && (
        <div className="ccu-day">
          <div className="ccu-day-h">
            {longDay(view.selected.day)}
            <button type="button" className="ccu-day-x" aria-label="Clear selected day" onClick={() => patch(dispatch, { selected: null })}>×</button>
          </div>
          {view.agents.filter((agent) => !agent.off).map((agent) => (
            <div key={agent.key} className="ccu-day-row">
              <span className="ccu-dot" style={{ background: AGENT_COLOR[agent.key] }} />
              <span>{agent.label}</span>
              <span>{formatUsd(view.selected[agent.key].usd)} · {formatTokenCount(view.selected[agent.key].tokens)}</span>
            </div>
          ))}
          <div className="ccu-day-total">
            {formatUsd(view.agents.reduce((sum, agent) => sum + view.selected[agent.key].usd, 0))}
            {' · '}
            {formatTokenCount(view.agents.reduce((sum, agent) => sum + view.selected[agent.key].tokens, 0))}
          </div>
        </div>
      )}
      <div className="ccu-stats">
        <div><span className="ccu-stat-label">Processed</span><span className="ccu-stat-value">{view.stats.processed}</span></div>
        <div><span className="ccu-stat-label">Cached input</span><span className="ccu-stat-value">{view.stats.cached} · {view.stats.cachedShare}%</span></div>
        <div><span className="ccu-stat-label">Uncached input</span><span className="ccu-stat-value">{view.stats.uncached}</span></div>
        <div><span className="ccu-stat-label">Output</span><span className="ccu-stat-value">{view.stats.output}</span></div>
      </div>
      <div className="ccu-save">
        <span className="ccu-save-label">Cache savings</span>
        <span className="ccu-save-value">{view.stats.savings} · {view.stats.multiple}x</span>
      </div>
      <RankList title="Models" items={view.models} colorFor={(item) => AGENT_COLOR[item.agent]} />
      <RankList title="Projects" items={view.projects} colorFor={() => 'var(--ccu-ink-3)'} />
      <div className="ccu-fine">{view.footnote}</div>
    </div>
  );
}

// The resets pill an element sits in, by name, or null outside every pill.
export const resetUnderPointer = (element) => element?.closest?.('.ccu-reset')?.dataset?.reset ?? null;

export const render = (state, dispatch) => {
  const output = state?.output;
  let data;
  try { data = JSON.parse(output); } catch (e) {
    return <Card><div className="ccu-loading">loading…</div></Card>;
  }
  // Services this Mac has never had set up. With neither, there is nothing to show.
  const absent = PROVIDERS.map(({ key }) => key).filter((key) => data?.[key]?.not_set_up === true);
  if (absent.length === PROVIDERS.length) {
    return (
      <Card>
        <div className="ccu-top">
          <div className="ccu-empty">{NOTHING_SET_UP}</div>
          <GitHubActionsLine github={data.github} />
        </div>
      </Card>
    );
  }
  const face = state?.face === 'spend' ? 'spend' : 'limits';
  if (face === 'spend') {
    return (
      <Card>
        <SpendFace payload={data.spend} ui={state || {}} absent={absent} dispatch={dispatch} />
      </Card>
    );
  }
  const shown = shownProviders(data, Date.now() / 1000);
  const working = workingProviders(data.live_sessions);
  const settings = cardSettings(state?.settings);
  return (
    <Card>
      <div className="ccu-top">
        <FaceSwitch face="limits" dispatch={dispatch} />
        <WeeklySummary providers={shown} working={working} />
        <ProviderColumns
          providers={shown}
          openReset={state?.openReset ?? null}
          working={working}
          settings={settings}
        />
        <ProviderRow
          provider={shown.find((provider) => provider.asRow)}
          openReset={state?.openReset ?? null}
          working={working}
          settings={settings}
        />
        <GitHubActionsLine github={data.github} />
        <LimitNotices providers={shown} />
      </div>
      <Activity
        live={data.live_sessions}
        tokens={data.token_activity}
        providerKeys={[...new Set(shown.map((p) => p.group))]}
        working={working}
      />
    </Card>
  );
};
