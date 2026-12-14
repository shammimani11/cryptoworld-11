'use strict';

/*
 * Cryptoworld 11 — standalone web app, SINGLE-FILE build for deployment
 * (e.g. Render). Zero dependencies: Node.js built-ins only.
 *
 * This file is a self-contained merge of the multi-file skeleton in ../ :
 *   - lib/store.js      (accounts, scrypt passwords, cookie sessions)
 *   - lib/botEngine.js  (locked settings + stub scan)
 *   - public/*          (pages + styles, embedded below as ASSETS)
 *   - server.js         (HTTP server + API)
 *
 * Data store: a JSON file at process.env.DATA_FILE, or ./data/users.json
 * next to this file. Note: on hosts with an ephemeral filesystem (Render
 * free tier) the file resets on redeploy/restart — acceptable for this
 * stage; a real database comes later.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Store (inlined from lib/store.js)
// ---------------------------------------------------------------------------

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'users.json');

function storeLoad() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return { users: parsed.users || [], sessions: parsed.sessions || {} };
  } catch {
    return { users: [], sessions: {} };
  }
}

function storeSave(db) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// Password hashing: scrypt with a per-user random salt (Node built-in, no deps).
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const hash = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

function findUserByEmail(db, email) {
  const needle = String(email || '').trim().toLowerCase();
  return db.users.find((u) => u.email === needle) || null;
}

function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { userId, createdAt: new Date().toISOString() };
  return token;
}

function userForSession(db, token) {
  if (!token || !db.sessions[token]) return null;
  return db.users.find((u) => u.id === db.sessions[token].userId) || null;
}

const store = {
  load: storeLoad,
  save: storeSave,
  hashPassword,
  verifyPassword,
  findUserByEmail,
  createSession,
  userForSession,
  DATA_FILE,
};

// ---------------------------------------------------------------------------
// Bot engine stub (inlined from lib/botEngine.js)
// ---------------------------------------------------------------------------

// Platform default strategy settings — the starting point every new
// account gets. Each user can edit their own copy (see defaultSettings
// below); these constants remain only as the defaults.
const LOCKED_SETTINGS = Object.freeze({
  directions: Object.freeze(['long', 'short']), // bot trades both ways
  entryPct: 2, // enter on a ±2% move
  takeProfitPct: 3, // TP +3%
  stopLossPct: -1.5, // SL −1.5%
  tradeUsd: 25, // $25 per trade
  maxPositions: 3,
  scanIntervalMinutes: 5, // server-side scans every 5 minutes
});

function getSettings() {
  return LOCKED_SETTINGS;
}

/**
 * Stub scan. In the full build this reads prices for each live account,
 * checks the ±2% entry rule against LOCKED_SETTINGS, and places orders
 * through the user's own trade-only Hyperliquid API key.
 * Skeleton pass: no network, no orders — just reports what it would do.
 */
function runScanOnce(accounts = [], userSettings = null) {
  const eligible = accounts.filter((a) => a && a.mode === 'live' && a.proAccess && a.walletConnected);
  let note = 'Stub scan — strategy engine not wired to Hyperliquid in the skeleton pass.';
  if (userSettings && Array.isArray(userSettings.coins) && userSettings.coins.length) {
    const dirLabel = (d) => (d === 'both' ? 'long+short' : d);
    const parts = userSettings.coins
      .slice(0, 3)
      .map(
        (c) =>
          c.symbol + ' $' + c.amountUsd + '/trade, take profit +' + c.takeProfitPct +
          '%, stop loss −' + c.stopLossPct + '%, ' + dirLabel(c.direction)
      );
    if (userSettings.coins.length > 3) parts.push('+' + (userSettings.coins.length - 3) + ' more');
    note += ' Your saved settings: max ' + userSettings.maxPositions + ' positions; ' + parts.join('; ') + '.';
  }
  return {
    at: new Date().toISOString(),
    settings: LOCKED_SETTINGS,
    accountsChecked: accounts.length,
    accountsEligible: eligible.length,
    ordersPlaced: 0,
    note,
  };
}

const bot = { LOCKED_SETTINGS, getSettings, runScanOnce };

// ---------------------------------------------------------------------------
// Markets (live Hyperliquid prices) + per-user strategy settings
// ---------------------------------------------------------------------------

// Featured markets, shown first in the app, in display order. BTC/ETH/SOL/
// DOGE/XRP are in Hyperliquid's main perp universe; the rest are xyz HIP-3
// stock perps. The full market list (see fetchMarkets) covers every perp on
// Hyperliquid — "featured" is only a display/ordering flag.
const KNOWN_MARKETS = ['BTC', 'ETH', 'SOL', 'DOGE', 'XRP', 'TSLA', 'META', 'GOOGL', 'NVDA', 'AMD', 'MU', 'ANT'];
const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';

// ~10s cache so polling pages never hammer the upstream API.
let marketsCache = { at: 0, data: null };
const MARKETS_CACHE_MS = 10 * 1000;
// Symbols that live on the xyz dex. Their market entries are stored under
// the bare symbol (prefix stripped), but some Hyperliquid calls — candles
// in particular — need the "xyz:" prefix back. Populated by fetchMarkets.
let xyzSymbolSet = new Set();

async function hlInfo(body) {
  const res = await fetch(HL_INFO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('Hyperliquid info request failed: HTTP ' + res.status);
  return res.json();
}

// metaAndAssetCtxs returns [meta, ctxs]; ctxs[i] lines up with meta.universe[i].
function collectMarkets(metaAndCtxs, into) {
  if (!Array.isArray(metaAndCtxs) || !metaAndCtxs[0] || !Array.isArray(metaAndCtxs[1])) return;
  const universe = metaAndCtxs[0].universe || [];
  const ctxs = metaAndCtxs[1];
  universe.forEach((asset, i) => {
    const ctx = ctxs[i];
    if (!asset || !ctx || asset.isDelisted) return;
    // HIP-3 dex assets may come back prefixed, e.g. "xyz:TSLA" — keep the tail.
    const symbol = String(asset.name || '').split(':').pop().toUpperCase();
    if (!symbol || into[symbol]) return;
    const mark = parseFloat(ctx.markPx);
    const prevDay = parseFloat(ctx.prevDayPx);
    if (!Number.isFinite(mark)) return;
    into[symbol] = {
      symbol,
      price: mark,
      change24hPct: Number.isFinite(prevDay) && prevDay > 0 ? ((mark - prevDay) / prevDay) * 100 : null,
      volume24h: ctx.dayNtlVlm != null && Number.isFinite(parseFloat(ctx.dayNtlVlm)) ? parseFloat(ctx.dayNtlVlm) : null,
      featured: KNOWN_MARKETS.includes(symbol),
    };
  });
}

async function fetchMarkets() {
  const now = Date.now();
  if (marketsCache.data && now - marketsCache.at < MARKETS_CACHE_MS) return marketsCache.data;
  const found = {};
  collectMarkets(await hlInfo({ type: 'metaAndAssetCtxs' }), found);
  const xyzFound = {};
  try {
    collectMarkets(await hlInfo({ type: 'metaAndAssetCtxs', dex: 'xyz' }), xyzFound);
  } catch {
    // xyz universe unavailable — serve the main universe on its own.
  }
  // Remember which symbols came from the xyz dex, then merge — on overlap
  // the main-universe entry wins, matching the old single-map behaviour.
  xyzSymbolSet = new Set(Object.keys(xyzFound));
  for (const [symbol, entry] of Object.entries(xyzFound)) {
    if (!found[symbol]) found[symbol] = entry;
  }
  // Featured first, in their set order; everything else by 24h volume.
  const featured = KNOWN_MARKETS.filter((s) => found[s]).map((s) => found[s]);
  const rest = Object.values(found)
    .filter((m) => !m.featured)
    .sort((a, b) => (b.volume24h || 0) - (a.volume24h || 0));
  const markets = [...featured, ...rest];
  marketsCache = { at: now, data: markets };
  return markets;
}

// Set of every tradable symbol, from the same cached list /api/markets serves.
async function universeSymbols() {
  const markets = await fetchMarkets();
  return new Set(markets.map((m) => m.symbol));
}

// ---------------------------------------------------------------------------
// Candles (chart data from Hyperliquid candleSnapshot)
// ---------------------------------------------------------------------------

const CANDLE_INTERVALS = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
};
const candlesCache = new Map(); // "SYMBOL|interval" -> { at, data }
const CANDLES_CACHE_MS = 15 * 1000;

