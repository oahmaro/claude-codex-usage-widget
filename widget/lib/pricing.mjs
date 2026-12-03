// Public API list prices, in USD per million tokens. Subscription usage is
// priced at these rates so the widget can say what the same work would have
// cost on the API. The figure is an estimate, never a bill.
// Longest-prefix match on the lowercased model id. An unknown model uses the
// agent's cheapest rate and is marked approximate.

export const PRICING_TABLE_UPDATED = '2026-10-21';

export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_5M_MULTIPLIER = 1.25;
export const CACHE_WRITE_1H_MULTIPLIER = 2;

const CLAUDE_RATES = {
  'claude-fable-5-1': { inputPerM: 10, outputPerM: 50, cacheReadPerM: 0.25 },
  'claude-mythos-5-1': { inputPerM: 10, outputPerM: 50, cacheReadPerM: 0.25 },
  'claude-fable-5': { inputPerM: 10, outputPerM: 50 },
  'claude-mythos': { inputPerM: 10, outputPerM: 50 },
  // Opus 5.5 (2026-09-22) is $4/$20, and cache reads are $0.20/M rather than 0.1x.
  // The longer prefix keeps it from inheriting Opus 5's $5/$25 rate.
  'claude-opus-5-5': { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2 },
  'claude-opus-5': { inputPerM: 5, outputPerM: 25 },
  'claude-opus-4-8': { inputPerM: 5, outputPerM: 25 },
  'claude-opus-4-7': { inputPerM: 5, outputPerM: 25 },
  'claude-opus-4-6': { inputPerM: 5, outputPerM: 25 },
  'claude-opus-4-5': { inputPerM: 5, outputPerM: 25 },
  'claude-opus-4': { inputPerM: 15, outputPerM: 75 },
  'claude-sonnet-5': { inputPerM: 2, outputPerM: 10 },
  'claude-sonnet-4': { inputPerM: 3, outputPerM: 15 },
  'claude-haiku-4-5': { inputPerM: 1, outputPerM: 5 },
  'claude-3-5-haiku': { inputPerM: 0.8, outputPerM: 4 },
};

const CODEX_RATES = {
  'gpt-6-astra': { inputPerM: 10, outputPerM: 50 },
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  // GPT-6.1 Sol cache reads are $0.10/M (5% of input), rather than the shared 10%.
  'gpt-6.1-sol': { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1 },
  // Sol and Luna launched 2026-09-27 at half the GPT-5.6 promotional rates.
  // Cache reads stay 0.1x and cache writes 1.25x, so the shared multipliers apply.
  'gpt-6-sol': { inputPerM: 2, outputPerM: 10 },
  'gpt-6-luna': { inputPerM: 0.1, outputPerM: 0.5 },
  'gpt-5.6-sol': { inputPerM: 4, outputPerM: 20 },
  'gpt-5.6-terra': { inputPerM: 2, outputPerM: 12 },
  'gpt-5.6-luna': { inputPerM: 0.2, outputPerM: 1.2 },
  'gpt-5.6': { inputPerM: 4, outputPerM: 20 },
  'gpt-5.3-codex': { inputPerM: 1.75, outputPerM: 14 },
  'gpt-5.3': { inputPerM: 1.75, outputPerM: 14 },
  'gpt-5-codex': { inputPerM: 1.25, outputPerM: 10 },
  'gpt-5': { inputPerM: 1.25, outputPerM: 10 },
  'gpt-4.1': { inputPerM: 2, outputPerM: 8 },
  'gpt-4o': { inputPerM: 2.5, outputPerM: 10 },
};

const RATES = { claude: CLAUDE_RATES, codex: CODEX_RATES };

function cheapest(agent) {
  let best = null;
  for (const rate of Object.values(RATES[agent])) {
    if (!best || rate.inputPerM + rate.outputPerM < best.inputPerM + best.outputPerM) {
      best = rate;
    }
  }
  return best;
}

export function matchModelRate(agent, model) {
  const table = RATES[agent];
  const normalized = String(model || '').toLowerCase();
  const slash = normalized.lastIndexOf('/');
  const candidates = slash >= 0 && slash < normalized.length - 1
    ? [normalized, normalized.slice(slash + 1)]
    : [normalized];
  let best = null;
  for (const candidate of candidates) {
    for (const [prefix, rate] of Object.entries(table)) {
      if (candidate.startsWith(prefix) && (!best || prefix.length > best.prefix.length)) {
        best = { prefix, rate };
      }
    }
  }
  if (best) return { ...best.rate, approximate: false };
  return { ...cheapest(agent), approximate: true };
}

function cacheReadPerM(rate) {
  return rate.cacheReadPerM ?? rate.inputPerM * CACHE_READ_MULTIPLIER;
}

export function costUsd(rate, tokens) {
  return (
    (tokens.uncached / 1e6) * rate.inputPerM
    + (tokens.output / 1e6) * rate.outputPerM
    + (tokens.cached / 1e6) * cacheReadPerM(rate)
    + (tokens.cacheWrite5m / 1e6) * rate.inputPerM * CACHE_WRITE_5M_MULTIPLIER
    + (tokens.cacheWrite1h / 1e6) * rate.inputPerM * CACHE_WRITE_1H_MULTIPLIER
  );
}

export function cacheSavingsUsd(rate, tokens) {
  return (tokens.cached / 1e6) * (rate.inputPerM - cacheReadPerM(rate));
}

function titleWord(word) {
  if (!word) return '';
  if (word.toLowerCase() === 'gpt') return 'GPT';
  return word.charAt(0).toUpperCase() + word.slice(1);
}

// "claude-opus-4-6" → "Opus 4.6", "gpt-5.3-codex" → "GPT-5.3 Codex".
export function displayModel(model) {
  let bare = String(model || '').trim();
  const slash = bare.lastIndexOf('/');
  if (slash >= 0) bare = bare.slice(slash + 1);
  bare = bare.replace(/-\d{8}$/, '');
  if (!bare) return 'Unknown';
  const lower = bare.toLowerCase();
  if (lower.startsWith('claude-')) {
    const parts = bare.slice('claude-'.length).split('-').filter(Boolean);
    const wordIndex = parts.findIndex((part) => /[a-z]/i.test(part));
    if (wordIndex < 0) return bare;
    const version = parts.filter((_, index) => index !== wordIndex).join('.');
    const family = titleWord(parts[wordIndex]);
    return version ? `${family} ${version}` : family;
  }
  if (lower.startsWith('gpt-')) {
    const parts = bare.split('-');
    const version = parts[1] || '';
    const rest = parts.slice(2).map(titleWord).join(' ');
    return rest ? `GPT-${version} ${rest}` : `GPT-${version || bare}`;
  }
  return bare;
}