async function fetchCandles(symbol, interval) {
  const key = symbol + '|' + interval;
  const now = Date.now();
  const hit = candlesCache.get(key);
  if (hit && now - hit.at < CANDLES_CACHE_MS) return hit.data;
  const intervalMs = CANDLE_INTERVALS[interval];
  const request = (coin) =>
    hlInfo({
      type: 'candleSnapshot',
      req: { coin, interval, startTime: now - intervalMs * 100, endTime: now },
    });
  // The bare symbol can fail outright (Hyperliquid answers HTTP 500 for a
  // main-universe candle request on an xyz market), not just come back
  // empty — treat both the same and retry with the prefix.
  let raw = null;
  try {
    raw = await request(symbol);
  } catch {
    raw = null;
  }
  if ((!Array.isArray(raw) || raw.length === 0) && xyzSymbolSet.has(symbol)) {
    // xyz markets are stored bare (e.g. TSLA) but their candles live under
    // the prefixed name (xyz:TSLA).
    raw = await request('xyz:' + symbol);
  }
  if (!Array.isArray(raw)) throw new Error('Candle request failed for ' + symbol);
  const candles = (Array.isArray(raw) ? raw : [])
    .slice(-100)
    .map((c) => ({
      t: Number(c.t),
      o: parseFloat(c.o),
      h: parseFloat(c.h),
      l: parseFloat(c.l),
      c: parseFloat(c.c),
    }))
    .filter((c) => Number.isFinite(c.o) && Number.isFinite(c.h) && Number.isFinite(c.l) && Number.isFinite(c.c));
  candlesCache.set(key, { at: now, data: candles });
  return candles;
}

// ---------------------------------------------------------------------------
// Portfolio (paper balance + live Hyperliquid balances/positions)
// ---------------------------------------------------------------------------

// Every account starts with this much paper (practice) money. The paper
// engine is still a stub, so this is a tracked starting balance only —
// no paper positions or trades are invented anywhere.
const PAPER_BALANCE_DEFAULT_USD = 10000;
const WALLET_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

// ~15s cache per address so the dashboard's refresh cycle never hammers
// the upstream API.
const portfolioCache = new Map(); // lowercase address -> { at, data }
const PORTFOLIO_CACHE_MS = 15 * 1000;

function hlNum(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function parseHlPositions(state) {
  const list = state && Array.isArray(state.assetPositions) ? state.assetPositions : [];
  const out = [];
  for (const entry of list) {
    const pos = entry && entry.position;
    if (!pos) continue;
    const size = hlNum(pos.szi);
    if (size === 0) continue;
    out.push({
      coin: String(pos.coin || ''),
      size,
      entryPx: hlNum(pos.entryPx),
      unrealizedPnl: hlNum(pos.unrealizedPnl),
      positionValue: hlNum(pos.positionValue),
    });
  }
  return out;
}

// Live balances for one wallet: core perps + xyz (stock) perps + spot USDC,
// read server-side from Hyperliquid. Any upstream failure collapses to a
// plain "balance unavailable" marker instead of failing the caller.
async function fetchLivePortfolio(address) {
  const key = address.toLowerCase();
  const now = Date.now();
  const hit = portfolioCache.get(key);
  if (hit && now - hit.at < PORTFOLIO_CACHE_MS) return hit.data;
  let data;
  try {
    const [core, xyz, spot] = await Promise.all([
      hlInfo({ type: 'clearinghouseState', user: address }),
      hlInfo({ type: 'clearinghouseState', user: address, dex: 'xyz' }),
      hlInfo({ type: 'spotClearinghouseState', user: address }),
    ]);
    let spotUsdc = 0;
    const balances = spot && Array.isArray(spot.balances) ? spot.balances : [];
    for (const b of balances) {
      if (b && b.coin === 'USDC') spotUsdc = hlNum(b.total);
    }
    data = {
      address,
      perpAccountValueUsd:
        hlNum(core && core.marginSummary && core.marginSummary.accountValue) +
        hlNum(xyz && xyz.marginSummary && xyz.marginSummary.accountValue),
      withdrawableUsd: hlNum(core && core.withdrawable) + hlNum(xyz && xyz.withdrawable),
      spotUsdc,
      positions: [...parseHlPositions(core), ...parseHlPositions(xyz)],
    };
  } catch {
    data = { address, error: 'balance unavailable' };
  }
  portfolioCache.set(key, { at: now, data });
  return data;
}

// Per-user strategy settings. The old locked constants are now just the
// defaults every new account starts from; each user can edit their own —
// and every coin gets its OWN amount / take-profit / stop-loss / direction.
// Shape: { maxPositions, coins: [{ symbol, amountUsd, takeProfitPct,
// stopLossPct, direction }] }. Max positions stays account-wide.
const COIN_DEFAULTS = Object.freeze({
  amountUsd: LOCKED_SETTINGS.tradeUsd, // 25
  takeProfitPct: LOCKED_SETTINGS.takeProfitPct, // 3
  stopLossPct: Math.abs(LOCKED_SETTINGS.stopLossPct), // 1.5
  direction: 'both', // 'long' | 'short' | 'both'
});

function defaultCoin(symbol) {
  return { symbol, ...COIN_DEFAULTS };
}

function defaultSettings() {
  return {
    maxPositions: LOCKED_SETTINGS.maxPositions, // 3
    coins: ['BTC', 'ETH', 'SOL'].map(defaultCoin),
  };
}

// Normalizes whatever is stored on the user into the current per-coin
// shape. MIGRATION: the previous shape kept coins as a plain string array
// plus one shared block (tradeUsd / takeProfitPct / stopLossPct /
// direction) — each coin inherits those shared values.
function normalizeSettings(s) {
  if (!s || typeof s !== 'object' || !Array.isArray(s.coins)) return defaultSettings();
  const isNewShape = s.coins.length > 0 && typeof s.coins[0] === 'object' && s.coins[0] !== null;
  if (isNewShape) {
    return {
      maxPositions: s.maxPositions,
      coins: s.coins.map((c) => ({
        symbol: String(c.symbol || '').toUpperCase(),
        amountUsd: c.amountUsd,
        takeProfitPct: c.takeProfitPct,
        stopLossPct: c.stopLossPct,
        direction: c.direction,
      })),
    };
  }
  // Old shape — convert on read.
  return {
    maxPositions: s.maxPositions,
    coins: s.coins.map((sym) => ({
      symbol: String(sym || '').toUpperCase(),
      amountUsd: s.tradeUsd,
      takeProfitPct: s.takeProfitPct,
      stopLossPct: s.stopLossPct,
      direction: s.direction,
    })),
  };
}

// Returns an error string, or null when the settings are valid. Every
// coin entry is validated on its own numbers.
async function validateSettings(body) {
  if (!body || typeof body !== 'object') return 'Settings are missing.';
  const { maxPositions, coins } = body;
  if (!Number.isInteger(maxPositions) || maxPositions < 1 || maxPositions > 5) {
    return 'Max positions must be a whole number between 1 and 5.';
  }
  if (!Array.isArray(coins) || coins.length < 1) {
    return 'Pick at least one coin.';
  }
  if (coins.length > 20) {
    return 'You can pick up to 20 coins.';
  }
  const seen = new Set();
  for (const entry of coins) {
    if (!entry || typeof entry !== 'object') return 'Each picked coin needs its own settings.';
    const symbol = String(entry.symbol || '').toUpperCase();
    if (!symbol) return 'Each picked coin needs its own settings.';
    if (seen.has(symbol)) return 'Each coin can only be picked once.';
    seen.add(symbol);
    if (typeof entry.amountUsd !== 'number' || !Number.isFinite(entry.amountUsd) || entry.amountUsd < 10 || entry.amountUsd > 10000) {
      return 'Trade amount for ' + symbol + ' must be between $10 and $10,000.';
    }
    if (typeof entry.takeProfitPct !== 'number' || !Number.isFinite(entry.takeProfitPct) || entry.takeProfitPct < 0.5 || entry.takeProfitPct > 20) {
      return 'Take profit for ' + symbol + ' must be between 0.5% and 20%.';
    }
    if (typeof entry.stopLossPct !== 'number' || !Number.isFinite(entry.stopLossPct) || entry.stopLossPct < 0.5 || entry.stopLossPct > 10) {
      return 'Stop loss for ' + symbol + ' must be between 0.5% and 10%.';
    }
    if (!['long', 'short', 'both'].includes(entry.direction)) {
      return 'Direction for ' + symbol + ' must be long only, short only, or both.';
    }
  }
  let universe;
  try {
    universe = await universeSymbols();
  } catch {
    // Market list unreachable — fall back to the featured markets.
    universe = new Set(KNOWN_MARKETS);
  }
  for (const symbol of seen) {
    if (!universe.has(symbol)) {
      return 'One of the picked coins is not a market on Hyperliquid.';
    }
  }
  return null;
}

function cleanSettings(body) {
  return {
    maxPositions: body.maxPositions,
    coins: body.coins.map((entry) => ({
      symbol: String(entry.symbol).toUpperCase(),
      amountUsd: entry.amountUsd,
      takeProfitPct: entry.takeProfitPct,
      stopLossPct: entry.stopLossPct,
      direction: entry.direction,
    })),
  };
}

// ---------------------------------------------------------------------------
// Embedded public assets (from public/ — served at the same paths)
// ---------------------------------------------------------------------------

const ASSETS = {
  "index.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Cryptoworld 11 — Trading Strategy Platform</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signin.html\">Sign in</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Start on paper. Go live when you say so.</h1>\n  <p class=\"muted\">Cryptoworld 11 is a trading strategy platform where you connect your own wallet, practice with paper trading, then trade with your own funds using the strategy you set. You choose your profit targets and your stop for losses, your money stays in your wallet, and the risks are clear from the start.</p>\n\n  <div class=\"card\">\n    <h2>How it works</h2>\n    <p>1. Read the Risk Policy and agree.<br>\n       2. Create your free account — paper trading starts with a free 2-day trial.<br>\n       3. When you're ready, subscribe to Pro ($45/month) and connect your own wallet to go live.</p>\n    <p><a class=\"btn\" href=\"/signup.html\">Create my free account</a>\n       <a class=\"btn secondary\" href=\"/policy.html\">Read the Risk Policy</a></p>\n  </div>\n\n  <div class=\"card\">\n    <h2>Locked strategy settings (same for everyone)</h2>\n    <table>\n      <tr><td>Directions</td><td>Long + Short</td></tr>\n      <tr><td>Entry</td><td>±2% move</td></tr>\n      <tr><td>Take profit</td><td>+3%</td></tr>\n      <tr><td>Stop loss</td><td>−1.5%</td></tr>\n      <tr><td>Per trade</td><td>$25</td></tr>\n      <tr><td>Max open positions</td><td>3</td></tr>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Plans</h2>\n    <p><strong>Paper</strong> — Free (2-day trial), no wallet needed.<br>\n       <strong>Pro</strong> — $45/month. Live trading with your own connected wallet.</p>\n  </div>\n</main>\n</body>\n</html>\n",
  "policy.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Risk Policy — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signup.html\">Create account</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Risk Policy</h1>\n  <div class=\"card\">\n    <div class=\"policy-box\" id=\"policyText\">Loading…</div>\n    <p class=\"muted\" id=\"policyVersion\"></p>\n    <p><a class=\"btn\" href=\"/signup.html\">Continue to sign-up</a></p>\n  </div>\n</main>\n<script>\nfetch('/api/policy').then(r => r.json()).then(d => {\n  document.getElementById('policyText').textContent = d.text;\n  document.getElementById('policyVersion').textContent = 'Policy version ' + d.version;\n});\n</script>\n</body>\n</html>\n",
  "signup.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Create account — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signin.html\">Sign in</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Create your free account</h1>\n\n  <div class=\"card\">\n    <h2>Step 1 of 2 — Read the Risk Policy and click to agree</h2>\n    <div class=\"policy-box\" id=\"policyText\">Loading…</div>\n    <div class=\"check\">\n      <input type=\"checkbox\" id=\"agree\">\n      <label for=\"agree\">I have read and agree to the Risk Policy.</label>\n    </div>\n    <p class=\"muted\" id=\"gateMsg\">Agree to the policy first — your account form unlocks after that.</p>\n  </div>\n\n  <div class=\"card\">\n    <h2>Step 2 of 2 — Your account</h2>\n    <form id=\"signupForm\">\n      <label for=\"name\">Your name</label>\n      <input type=\"text\" id=\"name\" autocomplete=\"name\" disabled>\n      <label for=\"email\">Email address</label>\n      <input type=\"email\" id=\"email\" autocomplete=\"email\" disabled>\n      <label for=\"password\">Password (at least 8 characters)</label>\n      <input type=\"password\" id=\"password\" autocomplete=\"new-password\" disabled>\n      <p class=\"err\" id=\"err\"></p>\n      <button class=\"btn\" id=\"createBtn\" type=\"submit\" disabled>Create my free account</button>\n    </form>\n    <p class=\"muted\">Paper trading starts right away with a free 2-day trial. No wallet needed for paper.</p>\n  </div>\n</main>\n<script>\nconst agree = document.getElementById('agree');\nconst fields = ['name', 'email', 'password'].map(id => document.getElementById(id));\nconst createBtn = document.getElementById('createBtn');\nconst gateMsg = document.getElementById('gateMsg');\n\nfetch('/api/policy').then(r => r.json()).then(d => {\n  document.getElementById('policyText').textContent = d.text;\n});\n\nagree.addEventListener('change', () => {\n  fields.forEach(f => { f.disabled = !agree.checked; });\n  createBtn.disabled = !agree.checked;\n  gateMsg.textContent = agree.checked\n    ? 'Policy agreed. Now create your account.'\n    : 'Agree to the policy first — your account form unlocks after that.';\n});\n\ndocument.getElementById('signupForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('err');\n  err.textContent = '';\n  const res = await fetch('/api/signup', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      name: document.getElementById('name').value,\n      email: document.getElementById('email').value,\n      password: document.getElementById('password').value,\n      policyAgreed: agree.checked,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Sign-up failed.'; return; }\n  window.location.href = '/dashboard.html';\n});\n</script>\n</body>\n</html>\n",
  "signin.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Sign in — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signup.html\">Create account</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Sign in</h1>\n  <div class=\"card\">\n    <form id=\"signinForm\">\n      <label for=\"email\">Email address</label>\n      <input type=\"email\" id=\"email\" autocomplete=\"email\">\n      <label for=\"password\">Password</label>\n      <input type=\"password\" id=\"password\" autocomplete=\"current-password\">\n      <p class=\"err\" id=\"err\"></p>\n      <button class=\"btn\" type=\"submit\">Sign in</button>\n    </form>\n  </div>\n</main>\n<script>\ndocument.getElementById('signinForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('err');\n  err.textContent = '';\n  const res = await fetch('/api/signin', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      email: document.getElementById('email').value,\n      password: document.getElementById('password').value,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Sign-in failed.'; return; }\n  window.location.href = '/dashboard.html';\n});\n</script>\n</body>\n</html>\n",
  "dashboard.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Dashboard — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n<style>\n/* Dashboard-only dark exchange theme (Moomoo-style). All rules live in this\n   page's own style block, so the other pages keep their current look. */\nbody { background: #0b0e11; color: #eaecef; }\na { color: #6fd3ff; }\n.wrap { max-width: 960px; }\nheader.site { max-width: 960px; }\n.logo span { color: #2ebd85; }\n.card { background: #16181d; border: 1px solid #26292f; border-radius: 16px; padding: 18px; margin: 14px 0; }\nh2 { color: #eaecef; }\n.muted { color: #848e9c; }\nlabel { color: #848e9c; }\n.err { color: #f6465d; }\n.ok { color: #2ebd85; }\n.badge { background: #26292f; color: #eaecef; }\n.btn { background: #2ebd85; }\n.btn.secondary { background: #26292f; color: #eaecef; }\ninput[type=text], input[type=email], input[type=password], input[type=number], select { background: #1e2126; border: 1px solid #2c2f36; color: #eaecef; }\ntable td { border-bottom: 1px solid #22252b; }\n.tabs { margin: 14px 0 4px; }\n.tab { background: #1a1d21; border: 1px solid #2c2f36; color: #eaecef; }\n.tab.active { background: #2ebd85; border-color: #2ebd85; color: #fff; }\n.policy-box { background: #10141a; border-color: #2c2f36; }\n\n/* Header row */\n.dash-head { display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 6px; }\n.dash-title { font-size: 30px; margin: 0; line-height: 1.1; }\n.dash-acct { text-align: right; }\n#hello { font-weight: 700; margin-bottom: 4px; }\n\n/* Picked-coin cards (top) */\n.picked-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; margin: 14px 0 2px; }\n.pick-card { background: #1a1d21; border: 1px solid #26292f; border-radius: 14px; padding: 14px; cursor: pointer; }\n.pick-card.active { border-color: #2ebd85; }\n.pick-sym { font-size: 15px; font-weight: 700; color: #eaecef; }\n.pick-price { font-size: 20px; font-weight: 800; margin: 4px 0 2px; }\n.pick-chg { font-weight: 700; font-size: 14px; }\n.pick-chg.up { color: #2ebd85; }\n.pick-chg.down { color: #f6465d; }\n.spark { width: 100%; height: 36px; display: block; margin-top: 8px; }\n.picked-empty { margin: 14px 0 2px; }\n\n/* Big chart */\n#priceChart { width: 100%; height: 220px; display: block; background: #10141a; border-radius: 12px; }\n.chart-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }\n#chartSymbol { font-size: 26px; font-weight: 800; }\n#chartPrice { font-size: 20px; font-weight: 700; margin-left: 10px; }\n#chartChange { margin-left: 8px; font-weight: 700; }\n.intbtn { padding: 6px 12px; border-radius: 999px; border: 1px solid #2c2f36; background: #1a1d21; color: #eaecef; cursor: pointer; font-weight: 700; }\n.intbtn.active { background: #2ebd85; border-color: #2ebd85; color: #fff; }\n\n/* Market list rows */\n.mtable td { padding: 12px 6px; }\n.mtable thead td { color: #848e9c; font-size: 13px; border-bottom: 1px solid #26292f; }\n.mtable .num { text-align: right; font-variant-numeric: tabular-nums; }\n.mtable thead .num { text-align: right; }\n#marketsBody tr { cursor: pointer; }\n#marketsBody tr.activerow td { background: #1e242c; }\n.coinName { cursor: pointer; color: #eaecef; font-size: 15px; }\n.coinSub { display: block; color: #848e9c; font-size: 12px; margin-top: 2px; }\n.rowPrice { font-weight: 700; }\n\n/* Per-coin settings cards */\n.coin-card { background: #1a1d21; border: 1px solid #26292f; border-radius: 14px; padding: 14px; margin: 10px 0; }\n.coin-card h3 { margin: 0 0 6px; }\n.coin-card .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0 12px; }\n\n/* Portfolio rows: keep the symbol readable (styles.css mutes first cells) */\n#positionsList td:first-child { color: #eaecef; font-weight: 700; }\n</style>\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"#\" id=\"signOut\">Sign out</a></nav>\n</header>\n<main class=\"wrap\">\n  <div class=\"dash-head\">\n    <h1 class=\"dash-title\">Markets</h1>\n    <div class=\"dash-acct\">\n      <div id=\"hello\">Your dashboard</div>\n      <span class=\"badge\" id=\"planBadge\">…</span> <span class=\"muted\" id=\"trialInfo\"></span>\n    </div>\n  </div>\n\n  <div class=\"tabs\">\n    <button class=\"tab active\" id=\"tabPaper\">Paper</button>\n    <button class=\"tab\" id=\"tabLive\">Live</button>\n  </div>\n\n  <div id=\"pickedCards\" class=\"picked-grid\"></div>\n\n  <div class=\"card\">\n    <div class=\"chart-head\">\n      <div>\n        <span id=\"chartSymbol\">BTC</span><span id=\"chartPrice\"></span><span id=\"chartChange\"></span>\n      </div>\n      <div>\n        <button type=\"button\" class=\"intbtn active\" data-interval=\"15m\">15m</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"1h\">1h</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"4h\">4h</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"1d\">1d</button>\n      </div>\n    </div>\n    <canvas id=\"priceChart\"></canvas>\n    <p class=\"muted\" id=\"chartMsg\">Loading chart…</p>\n  </div>\n\n  <section id=\"panelPaper\">\n    <div class=\"card\">\n      <h2>Paper trading</h2>\n      <p class=\"muted\">Practice money only — paper results are not real money. No wallet needed.</p>\n      <p id=\"paperStatus\">Strategy: stopped (skeleton — engine is stubbed).</p>\n      <p>Open paper positions: none.</p>\n    </div>\n  </section>\n\n  <section id=\"panelLive\" hidden>\n    <div class=\"card\">\n      <h2>Live trading</h2>\n      <p class=\"err\" id=\"liveBlock\"></p>\n      <div id=\"walletBox\">\n        <h3>Connect your wallet</h3>\n        <p class=\"muted\">Your own Hyperliquid wallet address and a <strong>trade-only</strong> API key. The app never holds your money, and a trade-only key can never withdraw. Never enter a private key or seed phrase.</p>\n        <label for=\"walletAddress\">Wallet address (0x…)</label>\n        <input type=\"text\" id=\"walletAddress\" placeholder=\"0x…\">\n        <label for=\"apiKey\">Trade-only API key (placeholder in this skeleton — stored nowhere)</label>\n        <input type=\"password\" id=\"apiKey\" placeholder=\"Placeholder only\">\n        <p class=\"err\" id=\"walletErr\"></p>\n        <p class=\"ok\" id=\"walletOk\"></p>\n        <button class=\"btn\" id=\"connectBtn\">Connect wallet (stub)</button>\n      </div>\n      <div style=\"margin-top:20px\">\n        <h3>Pro — $45/month</h3>\n        <p class=\"muted\" id=\"proInfo\"></p>\n        <button class=\"btn secondary\" id=\"subscribeBtn\">Subscribe with Stripe (placeholder)</button>\n        <p class=\"err\" id=\"subMsg\"></p>\n      </div>\n    </div>\n  </section>\n\n  <div class=\"card\">\n    <h2>Markets</h2>\n    <p class=\"muted\" id=\"marketsMsg\">Loading live prices…</p>\n    <label for=\"marketSearch\">Search markets</label>\n    <input type=\"text\" id=\"marketSearch\" placeholder=\"Search any coin or stock\">\n    <div class=\"check\">\n      <input type=\"checkbox\" id=\"showAllMarkets\">\n      <label for=\"showAllMarkets\">Show all markets</label>\n    </div>\n    <p class=\"muted\" id=\"marketsCount\"></p>\n    <table class=\"mtable\">\n      <thead>\n        <tr><td>Trade</td><td>Coin</td><td class=\"num\">Price</td><td class=\"num\">24h %</td></tr>\n      </thead>\n      <tbody id=\"marketsBody\"></tbody>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Your coins</h2>\n    <p class=\"muted\">Every coin you tick above gets its own settings card — its own amount, profit target, stop, and direction. The strategy trades with the numbers on each card.</p>\n    <div id=\"coinCards\"></div>\n    <form id=\"settingsForm\">\n      <label for=\"fMaxPos\">Max open positions (1–5)</label>\n      <input type=\"number\" id=\"fMaxPos\" min=\"1\" max=\"5\" step=\"1\">\n      <p class=\"err\" id=\"settingsErr\"></p>\n      <p class=\"ok\" id=\"settingsOk\"></p>\n      <button class=\"btn\" type=\"submit\">Save settings</button>\n    </form>\n  </div>\n\n  <div class=\"card\">\n    <h2>My profile</h2>\n    <table>\n      <tr><td>Email</td><td id=\"profileEmail\">…</td></tr>\n      <tr><td>Plan</td><td id=\"profilePlan\">…</td></tr>\n      <tr><td>Mode</td><td id=\"profileMode\">Paper</td></tr>\n      <tr><td>Wallet</td><td id=\"profileWallet\">Not connected</td></tr>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Portfolio &amp; positions</h2>\n    <p id=\"paperBalance\">Paper balance: …</p>\n    <p class=\"muted\">Paper results are not real money. Live figures come straight from Hyperliquid for your connected wallet.</p>\n    <div id=\"paperPositions\"></div>\n    <div id=\"livePortfolio\"></div>\n    <div id=\"positionsList\"></div>\n  </div>\n</main>\n<script>\nlet me = null;\nlet marketsTimer = null;\nconst selectedCoins = new Set();\nconst coinSettings = new Map();\nconst COIN_DEFAULTS = { amountUsd: 25, takeProfitPct: 3, stopLossPct: 1.5, direction: 'both' };\nlet allMarkets = [];\nlet activeCoin = 'BTC';\nlet chartInterval = '15m';\nlet lastCandles = [];\nconst sparkCache = new Map();\nconst sparkFetchedAt = new Map();\n\nfunction fmtPrice(n) {\n  if (n >= 1) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });\n  return String(Number(n.toFixed(6)));\n}\nfunction fmtVol(n) {\n  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';\n  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';\n  return n.toFixed(0);\n}\n\nfunction marketRow(m) {\n  const chg = m.change24hPct == null ? '—' : (m.change24hPct >= 0 ? '+' : '') + m.change24hPct.toFixed(2) + '%';\n  const cls = m.change24hPct == null ? '' : (m.change24hPct >= 0 ? 'ok' : 'err');\n  const checked = selectedCoins.has(m.symbol) ? ' checked' : '';\n  const rowCls = m.symbol === activeCoin ? ' class=\"activerow\"' : '';\n  const sub = m.volume24h == null ? 'Hyperliquid' : 'Vol $' + fmtVol(m.volume24h);\n  return '<tr data-symbol=\"' + m.symbol + '\"' + rowCls + '><td><input type=\"checkbox\" class=\"coinPick\" data-symbol=\"' + m.symbol + '\"' + checked + '></td>' +\n    '<td><strong class=\"coinName\" data-symbol=\"' + m.symbol + '\">' + m.symbol + '</strong><span class=\"coinSub\">' + sub + '</span></td>' +\n    '<td class=\"num rowPrice\">$' + fmtPrice(m.price) + '</td>' +\n    '<td class=\"num ' + cls + '\">' + chg + '</td></tr>';\n}\n\nfunction visibleMarkets() {\n  const q = document.getElementById('marketSearch').value.trim().toUpperCase();\n  if (q) return allMarkets.filter(m => m.symbol.indexOf(q) !== -1);\n  if (document.getElementById('showAllMarkets').checked) return allMarkets;\n  return allMarkets.filter(m => m.featured);\n}\n\nfunction renderMarkets() {\n  const body = document.getElementById('marketsBody');\n  const featuredCount = allMarkets.filter(m => m.featured).length;\n  document.getElementById('marketsCount').textContent = featuredCount + ' featured · ' + allMarkets.length + ' markets on Hyperliquid';\n  const rows = visibleMarkets();\n  if (!rows.length) {\n    body.innerHTML = '<tr><td colspan=\"4\" class=\"muted\">No markets match your search.</td></tr>';\n    return;\n  }\n  body.innerHTML = rows.map(marketRow).join('');\n}\n\nasync function loadMarkets() {\n  const body = document.getElementById('marketsBody');\n  const msg = document.getElementById('marketsMsg');\n  try {\n    const res = await fetch('/api/markets');\n    const data = await res.json();\n    if (!res.ok) throw new Error('markets failed');\n    allMarkets = data.markets;\n    msg.textContent = 'Live prices from Hyperliquid — updated ' + new Date(data.at).toLocaleTimeString() + '. Click a coin to chart it; tick the coins you want your strategy to trade.';\n    renderMarkets();\n    updateChartHead();\n    renderPickedCards();\n  } catch {\n    msg.textContent = 'Live prices are unavailable right now — the list retries automatically.';\n    if (!allMarkets.length && !body.children.length) {\n      body.innerHTML = '<tr><td colspan=\"4\" class=\"muted\">No prices loaded yet.</td></tr>';\n    }\n  }\n}\n\ndocument.getElementById('marketSearch').addEventListener('input', renderMarkets);\ndocument.getElementById('showAllMarkets').addEventListener('change', renderMarkets);\n\ndocument.getElementById('marketsBody').addEventListener('change', (e) => {\n  if (!e.target.classList.contains('coinPick')) return;\n  const sym = e.target.getAttribute('data-symbol');\n  if (e.target.checked) {\n    selectedCoins.add(sym);\n    if (!coinSettings.has(sym)) coinSettings.set(sym, { amountUsd: COIN_DEFAULTS.amountUsd, takeProfitPct: COIN_DEFAULTS.takeProfitPct, stopLossPct: COIN_DEFAULTS.stopLossPct, direction: COIN_DEFAULTS.direction });\n  } else {\n    selectedCoins.delete(sym);\n    coinSettings.delete(sym);\n  }\n  renderCoinCards();\n});\n\ndocument.getElementById('marketsBody').addEventListener('click', (e) => {\n  if (e.target.classList.contains('coinPick')) return;\n  const row = e.target.closest ? e.target.closest('tr') : null;\n  if (!row) return;\n  const sym = row.getAttribute('data-symbol');\n  if (sym) setActiveCoin(sym);\n});\n\n/* Picked-coin cards (top) — one card per coin in the user's settings,\n   with a live price, the day's move, and a tiny sparkline of recent\n   15m closes. Clicking a card charts that coin. */\nfunction pickCard(sym) {\n  const m = allMarkets.find(x => x.symbol === sym);\n  const price = m ? '$' + fmtPrice(m.price) : '—';\n  let chg = '—';\n  let cls = '';\n  if (m && m.change24hPct != null) {\n    chg = (m.change24hPct >= 0 ? '+' : '') + m.change24hPct.toFixed(2) + '%';\n    cls = m.change24hPct >= 0 ? ' up' : ' down';\n  }\n  const active = sym === activeCoin ? ' active' : '';\n  return '<div class=\"pick-card' + active + '\" data-symbol=\"' + sym + '\">' +\n    '<div class=\"pick-sym\">' + sym + '</div>' +\n    '<div class=\"pick-price\">' + price + '</div>' +\n    '<div class=\"pick-chg' + cls + '\">' + chg + '</div>' +\n    '<canvas class=\"spark\" data-symbol=\"' + sym + '\"></canvas></div>';\n}\n\nfunction renderPickedCards() {\n  const box = document.getElementById('pickedCards');\n  if (!box) return;\n  const syms = [...coinSettings.keys()];\n  if (!syms.length) {\n    box.className = '';\n    box.innerHTML = '<p class=\"muted picked-empty\">Your picked coins appear here as cards — tick coins in the Markets list below to add them.</p>';\n    return;\n  }\n  box.className = 'picked-grid';\n  box.innerHTML = syms.map(pickCard).join('');\n  syms.forEach(sym => { drawSpark(sym); ensureSpark(sym); });\n}\n\ndocument.getElementById('pickedCards').addEventListener('click', (e) => {\n  const card = e.target.closest ? e.target.closest('.pick-card') : null;\n  if (!card) return;\n  const sym = card.getAttribute('data-symbol');\n  if (sym) setActiveCoin(sym);\n});\n\nasync function ensureSpark(sym) {\n  const last = sparkFetchedAt.get(sym) || 0;\n  if (Date.now() - last < 15000 && sparkCache.has(sym)) return;\n  sparkFetchedAt.set(sym, Date.now());\n  try {\n    const res = await fetch('/api/candles?coin=' + encodeURIComponent(sym) + '&interval=15m');\n    const data = await res.json();\n    if (!res.ok) return;\n    sparkCache.set(sym, (data.candles || []).map(c => c.c));\n    drawSpark(sym);\n  } catch { /* sparkline retries on the next refresh */ }\n}\n\nfunction drawSpark(sym) {\n  const canvas = document.querySelector('canvas.spark[data-symbol=\"' + sym + '\"]');\n  if (!canvas) return;\n  const closes = sparkCache.get(sym);\n  if (!closes || closes.length < 2) return;\n  const m = allMarkets.find(x => x.symbol === sym);\n  const up = !m || m.change24hPct == null ? closes[closes.length - 1] >= closes[0] : m.change24hPct >= 0;\n  const dpr = window.devicePixelRatio || 1;\n  const w = canvas.clientWidth || 140;\n  const h = 36;\n  canvas.width = w * dpr;\n  canvas.height = h * dpr;\n  const ctx = canvas.getContext('2d');\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n  ctx.clearRect(0, 0, w, h);\n  let lo = Infinity, hi = -Infinity;\n  closes.forEach(v => { lo = Math.min(lo, v); hi = Math.max(hi, v); });\n  const pad = (hi - lo) * 0.1 || 1;\n  hi += pad; lo -= pad;\n  const stepX = w / (closes.length - 1);\n  const y = (v) => h - ((v - lo) / (hi - lo)) * h;\n  ctx.strokeStyle = up ? '#2ebd85' : '#f6465d';\n  ctx.lineWidth = 1.5;\n  ctx.beginPath();\n  closes.forEach((v, i) => {\n    const x = i * stepX;\n    if (i === 0) ctx.moveTo(x, y(v)); else ctx.lineTo(x, y(v));\n  });\n  ctx.stroke();\n}\n\nfunction updateChartHead() {\n  document.getElementById('chartSymbol').textContent = activeCoin;\n  const m = allMarkets.find(x => x.symbol === activeCoin);\n  const priceEl = document.getElementById('chartPrice');\n  const chgEl = document.getElementById('chartChange');\n  if (!m) { priceEl.textContent = ''; chgEl.textContent = ''; return; }\n  priceEl.textContent = '$' + fmtPrice(m.price);\n  if (m.change24hPct == null) { chgEl.textContent = ''; chgEl.className = ''; }\n  else {\n    chgEl.textContent = (m.change24hPct >= 0 ? '+' : '') + m.change24hPct.toFixed(2) + '% today';\n    chgEl.className = m.change24hPct >= 0 ? 'ok' : 'err';\n  }\n}\n\nfunction setActiveCoin(sym) {\n  if (!sym || sym === activeCoin) return;\n  activeCoin = sym;\n  renderMarkets();\n  renderPickedCards();\n  updateChartHead();\n  loadCandles();\n}\n\nasync function loadCandles() {\n  const msg = document.getElementById('chartMsg');\n  try {\n    const res = await fetch('/api/candles?coin=' + encodeURIComponent(activeCoin) + '&interval=' + chartInterval);\n    const data = await res.json();\n    if (!res.ok) throw new Error('candles failed');\n    lastCandles = data.candles || [];\n    drawChart();\n  } catch {\n    msg.textContent = 'Chart data is unavailable right now — it retries automatically.';\n  }\n}\n\nfunction drawChart() {\n  const canvas = document.getElementById('priceChart');\n  const msg = document.getElementById('chartMsg');\n  const dpr = window.devicePixelRatio || 1;\n  const w = canvas.clientWidth || 600;\n  const h = 220;\n  canvas.width = w * dpr;\n  canvas.height = h * dpr;\n  const ctx = canvas.getContext('2d');\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n  ctx.clearRect(0, 0, w, h);\n  if (!lastCandles.length) {\n    msg.textContent = 'No chart data for ' + activeCoin + ' right now.';\n    return;\n  }\n  msg.textContent = activeCoin + ' · ' + chartInterval + ' candles · live from Hyperliquid';\n  let lo = Infinity, hi = -Infinity;\n  lastCandles.forEach(c => { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });\n  const pad = (hi - lo) * 0.08 || 1;\n  hi += pad; lo -= pad;\n  const y = (v) => h - ((v - lo) / (hi - lo)) * h;\n  const step = w / lastCandles.length;\n  const bw = Math.max(1, Math.floor(step * 0.6));\n  lastCandles.forEach((c, i) => {\n    const x = i * step + step / 2;\n    const up = c.c >= c.o;\n    ctx.strokeStyle = up ? '#2ebd85' : '#f6465d';\n    ctx.fillStyle = ctx.strokeStyle;\n    ctx.beginPath();\n    ctx.moveTo(x, y(c.h));\n    ctx.lineTo(x, y(c.l));\n    ctx.stroke();\n    const top = y(Math.max(c.o, c.c));\n    const btm = y(Math.min(c.o, c.c));\n    ctx.fillRect(x - bw / 2, top, bw, Math.max(1, btm - top));\n  });\n}\n\nArray.prototype.forEach.call(document.querySelectorAll('.intbtn'), (btn) => {\n  btn.addEventListener('click', () => {\n    Array.prototype.forEach.call(document.querySelectorAll('.intbtn'), (b) => b.classList.remove('active'));\n    btn.classList.add('active');\n    chartInterval = btn.getAttribute('data-interval');\n    loadCandles();\n  });\n});\n\nfunction coinCard(sym) {\n  const s = coinSettings.get(sym);\n  return '<div class=\"coin-card\"><h3>' + sym + '</h3><div class=\"grid\">' +\n    '<div><label>Amount USD ($10–$10,000)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"amountUsd\" min=\"10\" max=\"10000\" step=\"1\" value=\"' + s.amountUsd + '\"></div>' +\n    '<div><label>Take profit % (0.5–20)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"takeProfitPct\" min=\"0.5\" max=\"20\" step=\"0.1\" value=\"' + s.takeProfitPct + '\"></div>' +\n    '<div><label>Stop loss % (0.5–10)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"stopLossPct\" min=\"0.5\" max=\"10\" step=\"0.1\" value=\"' + s.stopLossPct + '\"></div>' +\n    '<div><label>Direction</label><select class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"direction\">' +\n      '<option value=\"long\"' + (s.direction === 'long' ? ' selected' : '') + '>Long only</option>' +\n      '<option value=\"short\"' + (s.direction === 'short' ? ' selected' : '') + '>Short only</option>' +\n      '<option value=\"both\"' + (s.direction === 'both' ? ' selected' : '') + '>Long + Short (both)</option>' +\n    '</select></div>' +\n    '</div></div>';\n}\n\nfunction renderCoinCards() {\n  const box = document.getElementById('coinCards');\n  if (!coinSettings.size) {\n    box.innerHTML = '<p class=\"muted\">No coins picked yet — tick coins in the Markets list above and each one gets its own settings card here.</p>';\n    renderPickedCards();\n    return;\n  }\n  box.innerHTML = [...coinSettings.keys()].map(coinCard).join('');\n  renderPickedCards();\n}\n\nfunction coinFieldChanged(e) {\n  if (!e.target.classList.contains('cc-field')) return;\n  const sym = e.target.getAttribute('data-symbol');\n  const field = e.target.getAttribute('data-field');\n  const entry = coinSettings.get(sym);\n  if (!entry) return;\n  entry[field] = field === 'direction' ? e.target.value : Number(e.target.value);\n}\ndocument.getElementById('coinCards').addEventListener('input', coinFieldChanged);\ndocument.getElementById('coinCards').addEventListener('change', coinFieldChanged);\n\nasync function loadSettings() {\n  const res = await fetch('/api/settings');\n  if (!res.ok) return;\n  const data = await res.json();\n  const s = data.settings;\n  if (!s) return;\n  document.getElementById('fMaxPos').value = s.maxPositions;\n  selectedCoins.clear();\n  coinSettings.clear();\n  (s.coins || []).forEach(c => {\n    selectedCoins.add(c.symbol);\n    coinSettings.set(c.symbol, { amountUsd: c.amountUsd, takeProfitPct: c.takeProfitPct, stopLossPct: c.stopLossPct, direction: c.direction });\n  });\n  renderCoinCards();\n}\n\nfunction renderProfile() {\n  if (!me) return;\n  document.getElementById('profileEmail').textContent = me.email;\n  let planText;\n  if (me.isOwner) planText = 'Pro — owner (free)';\n  else if (me.subscriptionActive) planText = 'Pro';\n  else if (me.trialActive) {\n    const days = Math.max(0, Math.ceil((new Date(me.trialEndsAt).getTime() - Date.now()) / 86400000));\n    planText = 'Paper trial — ' + days + ' day' + (days === 1 ? '' : 's') + ' left';\n  } else planText = 'Free — paper trial ended';\n  document.getElementById('profilePlan').textContent = planText;\n  document.getElementById('profileWallet').textContent = me.walletConnected ? me.walletAddress : 'Not connected';\n}\n\nlet portfolio = null;\n\nfunction fmtUsd(n) {\n  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });\n}\n\nfunction shortAddress(a) {\n  return a ? a.slice(0, 6) + '…' + a.slice(-4) : '';\n}\n\nasync function loadPortfolio() {\n  try {\n    const res = await fetch('/api/portfolio');\n    if (!res.ok) return;\n    portfolio = await res.json();\n    renderPortfolio();\n  } catch { /* portfolio retries on the next refresh */ }\n}\n\nfunction renderPortfolio() {\n  const paperEl = document.getElementById('paperBalance');\n  const paperPosEl = document.getElementById('paperPositions');\n  const liveEl = document.getElementById('livePortfolio');\n  const list = document.getElementById('positionsList');\n  if (!paperEl || !list) return;\n  const paperBal = portfolio && portfolio.paper ? portfolio.paper.balanceUsd : null;\n  paperEl.textContent = paperBal != null\n    ? 'Paper balance: ' + fmtUsd(paperBal) + ' (practice money — not real money)'\n    : 'Paper balance: loading…';\n  const paperPositions = me && Array.isArray(me.positions) ? me.positions : [];\n  if (paperPosEl) {\n    if (!paperPositions.length) {\n      paperPosEl.innerHTML = '<p class=\"muted\">Paper positions: none.</p>';\n    } else {\n      paperPosEl.innerHTML = '<table>' + paperPositions.map(p => {\n        const sym = p.symbol || p.coin || '—';\n        const side = p.side || p.direction || '';\n        const size = p.size != null ? String(p.size) : (p.amountUsd != null ? '$' + p.amountUsd : '');\n        const entry = p.entryPrice != null ? '@ $' + fmtPrice(Number(p.entryPrice)) : '';\n        return '<tr><td>' + sym + '</td><td>' + side + '</td><td>' + size + '</td><td>' + entry + '</td></tr>';\n      }).join('') + '</table>';\n    }\n  }\n  const live = portfolio ? portfolio.live : null;\n  if (liveEl) {\n    if (live && live.error) {\n      liveEl.innerHTML = '<p class=\"err\">Live balance unavailable right now — it retries automatically.</p>';\n    } else if (live) {\n      liveEl.innerHTML = '<h3>Live wallet</h3><table>' +\n        '<tr><td>Wallet</td><td>' + shortAddress(live.address) + '</td></tr>' +\n        '<tr><td>Account value</td><td>' + fmtUsd(live.perpAccountValueUsd) + '</td></tr>' +\n        '<tr><td>Withdrawable</td><td>' + fmtUsd(live.withdrawableUsd) + '</td></tr>' +\n        '<tr><td>Spot USDC</td><td>' + fmtUsd(live.spotUsdc) + '</td></tr>' +\n        '</table>';\n    } else {\n      liveEl.innerHTML = '';\n    }\n  }\n  const livePositions = live && Array.isArray(live.positions) ? live.positions : null;\n  if (livePositions) {\n    if (!livePositions.length) {\n      list.innerHTML = '<p class=\"muted\">No open positions yet — your positions will appear here.</p>';\n      return;\n    }\n    list.innerHTML = '<table>' + livePositions.map(p => {\n      const side = p.size >= 0 ? 'Long' : 'Short';\n      const pnlCls = p.unrealizedPnl >= 0 ? 'ok' : 'err';\n      const pnl = (p.unrealizedPnl >= 0 ? '+$' : '-$') + fmtPrice(Math.abs(p.unrealizedPnl));\n      return '<tr><td>' + p.coin + '</td><td>' + side + '</td><td>' + p.size + '</td><td>@ $' + fmtPrice(p.entryPx) + '</td><td class=\"' + pnlCls + '\">' + pnl + '</td></tr>';\n    }).join('') + '</table>';\n    return;\n  }\n  list.innerHTML = paperPositions.length\n    ? ''\n    : '<p class=\"muted\">No open positions yet — your positions will appear here.</p>';\n}\n\nasync function load() {\n  const res = await fetch('/api/me');\n  if (!res.ok) { window.location.href = '/signin.html'; return; }\n  const data = await res.json();\n  me = data.user;\n  document.getElementById('hello').textContent = 'Hello, ' + me.name;\n  const badge = document.getElementById('planBadge');\n  badge.textContent = me.isOwner ? 'Owner — Pro free' : (me.proAccess ? 'Pro' : 'Free / trial');\n  document.getElementById('trialInfo').textContent = me.trialActive\n    ? 'Paper trial active until ' + new Date(me.trialEndsAt).toLocaleString()\n    : (me.trialEndsAt ? 'Paper trial ended ' + new Date(me.trialEndsAt).toLocaleDateString() : '');\n  document.getElementById('paperStatus').textContent = me.trialActive || me.proAccess\n    ? 'Strategy: stopped (skeleton — engine is stubbed). Paper access is open.'\n    : 'Strategy: stopped. Your free trial has ended — subscribe to keep going.';\n  const block = document.getElementById('liveBlock');\n  block.textContent = data.liveBlockReason ? 'Live trading is locked: ' + data.liveBlockReason : '';\n  document.getElementById('proInfo').textContent = me.isOwner\n    ? 'Owner account — you never pay.'\n    : (me.subscriptionActive ? 'Your Pro subscription is active.' : 'Live mode needs Pro plus a connected wallet.');\n  if (me.walletConnected) {\n    document.getElementById('walletOk').textContent = 'Wallet saved (stub): ' + me.walletAddress;\n  }\n  renderProfile();\n  renderPortfolio();\n  loadPortfolio();\n  await loadSettings();\n  loadMarkets();\n  loadCandles();\n  if (!marketsTimer) marketsTimer = setInterval(() => { loadMarkets(); loadCandles(); loadPortfolio(); }, 15000);\n}\n\ndocument.getElementById('settingsForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('settingsErr');\n  const ok = document.getElementById('settingsOk');\n  err.textContent = ''; ok.textContent = '';\n  if (!coinSettings.size) { err.textContent = 'Pick at least one coin in the Markets list.'; return; }\n  const coins = [...coinSettings.entries()].map(([symbol, v]) => ({\n    symbol,\n    amountUsd: v.amountUsd,\n    takeProfitPct: v.takeProfitPct,\n    stopLossPct: v.stopLossPct,\n    direction: v.direction,\n  }));\n  const res = await fetch('/api/settings', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      maxPositions: Number(document.getElementById('fMaxPos').value),\n      coins,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Could not save settings.'; return; }\n  ok.textContent = 'Settings saved.';\n});\n\nconst tabPaper = document.getElementById('tabPaper');\nconst tabLive = document.getElementById('tabLive');\ntabPaper.onclick = () => {\n  tabPaper.classList.add('active'); tabLive.classList.remove('active');\n  document.getElementById('panelPaper').hidden = false;\n  document.getElementById('panelLive').hidden = true;\n  document.getElementById('profileMode').textContent = 'Paper';\n};\ntabLive.onclick = () => {\n  tabLive.classList.add('active'); tabPaper.classList.remove('active');\n  document.getElementById('panelPaper').hidden = true;\n  document.getElementById('panelLive').hidden = false;\n  document.getElementById('profileMode').textContent = 'Live';\n};\n\ndocument.getElementById('connectBtn').onclick = async () => {\n  const err = document.getElementById('walletErr');\n  const ok = document.getElementById('walletOk');\n  err.textContent = ''; ok.textContent = '';\n  const res = await fetch('/api/wallet/connect', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ address: document.getElementById('walletAddress').value }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Could not connect.'; return; }\n  ok.textContent = data.note;\n  load();\n};\n\ndocument.getElementById('subscribeBtn').onclick = async () => {\n  const msg = document.getElementById('subMsg');\n  msg.textContent = '';\n  const res = await fetch('/api/subscribe', { method: 'POST' });\n  const data = await res.json();\n  msg.textContent = data.error || data.note || '';\n};\n\ndocument.getElementById('signOut').onclick = async (e) => {\n  e.preventDefault();\n  await fetch('/api/signout', { method: 'POST' });\n  window.location.href = '/';\n};\n\nload();\n</script>\n</body>\n</html>\n",
  "styles.css": "* { box-sizing: border-box; }\nbody { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b1220; color: #e8edf5; }\na { color: #6fd3ff; }\n.wrap { max-width: 880px; margin: 0 auto; padding: 24px 16px 64px; }\nheader.site { display: flex; justify-content: space-between; align-items: center; padding: 16px; max-width: 880px; margin: 0 auto; }\n.logo { font-weight: 800; font-size: 20px; color: #fff; text-decoration: none; }\n.logo span { color: #6fd3ff; }\n.card { background: #131c30; border: 1px solid #24304d; border-radius: 14px; padding: 20px; margin: 16px 0; }\nh1 { font-size: 32px; line-height: 1.15; margin: 8px 0 12px; }\nh2 { font-size: 20px; margin: 0 0 10px; }\n.btn { display: inline-block; background: #1f9d63; color: #fff; border: 0; border-radius: 10px; padding: 12px 20px; font-size: 16px; font-weight: 700; cursor: pointer; text-decoration: none; }\n.btn.secondary { background: #24304d; }\n.btn:disabled { opacity: .45; cursor: not-allowed; }\ninput[type=text], input[type=email], input[type=password], input[type=number], select { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid #33436b; background: #0e1626; color: #fff; font-size: 16px; margin: 6px 0 14px; }\nlabel { font-size: 14px; color: #b9c4d8; }\n.policy-box { background: #0e1626; border: 1px solid #33436b; border-radius: 10px; padding: 16px; line-height: 1.55; }\n.check { display: flex; gap: 10px; align-items: flex-start; margin: 16px 0; }\n.check input { width: 20px; height: 20px; margin-top: 2px; }\n.err { color: #ff8a8a; min-height: 20px; }\n.ok { color: #7be3ae; }\n.muted { color: #9fb0ca; }\n.tabs { display: flex; gap: 8px; margin: 16px 0; }\n.tab { padding: 10px 18px; border-radius: 999px; border: 1px solid #33436b; background: #0e1626; color: #dbe5f5; cursor: pointer; font-weight: 700; }\n.tab.active { background: #1f9d63; border-color: #1f9d63; color: #fff; }\ntable { width: 100%; border-collapse: collapse; }\ntd { padding: 8px 4px; border-bottom: 1px solid #24304d; }\ntd:first-child { color: #9fb0ca; }\n.badge { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #24304d; font-size: 13px; }\n"
};

// ---------------------------------------------------------------------------
// Server (from server.js; static files now come from ASSETS above)
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3456;

// Owner accounts: free Pro forever, no paywall. Set OWNER_EMAILS in .env
// (comma-separated) once the owner's real sign-up email is known.
const OWNER_EMAILS = (process.env.OWNER_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const POLICY_VERSION = '2026-12-13-v1';
// Approved wording — word for word. Do not edit without the owner's approval.
const RISK_POLICY_TEXT =
  'Crypto trading is risky. Prices can move fast, and you can lose some or all of the money you trade. No profit is guaranteed. Paper trading results do not promise real results. Cryptoworld 11 is a trading tool, not financial advice. We are not financial advisors. Your money stays in your own wallet and your own account. Every trade and every risk is yours. Only trade with money you can afford to lose. By creating an account or starting a subscription, you confirm you have read and agree to this policy.';

const PRO_PRICE_CENTS = 4500; // $45/month
const TRIAL_MS = 2 * 24 * 60 * 60 * 1000; // free 2-day paper trial

function publicUser(u) {
  if (!u) return null;
  const now = Date.now();
  const trialActive = u.trialEndsAt && new Date(u.trialEndsAt).getTime() > now;
  const proAccess = !!(u.isOwner || u.subscriptionActive);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    isOwner: !!u.isOwner,
    proAccess,
    subscriptionActive: !!u.subscriptionActive,
    trialEndsAt: u.trialEndsAt || null,
    trialActive: !!trialActive,
    walletConnected: !!u.walletAddress,
    walletAddress: u.walletAddress || null,
    // Open positions stored on the account, if any (the skeleton engine
    // never opens any — the dashboard shows a clean empty state then).
    positions: Array.isArray(u.positions) ? u.positions : [],
    settings: normalizeSettings(u.settings),
    policyVersion: u.policyVersion || null,
    policyAcceptedAt: u.policyAcceptedAt || null,
  };
}

// Live-mode safeguard, mirrored from the Muse app: live trading requires
// (1) Pro access (or owner) AND (2) a connected wallet. Paper needs neither.
function liveBlockReason(userView) {
  if (!userView) return 'Sign in first.';
  if (!userView.proAccess) return 'Live mode needs a Pro subscription.';
  if (!userView.walletConnected) return 'Live mode needs a connected wallet (your own Hyperliquid wallet + trade-only API key).';
  return null;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function sessionToken(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)cw11_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `cw11_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax`);
}

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' };

function serveStatic(req, res, urlPath) {
  const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
  if (!Object.prototype.hasOwnProperty.call(ASSETS, file)) return false;
  const ext = path.extname(file);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(ASSETS[file]);
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  // --- API ---
  if (p === '/api/policy' && req.method === 'GET') {
    return sendJson(res, 200, { version: POLICY_VERSION, text: RISK_POLICY_TEXT });
  }

  if (p === '/api/bot/settings' && req.method === 'GET') {
    return sendJson(res, 200, { locked: true, settings: bot.getSettings() });
  }

  // Live market list — public prices from Hyperliquid (cached ~10s).
  if (p === '/api/markets' && req.method === 'GET') {
    try {
      const markets = await fetchMarkets();
      return sendJson(res, 200, { markets, at: new Date().toISOString() });
    } catch {
      return sendJson(res, 502, { error: 'Live prices are unavailable right now. Please try again in a moment.' });
    }
  }

  // Candles for the dashboard chart — public Hyperliquid data (cached ~15s).
  if (p === '/api/candles' && req.method === 'GET') {
    const coin = String(url.searchParams.get('coin') || '').toUpperCase();
    const interval = String(url.searchParams.get('interval') || '15m');
    if (!CANDLE_INTERVALS[interval]) {
      return sendJson(res, 400, { error: 'Interval must be one of 15m, 1h, 4h, 1d.' });
    }
    let universe;
    try {
      universe = await universeSymbols();
    } catch {
      return sendJson(res, 502, { error: 'Live prices are unavailable right now. Please try again in a moment.' });
    }
    if (!coin || !universe.has(coin)) {
      return sendJson(res, 400, { error: 'Unknown coin — pick a market from the list.' });
    }
    try {
      const candles = await fetchCandles(coin, interval);
      return sendJson(res, 200, { coin, interval, candles });
    } catch {
      return sendJson(res, 502, { error: 'Chart data is unavailable right now. Please try again in a moment.' });
    }
  }

  // Per-user strategy settings — read.
  if (p === '/api/settings' && req.method === 'GET') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    return sendJson(res, 200, { settings: normalizeSettings(user.settings) });
  }

  // Per-user strategy settings — save (bounds validated server-side).
  if (p === '/api/settings' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const err = await validateSettings(body);
    if (err) return sendJson(res, 400, { error: err });
    user.settings = cleanSettings(body);
    store.save(db);
    return sendJson(res, 200, { settings: user.settings });
  }

  if (p === '/api/signup' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    // Policy gate is enforced server-side, not just in the page.
    if (body.policyAgreed !== true) {
      return sendJson(res, 403, { error: 'You must read and agree to the Risk Policy before creating an account.' });
    }
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) {
      return sendJson(res, 400, { error: 'Enter your name, a valid email, and a password of at least 8 characters.' });
    }
    const db = store.load();
    if (store.findUserByEmail(db, email)) {
      return sendJson(res, 409, { error: 'An account with that email already exists. Sign in instead.' });
    }
    const { salt, hash } = store.hashPassword(password);
    const now = new Date();
    const user = {
      id: crypto.randomUUID(),
      name,
      email,
      passwordSalt: salt,
      passwordHash: hash,
      isOwner: OWNER_EMAILS.includes(email),
      subscriptionActive: false,
      trialEndsAt: new Date(now.getTime() + TRIAL_MS).toISOString(),
      walletAddress: null,
      paperBalanceUsd: PAPER_BALANCE_DEFAULT_USD,
      settings: defaultSettings(),
      policyVersion: POLICY_VERSION,
      policyAcceptedAt: now.toISOString(),
      createdAt: now.toISOString(),
    };
    db.users.push(user);
    const token = store.createSession(db, user.id);
    store.save(db);
    setSessionCookie(res, token);
    return sendJson(res, 201, { user: publicUser(user) });
  }

  if (p === '/api/signin' && req.method === 'POST') {
    const body = await readBody(req);
    const db = store.load();
    const user = store.findUserByEmail(db, body.email);
    if (!user || !store.verifyPassword(body.password || '', user.passwordSalt, user.passwordHash)) {
      return sendJson(res, 401, { error: 'Email or password did not match.' });
    }
    const token = store.createSession(db, user.id);
    store.save(db);
    setSessionCookie(res, token);
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (p === '/api/signout' && req.method === 'POST') {
    const db = store.load();
    const token = sessionToken(req);
    if (token) delete db.sessions[token];
    store.save(db);
    res.setHeader('Set-Cookie', 'cw11_session=; HttpOnly; Path=/; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/me' && req.method === 'GET') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const view = publicUser(user);
    return sendJson(res, 200, { user: view, liveBlockReason: liveBlockReason(view) });
  }

  // Portfolio — paper balance from the account record; live balances and
  // positions read straight from Hyperliquid for the saved wallet address.
  if (p === '/api/portfolio' && req.method === 'GET') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    // Set the starting paper balance on read when the record predates it.
    if (typeof user.paperBalanceUsd !== 'number' || !Number.isFinite(user.paperBalanceUsd)) {
      user.paperBalanceUsd = PAPER_BALANCE_DEFAULT_USD;
      store.save(db);
    }
    let live = null;
    if (user.walletAddress && WALLET_ADDRESS_RE.test(user.walletAddress)) {
      live = await fetchLivePortfolio(user.walletAddress);
    }
    return sendJson(res, 200, { paper: { balanceUsd: user.paperBalanceUsd }, live });
  }

  // Wallet connect — placeholder only in the skeleton. The full build will
  // verify the address + trade-only API key against Hyperliquid server-side.
  if (p === '/api/wallet/connect' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const address = String(body.address || '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return sendJson(res, 400, { error: 'Enter a valid wallet address (0x…). The API key field is a placeholder in this skeleton — never paste a private key.' });
    }
    user.walletAddress = address;
    store.save(db);
    const view = publicUser(user);
    return sendJson(res, 200, { user: view, liveBlockReason: liveBlockReason(view), note: 'Stub: address saved locally, not verified against Hyperliquid yet.' });
  }

  // Stripe — placeholder. Full build creates a Checkout session with the
  // owner's Stripe account (STRIPE_SECRET_KEY in .env) at $45/month.
  if (p === '/api/subscribe' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    if (user.isOwner) return sendJson(res, 200, { note: 'Owner account — Pro is free, no subscription needed.' });
    return sendJson(res, 501, {
      error: 'Payments are not wired up in this skeleton.',
      placeholder: { provider: 'stripe', priceCents: PRO_PRICE_CENTS, interval: 'month' },
    });
  }

  // Strategy scan — stub endpoint so the shape exists for the 5-minute cron later.
  if (p === '/api/bot/scan' && req.method === 'POST') {
    const db = store.load();
    const accounts = db.users.map((u) => {
      const v = publicUser(u);
      return { mode: 'live', proAccess: v.proAccess, walletConnected: v.walletConnected };
    });
    const me = store.userForSession(db, sessionToken(req));
    const mySettings = me ? normalizeSettings(me.settings) : null;
    return sendJson(res, 200, bot.runScanOnce(accounts, mySettings));
  }

  if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });

  // --- Pages ---
  if (serveStatic(req, res, p)) return;
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`Cryptoworld 11 skeleton running at http://localhost:${PORT}`);
});
