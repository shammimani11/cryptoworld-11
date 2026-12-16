'use strict';

/*
 * Cryptoworld 11 — standalone web app, SINGLE-FILE build for deployment
 * (e.g. Render). Runtime dependencies: @nktkas/hyperliquid + ethers, used
 * only by the live trading engine; everything else is Node.js built-ins.
 * Live agent keys are stored AES-256-GCM encrypted (ENCRYPTION_KEY env).
 *
 * This file is a self-contained merge of the multi-file skeleton in ../ :
 *   - lib/store.js      (accounts, scrypt passwords, cookie sessions)
 *   - lib/botEngine.js  (locked settings + stub scan)
 *   - public/*          (pages + styles, embedded below as ASSETS)
 *   - server.js         (HTTP server + API)
 *
 * Data store: when process.env.DATABASE_URL is set (Neon Postgres), the
 * whole store lives in a single jsonb row (table cw11_store, id=1) and is
 * mirrored in memory with debounced write-through saves, so accounts
 * survive redeploys on hosts with an ephemeral filesystem (Render free
 * tier). When DATABASE_URL is not set — or Postgres is unreachable at
 * boot — the store falls back to a JSON file at process.env.DATA_FILE,
 * or ./data/users.json next to this file (local dev behaviour).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Store (inlined from lib/store.js)
// ---------------------------------------------------------------------------

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'users.json');

// ---------------------------------------------------------------------------
// Postgres backend (active only when DATABASE_URL is set — see initPgStore).
// The whole store is one jsonb blob in cw11_store id=1, mirrored in memory
// (pgCache). storeLoad/storeSave keep their synchronous signatures: load
// hands out a deep copy of the mirror, save replaces the mirror and
// schedules a debounced write-through upsert (~1 write per 500ms burst).
// ---------------------------------------------------------------------------

let pgPool = null;
let pgCache = null;
let pgActive = false;
let pgFlushTimer = null;
let pgFlushing = false;
let pgDirty = false;

// Test-only in-memory stand-in for a pg Pool (CW11_PG_STUB=1). Exercises the
// full DB code path — boot load, debounced upsert, fallback — without a real
// Postgres server. Never used unless the env flag is explicitly set.
class StubPgPool {
  constructor() {
    this.rows = new Map();
  }
  on() {}
  async query(text, params) {
    const sql = String(text).trim().toUpperCase();
    if (sql.startsWith('CREATE TABLE')) return { rows: [] };
    if (sql.startsWith('SELECT')) {
      const data = this.rows.get(1);
      return { rows: data === undefined ? [] : [{ data }] };
    }
    if (sql.startsWith('INSERT')) {
      this.rows.set(1, JSON.parse(params[0]));
      return { rows: [] };
    }
    throw new Error('StubPgPool: unsupported query: ' + text);
  }
  async end() {}
}

function pgScheduleFlush(delayMs = 500) {
  pgDirty = true;
  if (pgFlushTimer) return;
  pgFlushTimer = setTimeout(() => {
    pgFlushTimer = null;
    pgFlush().catch(() => {});
  }, delayMs);
  if (pgFlushTimer.unref) pgFlushTimer.unref();
}

async function pgFlush() {
  if (!pgActive || !pgPool || pgFlushing || !pgDirty) return;
  pgFlushing = true;
  pgDirty = false;
  const payload = JSON.stringify(pgCache);
  try {
    await pgPool.query(
      'INSERT INTO cw11_store (id, data, updated_at) VALUES (1, $1::jsonb, now()) ' +
        'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
      [payload]
    );
  } catch (err) {
    // Never crash the request path: keep the in-memory mirror, log, and
    // retry shortly; the next save also re-schedules a flush.
    console.error('[store] Postgres write failed (will retry):', err.message);
    pgDirty = true;
    pgScheduleFlush(5000);
  } finally {
    pgFlushing = false;
    if (pgDirty && !pgFlushTimer) pgScheduleFlush(500);
  }
}

async function initPgStore() {
  let PoolImpl;
  if (process.env.CW11_PG_STUB === '1') {
    PoolImpl = StubPgPool;
    console.warn('[store] WARNING: CW11_PG_STUB=1 — using an in-memory stub Postgres (test only).');
  } else {
    try {
      PoolImpl = require('pg').Pool;
    } catch (err) {
      console.error('[store] DATABASE_URL is set but the "pg" package could not be loaded:', err.message);
      return false;
    }
  }
  const pool = new PoolImpl({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }, // Neon requires SSL
    connectionTimeoutMillis: 8000,
    max: 2,
  });
  if (typeof pool.on === 'function') {
    pool.on('error', (err) => console.error('[store] Postgres pool error:', err.message));
  }
  const work = (async () => {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS cw11_store (' +
        'id integer primary key, ' +
        'data jsonb not null, ' +
        'updated_at timestamptz not null default now())'
    );
    const result = await pool.query('SELECT data FROM cw11_store WHERE id = 1');
    if (result.rows && result.rows.length && result.rows[0].data != null) {
      const data =
        typeof result.rows[0].data === 'string' ? JSON.parse(result.rows[0].data) : result.rows[0].data;
      return { users: data.users || [], sessions: data.sessions || {} };
    }
    return { users: [], sessions: {} };
  })();
  // Boot must not hang on an unreachable database: cap the whole init.
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Postgres connect/load timed out after 15s')), 15000)
  );
  const loaded = await Promise.race([work, timeout]);
  pgPool = pool;
  pgCache = loaded;
  pgActive = true;
  console.log(
    '[store] Postgres store ready (cw11_store id=1, ' + loaded.users.length + ' user(s) loaded).'
  );
  return true;
}

// Best-effort final flush so a redeploy/restart does not lose the last saves.
process.on('SIGTERM', () => {
  if (!pgActive) return process.exit(0);
  const guard = setTimeout(() => process.exit(0), 3000);
  pgDirty = true;
  pgFlush()
    .catch(() => {})
    .finally(() => {
      clearTimeout(guard);
      process.exit(0);
    });
});

function storeLoad() {
  if (pgActive && pgCache) {
    // Deep copy: handlers mutate the returned object before saving, and the
    // mirror must not change until storeSave is called (file semantics).
    return JSON.parse(JSON.stringify(pgCache));
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      users: parsed.users || [],
      sessions: parsed.sessions || {},
      stats: parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : undefined,
    };
  } catch {
    return { users: [], sessions: {} };
  }
}

function storeSave(db) {
  if (pgActive) {
    pgCache = JSON.parse(JSON.stringify(db));
    pgScheduleFlush(500);
    return;
  }
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// Owner-only site stats: landing-page visit counts live on the store itself
// (db.stats) so they persist through the same save path as everything else.
// Counts start from when this shipped — there is no earlier history.
function ensureStats(db) {
  if (!db.stats || typeof db.stats !== 'object') db.stats = { visitsTotal: 0, visitsByDay: {} };
  if (typeof db.stats.visitsTotal !== 'number' || !Number.isFinite(db.stats.visitsTotal)) db.stats.visitsTotal = 0;
  if (!db.stats.visitsByDay || typeof db.stats.visitsByDay !== 'object') db.stats.visitsByDay = {};
  return db.stats;
}

function statsDayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
}

function recordVisit(db) {
  const stats = ensureStats(db);
  stats.visitsTotal += 1;
  const day = statsDayKey();
  stats.visitsByDay[day] = (stats.visitsByDay[day] || 0) + 1;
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
  '1m': 60 * 1000,
  '5m': 5 * 60 * 1000,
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
      // Volume (base units) + trade count, for the chart's candle inspect.
      v: Number.isFinite(parseFloat(c.v)) ? parseFloat(c.v) : 0,
      n: Number.isFinite(Number(c.n)) ? Number(c.n) : 0,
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
  entryTriggerPct: LOCKED_SETTINGS.entryPct, // 2 — move vs reference that arms an entry
  takeProfitPct: LOCKED_SETTINGS.takeProfitPct, // 3
  stopLossPct: Math.abs(LOCKED_SETTINGS.stopLossPct), // 1.5
  direction: 'both', // 'long' | 'short' | 'both'
});
const DAILY_LOSS_CAP_DEFAULT_USD = 10;

function defaultCoin(symbol) {
  return { symbol, ...COIN_DEFAULTS };
}

function defaultSettings() {
  return {
    maxPositions: LOCKED_SETTINGS.maxPositions, // 3
    dailyLossCapUsd: DAILY_LOSS_CAP_DEFAULT_USD,
    coins: ['BTC', 'ETH', 'SOL'].map(defaultCoin),
  };
}

// Normalizes whatever is stored on the user into the current per-coin
// shape. MIGRATION: the previous shape kept coins as a plain string array
// plus one shared block (tradeUsd / takeProfitPct / stopLossPct /
// direction) — each coin inherits those shared values.
function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeSettings(s) {
  if (!s || typeof s !== 'object' || !Array.isArray(s.coins)) return defaultSettings();
  const dailyLossCapUsd = finiteOr(s.dailyLossCapUsd, DAILY_LOSS_CAP_DEFAULT_USD);
  const isNewShape = s.coins.length > 0 && typeof s.coins[0] === 'object' && s.coins[0] !== null;
  if (isNewShape) {
    return {
      maxPositions: s.maxPositions,
      dailyLossCapUsd,
      coins: s.coins.map((c) => ({
        symbol: String(c.symbol || '').toUpperCase(),
        amountUsd: c.amountUsd,
        entryTriggerPct: finiteOr(c.entryTriggerPct, COIN_DEFAULTS.entryTriggerPct),
        takeProfitPct: c.takeProfitPct,
        stopLossPct: c.stopLossPct,
        direction: c.direction,
      })),
    };
  }
  // Old shape — convert on read.
  return {
    maxPositions: s.maxPositions,
    dailyLossCapUsd,
    coins: s.coins.map((sym) => ({
      symbol: String(sym || '').toUpperCase(),
      amountUsd: s.tradeUsd,
      entryTriggerPct: COIN_DEFAULTS.entryTriggerPct,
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
  if (body.dailyLossCapUsd != null &&
      (typeof body.dailyLossCapUsd !== 'number' || !Number.isFinite(body.dailyLossCapUsd) ||
       body.dailyLossCapUsd < 1 || body.dailyLossCapUsd > 500)) {
    return 'Daily loss cap must be between $1 and $500.';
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
    if (entry.entryTriggerPct != null &&
        (typeof entry.entryTriggerPct !== 'number' || !Number.isFinite(entry.entryTriggerPct) ||
         entry.entryTriggerPct < 0.3 || entry.entryTriggerPct > 10)) {
      return 'Entry trigger for ' + symbol + ' must be between 0.3% and 10%.';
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
    dailyLossCapUsd: finiteOr(body.dailyLossCapUsd, DAILY_LOSS_CAP_DEFAULT_USD),
    coins: body.coins.map((entry) => ({
      symbol: String(entry.symbol).toUpperCase(),
      amountUsd: entry.amountUsd,
      entryTriggerPct: finiteOr(entry.entryTriggerPct, COIN_DEFAULTS.entryTriggerPct),
      takeProfitPct: entry.takeProfitPct,
      stopLossPct: entry.stopLossPct,
      direction: entry.direction,
    })),
  };
}

// ---------------------------------------------------------------------------
// Trading engine — paper + live, one shared strategy core
// ---------------------------------------------------------------------------
//
// Strategy (mirrors the owner's own setup):
//   - Entry signal: price moved >= the coin's entryTriggerPct from its
//     reference price in a direction the coin's direction setting allows,
//     AND the candle filter agrees (>= 2 of the last 3 CLOSED 15m candles
//     green for a long, red for a short). The reference resets to the
//     current price after every scan that checked the coin, and after any
//     entry or exit on it.
//   - Exits: take-profit / stop-loss % from the per-coin settings, frozen
//     into the position (paper) or bracket (live) at entry.
//   - Fixed 2x leverage on every order. Position size: the coin's
//     amountUsd is the margin, so order notional = amountUsd x 2.
//   - Daily loss cap (settings.dailyLossCapUsd): realised PnL is tracked
//     per user per UTC day from the engine's own closed trades; once the
//     day's loss reaches the cap, entries stop until the next UTC day
//     (exits keep running).

const ENGINE_LEVERAGE = 2;
const ENGINE_SCAN_MS = 30 * 1000;
const ENGINE_FEE_RATE_PER_SIDE = 0.00045; // 0.045% per side, paper + live PnL estimates

const round2 = (n) => Math.round(n * 100) / 100;
const bareSymbol = (name) => String(name || '').split(':').pop().toUpperCase();

// --- Agent-key encryption (AES-256-GCM; key from ENCRYPTION_KEY env) -------

const AGENT_KEY_RE = /^0x[a-fA-F0-9]{64}$/;

function encryptionKey() {
  const raw = String(process.env.ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) return buf;
  } catch { /* fall through */ }
  return null;
}

function encryptSecret(plaintext) {
  const key = encryptionKey();
  if (!key) throw new Error('ENCRYPTION_KEY is not configured.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptSecret(enc) {
  const key = encryptionKey();
  if (!key) throw new Error('ENCRYPTION_KEY is not configured.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
}

// --- SDK loading (lazy, so the server still boots if deps are missing) -----

let _hlSdk = null;
let _hlUtils = null;
let _ethers = null;
let _sharedTransport = null;

function hlSdk() {
  if (!_hlSdk) _hlSdk = require('@nktkas/hyperliquid');
  return _hlSdk;
}
function hlUtils() {
  if (!_hlUtils) _hlUtils = require('@nktkas/hyperliquid/utils');
  return _hlUtils;
}
function ethersLib() {
  if (!_ethers) _ethers = require('ethers');
  return _ethers;
}

// --- Asset meta (szDecimals + asset ids for core and xyz universes) --------
//
// Asset ids: core assets use their universe index; xyz (HIP-3) assets use
// 110000 + universe index (the xyz dex is perp-dex index 1, and Hyperliquid
// numbers dex assets at 100000 + dexIndex x 10000 + index). Cross-checked
// against the SDK's SymbolConverter: BTC -> 0, xyz:TSLA -> 110001,
// xyz:GOOGL -> 110012.

let assetMetaCache = { at: 0, map: null };
const ASSET_META_CACHE_MS = 60 * 60 * 1000;

async function fetchAssetMeta() {
  const now = Date.now();
  if (assetMetaCache.map && now - assetMetaCache.at < ASSET_META_CACHE_MS) return assetMetaCache.map;
  const map = new Map();
  const core = await hlInfo({ type: 'meta' });
  (core && Array.isArray(core.universe) ? core.universe : []).forEach((asset, i) => {
    if (!asset || asset.isDelisted) return;
    const symbol = bareSymbol(asset.name);
    if (symbol && !map.has(symbol)) map.set(symbol, { szDecimals: asset.szDecimals, assetId: i, dex: null });
  });
  try {
    const xyz = await hlInfo({ type: 'meta', dex: 'xyz' });
    (xyz && Array.isArray(xyz.universe) ? xyz.universe : []).forEach((asset, i) => {
      if (!asset || asset.isDelisted) return;
      const symbol = bareSymbol(asset.name);
      if (symbol && !map.has(symbol)) map.set(symbol, { szDecimals: asset.szDecimals, assetId: 110000 + i, dex: 'xyz' });
    });
  } catch { /* xyz universe unavailable — core map still serves */ }
  assetMetaCache = { at: now, map };
  return map;
}

// Lot-size truncation (sizes always round DOWN to the asset's lot size).
function roundSize(size, szDecimals) {
  const f = 10 ** szDecimals;
  return Math.floor(size * f) / f;
}

function localFormatSize(size, szDecimals) {
  return String(roundSize(size, szDecimals));
}

// Hyperliquid tick rules: max (6 - szDecimals) decimals, max 5 significant
// figures for non-integers, truncated. Used only when the SDK's own
// formatter cannot be loaded.
function localFormatPrice(px, szDecimals) {
  const maxDec = Math.max(0, 6 - szDecimals);
  const f = 10 ** maxDec;
  let v = Math.floor(px * f) / f;
  if (v !== 0 && !Number.isInteger(v)) {
    const digits = Math.ceil(Math.log10(Math.abs(v)));
    const sf = 10 ** (5 - digits);
    v = Math.floor(v * sf) / sf;
  }
  return String(v);
}

function formatOrderPrice(px, szDecimals) {
  try {
    return hlUtils().formatPrice(String(px), szDecimals);
  } catch {
    return localFormatPrice(px, szDecimals);
  }
}

function formatOrderSize(size, szDecimals) {
  try {
    return hlUtils().formatSize(String(size), szDecimals);
  } catch {
    return localFormatSize(size, szDecimals);
  }
}

// --- Candle filter ----------------------------------------------------------

// Counts green/red among the last 3 CLOSED 15m candles, or null when fewer
// than 3 closed candles are available.
async function candleBias(symbol) {
  const candles = await fetchCandles(symbol, '15m');
  const now = Date.now();
  const closed = candles.filter((c) => c.t + CANDLE_INTERVALS['15m'] <= now);
  const last3 = closed.slice(-3);
  if (last3.length < 3) return null;
  let green = 0;
  let red = 0;
  for (const c of last3) {
    if (c.c >= c.o) green += 1;
    else red += 1;
  }
  return { green, red };
}

// --- Per-user engine state ---------------------------------------------------

function ensureEngineState(user) {
  if (!user.engineState || typeof user.engineState !== 'object') user.engineState = {};
  const st = user.engineState;
  if (!st.paperRefs || typeof st.paperRefs !== 'object') st.paperRefs = {};
  if (!st.liveRefs || typeof st.liveRefs !== 'object') st.liveRefs = {};
  if (!Array.isArray(st.liveBrackets)) st.liveBrackets = [];
  if (typeof st.paperDayPnlUsd !== 'number') st.paperDayPnlUsd = 0;
  if (typeof st.liveDayPnlUsd !== 'number') st.liveDayPnlUsd = 0;
  if (!Array.isArray(user.positions)) user.positions = [];
  if (!Array.isArray(user.paperHistory)) user.paperHistory = [];
  if (!Array.isArray(user.liveHistory)) user.liveHistory = [];
  if (typeof user.paperBalanceUsd !== 'number' || !Number.isFinite(user.paperBalanceUsd)) {
    user.paperBalanceUsd = PAPER_BALANCE_DEFAULT_USD;
  }
  return st;
}

function rollEngineDay(st, which) {
  const today = new Date().toISOString().slice(0, 10); // UTC day
  const dayKey = which + 'Day';
  if (st[dayKey] !== today) {
    st[dayKey] = today;
    st[which + 'DayPnlUsd'] = 0;
  }
}

// Live trade history (last 50, newest first): engine entries/exits plus
// manual orders/closes. Entries look like { symbol, kind, side, px, t,
// reason? } with kind 'entry' | 'exit' | 'manual-entry' | 'manual-close'
// and t in epoch ms. Feeds the chart markers via /api/trades.
function pushLiveHistory(user, entry) {
  ensureEngineState(user);
  user.liveHistory.unshift(entry);
  user.liveHistory = user.liveHistory.slice(0, 50);
}

// Shared entry-signal check. Returns 'long' | 'short' | null.
async function entrySignal(coin, ref, px) {
  const movePct = ((px - ref) / ref) * 100;
  let side = null;
  if (movePct >= coin.entryTriggerPct && (coin.direction === 'long' || coin.direction === 'both')) side = 'long';
  else if (movePct <= -coin.entryTriggerPct && (coin.direction === 'short' || coin.direction === 'both')) side = 'short';
  if (!side) return null;
  let bias = null;
  try {
    bias = await candleBias(coin.symbol);
  } catch {
    bias = null;
  }
  if (!bias) return null; // fail closed when candles cannot be read
  if (side === 'long' && bias.green < 2) return null;
  if (side === 'short' && bias.red < 2) return null;
  return side;
}

// --- Paper engine --------------------------------------------------------------

async function scanPaperUser(user, settings, priceMap, metaMap, notes) {
  const st = ensureEngineState(user);
  rollEngineDay(st, 'paper');

  // Exits first — TP/SL frozen into each position at entry.
  const stillOpen = [];
  for (const pos of user.positions) {
    const px = priceMap.get(pos.symbol);
    if (px == null) {
      stillOpen.push(pos);
      continue;
    }
    const movePct = pos.side === 'long'
      ? ((px - pos.entryPx) / pos.entryPx) * 100
      : ((pos.entryPx - px) / pos.entryPx) * 100;
    let reason = null;
    if (movePct >= pos.takeProfitPct) reason = 'tp';
    else if (movePct <= -pos.stopLossPct) reason = 'sl';
    if (!reason) {
      stillOpen.push(pos);
      continue;
    }
    const gross = (pos.side === 'long' ? px - pos.entryPx : pos.entryPx - px) * pos.size;
    const fees = (pos.size * pos.entryPx + pos.size * px) * ENGINE_FEE_RATE_PER_SIDE;
    const pnl = gross - fees;
    user.paperBalanceUsd = round2(user.paperBalanceUsd + pnl);
    st.paperDayPnlUsd = round2(st.paperDayPnlUsd + pnl);
    user.paperHistory.unshift({
      symbol: pos.symbol,
      side: pos.side,
      entryPx: pos.entryPx,
      exitPx: px,
      pnlUsd: round2(pnl),
      closedAt: new Date().toISOString(),
      reason,
    });
    st.paperRefs[pos.symbol] = px; // reference resets after an exit
    notes.push(
      'Paper ' + (reason === 'tp' ? 'take-profit' : 'stop-loss') + ': ' + pos.symbol + ' ' + pos.side +
      ' closed at $' + px + ' (' + (pnl >= 0 ? '+' : '-') + '$' + Math.abs(round2(pnl)).toFixed(2) + ').'
    );
  }
  user.positions = stillOpen;
  user.paperHistory = user.paperHistory.slice(0, 50);

  // Entries — blocked once the day's realised loss reaches the cap.
  const capHit = st.paperDayPnlUsd <= -settings.dailyLossCapUsd;
  for (const coin of settings.coins) {
    const px = priceMap.get(coin.symbol);
    if (px == null) continue;
    const ref = st.paperRefs[coin.symbol];
    if (ref == null) {
      st.paperRefs[coin.symbol] = px; // first sighting sets the baseline
      continue;
    }
    if (!capHit &&
        !user.positions.some((p) => p.symbol === coin.symbol) &&
        user.positions.length < settings.maxPositions) {
      const side = await entrySignal(coin, ref, px);
      if (side) {
        const meta = metaMap.get(coin.symbol);
        const size = roundSize((coin.amountUsd * ENGINE_LEVERAGE) / px, meta ? meta.szDecimals : 4);
        if (size > 0) {
          user.positions.push({
            symbol: coin.symbol,
            side,
            size,
            entryPx: px,
            takeProfitPct: coin.takeProfitPct,
            stopLossPct: coin.stopLossPct,
            openedAt: new Date().toISOString(),
          });
          notes.push('Paper entry: ' + coin.symbol + ' ' + side + ' ' + size + ' at $' + px + ' (2x, $' + coin.amountUsd + ' margin).');
        }
      }
    }
    st.paperRefs[coin.symbol] = px; // reference resets after each checked scan
  }
  if (capHit) notes.push('Paper entries paused: the daily loss cap for today has been reached. Exits still run.');
}

// --- Live engine ---------------------------------------------------------------

function getExchangeClient(user) {
  const hl = hlSdk();
  if (!_sharedTransport) _sharedTransport = new hl.HttpTransport();
  const wallet = new (ethersLib().Wallet)(decryptSecret(user.agentKeyEnc));
  // The agent key signs. Orders signed by an approved agent wallet apply
  // to the master account automatically, so no vault address is set here:
  // in the SDK that field is only for trading on behalf of a registered
  // vault, and Hyperliquid rejects orders that name a plain user account
  // as a vault ("Vault not registered").
  // Asset ids already encode the dex (110000+ for xyz), so one client
  // serves both universes.
  return new hl.ExchangeClient({
    transport: _sharedTransport,
    wallet,
  });
}

async function placeMarketOrder(client, user, meta, isBuy, size, reduceOnly, refPx) {
  // Market order = IOC limit priced through the book (10% band).
  const limitPx = isBuy ? refPx * 1.1 : refPx * 0.9;
  const res = await client.order(
    {
      orders: [{
        a: meta.assetId,
        b: isBuy,
        p: formatOrderPrice(limitPx, meta.szDecimals),
        s: formatOrderSize(size, meta.szDecimals),
        r: !!reduceOnly,
        t: { limit: { tif: 'Ioc' } },
      }],
      grouping: 'na',
    }
  );
  const statuses = res && res.response && res.response.data && res.response.data.statuses;
  const status = Array.isArray(statuses) ? statuses[0] : null;
  if (!status) throw new Error('Hyperliquid returned no order status.');
  if (status.error) throw new Error('Hyperliquid rejected the order: ' + status.error);
  return status;
}

async function scanLiveUser(user, settings, priceMap, metaMap, notes) {
  const st = ensureEngineState(user);
  rollEngineDay(st, 'live');
  if (!publicUser(user).proAccess) throw new Error('Live strategy stopped: this account no longer has Pro access.');
  if (!user.walletAddress) throw new Error('Live strategy stopped: no wallet address is saved.');
  if (!user.agentKeyEnc) throw new Error('Live strategy stopped: no agent key is saved.');

  const live = await fetchLivePortfolio(user.walletAddress);
  if (!live || live.error) throw new Error('Live strategy: could not read your Hyperliquid account (' + ((live && live.error) || 'no data') + ').');
  const actual = new Map(); // bare symbol -> live position (core wins ties)
  for (const p of live.positions) {
    const sym = bareSymbol(p.coin);
    if (sym && !actual.has(sym)) actual.set(sym, p);
  }

  // Reconcile: brackets for positions that are no longer open are dropped
  // (closed outside the engine, or already exited).
  st.liveBrackets = st.liveBrackets.filter((b) => actual.has(b.symbol));

  let client = null;
  const getClient = () => {
    if (!client) client = getExchangeClient(user);
    return client;
  };

  // Exits — brackets frozen at entry, checked against the live price.
  for (const bracket of [...st.liveBrackets]) {
    const pos = actual.get(bracket.symbol);
    const px = priceMap.get(bracket.symbol);
    if (!pos || px == null) continue;
    const movePct = bracket.side === 'long'
      ? ((px - bracket.entryPx) / bracket.entryPx) * 100
      : ((bracket.entryPx - px) / bracket.entryPx) * 100;
    let reason = null;
    if (movePct >= bracket.takeProfitPct) reason = 'tp';
    else if (movePct <= -bracket.stopLossPct) reason = 'sl';
    if (!reason) continue;
    const meta = metaMap.get(bracket.symbol);
    if (!meta) throw new Error('Live strategy: no market data for ' + bracket.symbol + ' — exit not placed.');
    const size = Math.abs(pos.size);
    await placeMarketOrder(getClient(), user, meta, bracket.side === 'short', size, true, px);
    const gross = (bracket.side === 'long' ? px - bracket.entryPx : bracket.entryPx - px) * size;
    const fees = (size * bracket.entryPx + size * px) * ENGINE_FEE_RATE_PER_SIDE;
    st.liveDayPnlUsd = round2(st.liveDayPnlUsd + gross - fees);
    st.liveBrackets = st.liveBrackets.filter((b) => b !== bracket);
    pushLiveHistory(user, { symbol: bracket.symbol, kind: 'exit', side: bracket.side, px, t: Date.now(), reason });
    st.liveRefs[bracket.symbol] = px; // reference resets after an exit
    notes.push(
      'Live ' + (reason === 'tp' ? 'take-profit' : 'stop-loss') + ': ' + bracket.symbol + ' ' + bracket.side +
      ' closed at $' + px + ' (estimated ' + (gross - fees >= 0 ? '+' : '-') + '$' + Math.abs(round2(gross - fees)).toFixed(2) + ').'
    );
  }

  // Entries — blocked once the day's realised loss reaches the cap.
  const capHit = st.liveDayPnlUsd <= -settings.dailyLossCapUsd;
  for (const coin of settings.coins) {
    const px = priceMap.get(coin.symbol);
    if (px == null) continue;
    const ref = st.liveRefs[coin.symbol];
    if (ref == null) {
      st.liveRefs[coin.symbol] = px; // first sighting sets the baseline
      continue;
    }
    if (!capHit &&
        !st.liveBrackets.some((b) => b.symbol === coin.symbol) &&
        !actual.has(coin.symbol) &&
        st.liveBrackets.length < settings.maxPositions) {
      const side = await entrySignal(coin, ref, px);
      if (side) {
        const meta = metaMap.get(coin.symbol);
        if (!meta) {
          notes.push('Live entry skipped for ' + coin.symbol + ': no market data available.');
        } else {
          const size = roundSize((coin.amountUsd * ENGINE_LEVERAGE) / px, meta.szDecimals);
          if (size > 0) {
            const exch = getClient();
            await exch.updateLeverage({ asset: meta.assetId, isCross: true, leverage: ENGINE_LEVERAGE });
            await placeMarketOrder(exch, user, meta, side === 'long', size, false, px);
            // The bracket's entry price is the scan price; the IOC fill
            // lands inside the slippage band around it.
            st.liveBrackets.push({
              symbol: coin.symbol,
              side,
              size,
              entryPx: px,
              takeProfitPct: coin.takeProfitPct,
              stopLossPct: coin.stopLossPct,
              openedAt: new Date().toISOString(),
            });
            pushLiveHistory(user, { symbol: coin.symbol, kind: 'entry', side, px, t: Date.now() });
            notes.push('Live entry: ' + coin.symbol + ' ' + side + ' ' + size + ' at about $' + px + ' (2x, $' + coin.amountUsd + ' margin).');
          }
        }
      }
    }
    st.liveRefs[coin.symbol] = px; // reference resets after each checked scan
  }
  if (capHit) notes.push('Live entries paused: the daily loss cap for today has been reached. Exits still run.');
}

// --- Manual trading (orders the user places themselves) -------------------
//
// Manual orders go through the same ExchangeClient path as the live
// engine, at the same fixed 2x leverage, and work whether or not the
// strategy engine is running. Before any order is placed, the saved agent
// wallet is re-checked against Hyperliquid's extraAgents list, so an
// unapproved (or since-revoked) agent key can never reach the exchange.

// Plain-language reason manual trading is unavailable for this user, or
// null when they can trade.
function manualTradeBlock(user) {
  const view = publicUser(user);
  if (!view.proAccess) return 'Manual trading needs Pro access.';
  if (!user.walletAddress) return 'Save your wallet address first, then you can trade.';
  if (!user.agentKeyEnc) return 'Add your trade-only agent key first, then you can trade.';
  return null;
}

// Error string when the saved agent wallet is not (or no longer) approved
// for the user's wallet on Hyperliquid; null when it is approved.
async function agentApprovalError(user) {
  if (!user.agentAddress) return null; // older records — the exchange itself still refuses unapproved agents
  let agents;
  try {
    agents = await hlInfo({ type: 'extraAgents', user: user.walletAddress });
  } catch {
    return 'Could not check your API wallets with Hyperliquid right now. Please try again in a moment.';
  }
  const nowMs = Date.now();
  const approved = Array.isArray(agents) && agents.some((a) =>
    a && String(a.address || '').toLowerCase() === String(user.agentAddress).toLowerCase() &&
    (a.validUntil == null || Number(a.validUntil) > nowMs));
  if (!approved) {
    return 'That agent wallet is not approved for your wallet yet. In Hyperliquid, open Settings → API Wallets, create an API wallet and approve it, then paste its private key here.';
  }
  return null;
}

// Current market price + asset meta for one symbol, for manual orders.
async function manualOrderContext(symbol) {
  const markets = await fetchMarkets();
  const entry = markets.find((m) => m.symbol === symbol);
  const metaMap = await fetchAssetMeta();
  return { px: entry ? entry.price : null, meta: metaMap.get(symbol) || null };
}

// --- Engine pass (every 30s over every user with an engine on) ---------------

let enginePassRunning = false;

async function runEnginePass() {
  if (enginePassRunning) return;
  enginePassRunning = true;
  try {
    const db = store.load();
    const active = db.users.filter((u) => u.enginePaperOn || u.engineLiveOn);
    if (!active.length) return;
    let markets = null;
    let metaMap = null;
    try {
      markets = await fetchMarkets();
      metaMap = await fetchAssetMeta();
    } catch (e) {
      for (const user of active) {
        user.lastEngineError = 'Price feed unavailable: ' + (e && e.message ? e.message : String(e));
        user.lastEngineScanAt = new Date().toISOString();
      }
      store.save(db);
      return;
    }
    const priceMap = new Map(markets.map((m) => [m.symbol, m.price]));
    for (const user of active) {
      const notes = [];
      try {
        const settings = normalizeSettings(user.settings);
        if (user.enginePaperOn) await scanPaperUser(user, settings, priceMap, metaMap, notes);
        if (user.engineLiveOn) await scanLiveUser(user, settings, priceMap, metaMap, notes);
        user.lastEngineError = null;
      } catch (e) {
        user.lastEngineError = String((e && e.message) || e);
      }
      user.lastEngineScanAt = new Date().toISOString();
      if (notes.length) user.lastEngineNote = notes.join(' ');
    }
    store.save(db);
  } finally {
    enginePassRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Embedded public assets (from public/ — served at the same paths)
// ---------------------------------------------------------------------------

const ASSETS = {
  "index.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Cryptoworld 11 — Trading Strategy Platform</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<meta name=\"theme-color\" content=\"#0b0e11\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<link rel=\"apple-touch-icon\" href=\"/icons/icon-192.png\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signin.html\">Sign in</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Start on paper. Go live when you say so.</h1>\n  <p class=\"muted\">Cryptoworld 11 is a trading strategy platform where you connect your own wallet, practice with paper trading, then trade with your own funds using the strategy you set. You choose your profit targets and your stop for losses, your money stays in your wallet, and the risks are clear from the start.</p>\n\n  <div class=\"card\">\n    <h2>How it works</h2>\n    <p>1. Read the Risk Policy and agree.<br>\n       2. Create your free account — paper trading starts with a free 2-day trial.<br>\n       3. When you're ready, subscribe to Pro ($45/month) and connect your own wallet to go live.</p>\n    <p><a class=\"btn\" href=\"/signup.html\">Create my free account</a>\n       <a class=\"btn secondary\" href=\"/policy.html\">Read the Risk Policy</a></p>\n  </div>\n\n  <div class=\"card\">\n    <h2>Locked strategy settings (same for everyone)</h2>\n    <table>\n      <tr><td>Directions</td><td>Long + Short</td></tr>\n      <tr><td>Entry</td><td>±2% move</td></tr>\n      <tr><td>Take profit</td><td>+3%</td></tr>\n      <tr><td>Stop loss</td><td>−1.5%</td></tr>\n      <tr><td>Per trade</td><td>$25</td></tr>\n      <tr><td>Max open positions</td><td>3</td></tr>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Plans</h2>\n    <p><strong>Paper</strong> — Free (2-day trial), no wallet needed.<br>\n       <strong>Pro</strong> — $45/month. Live trading with your own connected wallet.</p>\n  </div>\n</main>\n</body>\n</html>\n",
  "policy.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Risk Policy — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signup.html\">Create account</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Risk Policy</h1>\n  <div class=\"card\">\n    <div class=\"policy-box\" id=\"policyText\">Loading…</div>\n    <p class=\"muted\" id=\"policyVersion\"></p>\n    <p><a class=\"btn\" href=\"/signup.html\">Continue to sign-up</a></p>\n  </div>\n</main>\n<script>\nfetch('/api/policy').then(r => r.json()).then(d => {\n  document.getElementById('policyText').textContent = d.text;\n  document.getElementById('policyVersion').textContent = 'Policy version ' + d.version;\n});\n</script>\n</body>\n</html>\n",
  "signup.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Create account — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<meta name=\"theme-color\" content=\"#0b0e11\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<link rel=\"apple-touch-icon\" href=\"/icons/icon-192.png\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signin.html\">Sign in</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Create your free account</h1>\n\n  <div class=\"card\">\n    <h2>Step 1 of 2 — Read the Risk Policy and click to agree</h2>\n    <div class=\"policy-box\" id=\"policyText\">Loading…</div>\n    <div class=\"check\">\n      <input type=\"checkbox\" id=\"agree\">\n      <label for=\"agree\">I have read and agree to the Risk Policy.</label>\n    </div>\n    <p class=\"muted\" id=\"gateMsg\">Agree to the policy first — your account form unlocks after that.</p>\n  </div>\n\n  <div class=\"card\">\n    <h2>Step 2 of 2 — Your account</h2>\n    <form id=\"signupForm\">\n      <label for=\"name\">Your name</label>\n      <input type=\"text\" id=\"name\" autocomplete=\"name\" disabled>\n      <label for=\"email\">Email address</label>\n      <input type=\"email\" id=\"email\" autocomplete=\"email\" disabled>\n      <label for=\"password\">Password (at least 8 characters)</label>\n      <input type=\"password\" id=\"password\" autocomplete=\"new-password\" disabled>\n      <p class=\"err\" id=\"err\"></p>\n      <button class=\"btn\" id=\"createBtn\" type=\"submit\" disabled>Create my free account</button>\n    </form>\n    <p class=\"muted\">Paper trading starts right away with a free 2-day trial. No wallet needed for paper.</p>\n    <p class=\"muted\">After you create your account, the dashboard shows you how to connect your Hyperliquid wallet, step by step.</p>\n  </div>\n</main>\n<script>\nconst agree = document.getElementById('agree');\nconst fields = ['name', 'email', 'password'].map(id => document.getElementById(id));\nconst createBtn = document.getElementById('createBtn');\nconst gateMsg = document.getElementById('gateMsg');\n\nfetch('/api/policy').then(r => r.json()).then(d => {\n  document.getElementById('policyText').textContent = d.text;\n});\n\nagree.addEventListener('change', () => {\n  fields.forEach(f => { f.disabled = !agree.checked; });\n  createBtn.disabled = !agree.checked;\n  gateMsg.textContent = agree.checked\n    ? 'Policy agreed. Now create your account.'\n    : 'Agree to the policy first — your account form unlocks after that.';\n});\n\ndocument.getElementById('signupForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('err');\n  err.textContent = '';\n  const res = await fetch('/api/signup', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      name: document.getElementById('name').value,\n      email: document.getElementById('email').value,\n      password: document.getElementById('password').value,\n      policyAgreed: agree.checked,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Sign-up failed.'; return; }\n  window.location.href = '/dashboard.html';\n});\n</script>\n</body>\n</html>\n",
  "signin.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Sign in — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<meta name=\"theme-color\" content=\"#0b0e11\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<link rel=\"apple-touch-icon\" href=\"/icons/icon-192.png\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signup.html\">Create account</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Sign in</h1>\n  <div class=\"card\">\n    <form id=\"signinForm\">\n      <label for=\"email\">Email address</label>\n      <input type=\"email\" id=\"email\" autocomplete=\"email\">\n      <label for=\"password\">Password</label>\n      <input type=\"password\" id=\"password\" autocomplete=\"current-password\">\n      <p class=\"err\" id=\"err\"></p>\n      <button class=\"btn\" type=\"submit\">Sign in</button>\n    </form>\n  </div>\n</main>\n<script>\ndocument.getElementById('signinForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('err');\n  err.textContent = '';\n  const res = await fetch('/api/signin', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      email: document.getElementById('email').value,\n      password: document.getElementById('password').value,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Sign-in failed.'; return; }\n  window.location.href = '/dashboard.html';\n});\n</script>\n</body>\n</html>\n",
  "dashboard.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Dashboard — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<meta name=\"theme-color\" content=\"#0b0e11\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<link rel=\"apple-touch-icon\" href=\"/icons/icon-192.png\">\n<style>\n/* Dashboard-only dark exchange theme (Moomoo-style). All rules live in this\n   page's own style block, so the other pages keep their current look. */\nbody { background: #0b0e11; color: #eaecef; }\na { color: #6fd3ff; }\n.wrap { max-width: 960px; }\nheader.site { max-width: 960px; }\n.logo span { color: #2ebd85; }\n.card { background: #16181d; border: 1px solid #26292f; border-radius: 16px; padding: 18px; margin: 14px 0; }\nh2 { color: #eaecef; }\n.muted { color: #848e9c; }\nlabel { color: #848e9c; }\n.err { color: #f6465d; }\n.ok { color: #2ebd85; }\n.badge { background: #26292f; color: #eaecef; }\n.btn { background: #2ebd85; }\n.btn.secondary { background: #26292f; color: #eaecef; }\ninput[type=text], input[type=email], input[type=password], input[type=number], select { background: #1e2126; border: 1px solid #2c2f36; color: #eaecef; }\ntable td { border-bottom: 1px solid #22252b; }\n.tabs { margin: 14px 0 4px; }\n.tab { background: #1a1d21; border: 1px solid #2c2f36; color: #eaecef; }\n.tab.active { background: #2ebd85; border-color: #2ebd85; color: #fff; }\n.policy-box { background: #10141a; border-color: #2c2f36; }\n\n/* Wallet onboarding guide */\n#walletGuide ol { padding-left: 20px; line-height: 1.55; margin: 8px 0; }\n#walletGuide li { margin: 6px 0; }\n\n/* Header row */\n.dash-head { display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 6px; }\n.dash-title { font-size: 30px; margin: 0; line-height: 1.1; }\n.dash-acct { text-align: right; }\n#hello { font-weight: 700; margin-bottom: 4px; }\n\n/* Picked-coin cards (top) */\n.picked-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; margin: 14px 0 2px; }\n.pick-card { background: #1a1d21; border: 1px solid #26292f; border-radius: 14px; padding: 14px; cursor: pointer; }\n.pick-card.active { border-color: #2ebd85; }\n.pick-sym { font-size: 15px; font-weight: 700; color: #eaecef; }\n.pick-price { font-size: 20px; font-weight: 800; margin: 4px 0 2px; }\n.pick-chg { font-weight: 700; font-size: 14px; }\n.pick-chg.up { color: #2ebd85; }\n.pick-chg.down { color: #f6465d; }\n.spark { width: 100%; height: 36px; display: block; margin-top: 8px; }\n.picked-empty { margin: 14px 0 2px; }\n\n/* Big chart */\n#priceChart { width: 100%; height: 220px; display: block; background: #10141a; border-radius: 12px; }\n.chart-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }\n#chartSymbol { font-size: 26px; font-weight: 800; }\n#chartPrice { font-size: 20px; font-weight: 700; margin-left: 10px; }\n#chartChange { margin-left: 8px; font-weight: 700; }\n.intbtn { padding: 6px 12px; border-radius: 999px; border: 1px solid #2c2f36; background: #1a1d21; color: #eaecef; cursor: pointer; font-weight: 700; }\n.intbtn.active { background: #2ebd85; border-color: #2ebd85; color: #fff; }\n\n/* Candle inspect readout — fixed line directly above the chart */\n#candleInfo { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; background: #10141a; border: 1px solid #26292f; border-radius: 10px; padding: 8px 12px; margin-bottom: 10px; font-size: 13px; font-variant-numeric: tabular-nums; min-height: 18px; }\n#candleInfo .ci-time { color: #eaecef; font-weight: 700; }\n#candleInfo .ci-lab { color: #848e9c; }\n#candleInfo .ci-up { color: #2ebd85; font-weight: 700; }\n#candleInfo .ci-down { color: #f6465d; font-weight: 700; }\n#priceChart { touch-action: pan-y; cursor: crosshair; }\n\n/* Market list rows */\n.mtable td { padding: 12px 6px; }\n.mtable thead td { color: #848e9c; font-size: 13px; border-bottom: 1px solid #26292f; }\n.mtable .num { text-align: right; font-variant-numeric: tabular-nums; }\n.mtable thead .num { text-align: right; }\n#marketsBody tr { cursor: pointer; }\n#marketsBody tr.activerow td { background: #1e242c; }\n.coinName { cursor: pointer; color: #eaecef; font-size: 15px; }\n.coinSub { display: block; color: #848e9c; font-size: 12px; margin-top: 2px; }\n.rowPrice { font-weight: 700; }\n\n/* Per-coin settings cards */\n.coin-card { background: #1a1d21; border: 1px solid #26292f; border-radius: 14px; padding: 14px; margin: 10px 0; }\n.coin-card h3 { margin: 0 0 6px; }\n.coin-card .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0 12px; }\n\n/* Portfolio rows: keep the symbol readable (styles.css mutes first cells) */\n#positionsList td:first-child { color: #eaecef; font-weight: 700; }\n.closePosBtn { padding: 6px 12px; font-size: 13px; }\n\n/* Phone widths: keep cards, chart and market rows inside the screen */\nhtml, body { overflow-x: hidden; }\ncanvas { max-width: 100%; }\n@media (max-width: 480px) {\n  .wrap { padding: 16px 10px 48px; }\n  .card { padding: 14px; border-radius: 14px; }\n  .dash-title { font-size: 24px; }\n  .dash-acct { text-align: left; }\n  .picked-grid { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 8px; }\n  #chartSymbol { font-size: 20px; }\n  #chartPrice { font-size: 16px; }\n  #priceChart { height: 180px; }\n  .mtable td { padding: 10px 4px; font-size: 14px; }\n  .mtable .num { white-space: nowrap; }\n  .coin-card .grid { grid-template-columns: 1fr 1fr; }\n  .btn { padding: 10px 14px; font-size: 15px; }\n  .intbtn { padding: 8px 11px; min-height: 36px; }\n  #candleInfo { font-size: 12px; gap: 3px 10px; padding: 7px 10px; }\n  #profileWallet { word-break: break-all; }\n  /* Wide tables scroll sideways inside their own card, never the page */\n  #positionsList, #paperPositions, #livePortfolio, #paperOpenPositions, #paperTradeHistory { overflow-x: auto; -webkit-overflow-scrolling: touch; }\n  #positionsList td, #paperPositions td, #livePortfolio td, #paperOpenPositions td, #paperTradeHistory td { white-space: nowrap; }\n}\n</style>\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"#\" id=\"signOut\">Sign out</a></nav>\n</header>\n<main class=\"wrap\">\n  <div class=\"dash-head\">\n    <h1 class=\"dash-title\">Markets</h1>\n    <div class=\"dash-acct\">\n      <div id=\"hello\">Your dashboard</div>\n      <span class=\"badge\" id=\"planBadge\">…</span> <span class=\"muted\" id=\"trialInfo\"></span>\n    </div>\n  </div>\n\n  <div class=\"tabs\">\n    <button class=\"tab active\" id=\"tabPaper\">Paper</button>\n    <button class=\"tab\" id=\"tabLive\">Live</button>\n  </div>\n  <p class=\"muted\">Tip: add this page to your home screen to open it like an app.</p>\n\n  <div id=\"pickedCards\" class=\"picked-grid\"></div>\n\n  <div class=\"card\">\n    <div class=\"chart-head\">\n      <div>\n        <span id=\"chartSymbol\">BTC</span><span id=\"chartPrice\"></span><span id=\"chartChange\"></span>\n      </div>\n      <div>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"1m\">1m</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"5m\">5m</button>\n        <button type=\"button\" class=\"intbtn active\" data-interval=\"15m\">15m</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"1h\">1h</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"4h\">4h</button>\n        <button type=\"button\" class=\"intbtn\" data-interval=\"1d\">1d</button>\n      </div>\n    </div>\n    <div id=\"candleInfo\">Loading candle details…</div>\n    <canvas id=\"priceChart\"></canvas>\n    <p class=\"muted\" id=\"chartMsg\">Loading chart…</p>\n    <div id=\"manualTradeBox\" style=\"margin-top:18px\">\n      <h3>Trade <span id=\"manualCoin\">BTC</span> yourself</h3>\n      <p class=\"muted\">Manual orders are real-money market orders at a fixed 2x leverage, placed through your own wallet with your saved trade-only agent key. The strategy does not need to be running.</p>\n      <label for=\"manualAmount\">Amount USD ($10–$10,000)</label>\n      <input type=\"number\" id=\"manualAmount\" min=\"10\" max=\"10000\" step=\"1\">\n      <p>\n        <button class=\"btn\" id=\"manualBuyBtn\" type=\"button\">Buy / Long</button>\n        <button class=\"btn secondary\" id=\"manualSellBtn\" type=\"button\">Sell / Short</button>\n      </p>\n      <p class=\"err\" id=\"manualErr\"></p>\n      <p class=\"ok\" id=\"manualOk\"></p>\n    </div>\n  </div>\n\n  <section id=\"panelPaper\">\n    <div class=\"card\">\n      <h2>Paper trading</h2>\n      <p class=\"muted\">Practice money only — paper results are not real money. No wallet needed. The strategy runs on live Hyperliquid prices with your per-coin settings, at a fixed 2x leverage.</p>\n      <p id=\"paperStatus\">Paper strategy: stopped.</p>\n      <p>\n        <button class=\"btn\" id=\"paperStartBtn\" type=\"button\">Start paper strategy</button>\n        <button class=\"btn secondary\" id=\"paperStopBtn\" type=\"button\">Stop paper strategy</button>\n      </p>\n      <p class=\"err\" id=\"paperEngineErr\"></p>\n      <h3>Open paper positions</h3>\n      <div id=\"paperOpenPositions\"><p class=\"muted\">None.</p></div>\n      <h3>Recent paper trades</h3>\n      <div id=\"paperTradeHistory\"><p class=\"muted\">No closed paper trades yet.</p></div>\n    </div>\n  </section>\n\n  <section id=\"panelLive\" hidden>\n    <div class=\"card\">\n      <h2>Live trading</h2>\n      <p class=\"err\" id=\"liveBlock\"></p>\n      <div id=\"walletBox\">\n        <h3>Connect your wallet</h3>\n        <div id=\"walletGuide\">\n          <p><strong>Make sure you have a Hyperliquid wallet</strong></p>\n          <ol>\n            <li>You need a Hyperliquid account. If you don't have one, go to hyperliquid.xyz, connect your own wallet (like MetaMask), and deposit USDC — your money always stays in your own wallet.</li>\n            <li>Copy your wallet address (it starts with 0x) and paste it below, then press Save wallet address.</li>\n            <li>In Hyperliquid, open the API page and create an API wallet, then approve it. Copy that API wallet's private key and paste it in the agent key box below. That key can trade only — it can never withdraw your money.</li>\n            <li>Pick your coins and your settings, then press Start strategy.</li>\n          </ol>\n          <p><strong>Everything stays private. Your money stays in your own wallet, and you control your own keys — we never hold your money.</strong></p>\n          <p class=\"err\"><strong>Never paste your main wallet's private key or seed phrase anywhere — only the API wallet key belongs here.</strong></p>\n        </div>\n        <p id=\"walletGuideLink\" hidden><a href=\"#\" id=\"walletGuideShow\">How it works</a></p>\n        <p class=\"muted\">Your own Hyperliquid wallet address. The app never holds your money — funds stay in your wallet, and trades are signed with the trade-only agent key below.</p>\n        <label for=\"walletAddress\">Your own Hyperliquid wallet address</label>\n        <input type=\"text\" id=\"walletAddress\" placeholder=\"0x…\">\n        <p class=\"err\" id=\"walletErr\"></p>\n        <p class=\"ok\" id=\"walletOk\"></p>\n        <button class=\"btn\" id=\"connectBtn\">Save wallet address</button>\n      </div>\n      <div id=\"agentBox\" style=\"margin-top:20px\">\n        <h3>Trade-only agent key</h3>\n        <p class=\"muted\">Create an API wallet inside Hyperliquid and approve it, then paste its private key here. It can trade only — it can never withdraw. Your key is stored encrypted.</p>\n        <label for=\"agentKey\">Trade-only API key</label>\n        <input type=\"password\" id=\"agentKey\" placeholder=\"0x…\" autocomplete=\"off\">\n        <p class=\"err\" id=\"agentErr\"></p>\n        <p class=\"ok\" id=\"agentOk\"></p>\n        <button class=\"btn\" id=\"agentBtn\" type=\"button\">Save agent key</button>\n      </div>\n      <div style=\"margin-top:20px\">\n        <h3>Live strategy</h3>\n        <p class=\"muted\">All orders use fixed 2x leverage, your per-coin settings, and your daily loss cap.</p>\n        <p id=\"liveStatus\">Live strategy: stopped.</p>\n        <p>\n          <button class=\"btn\" id=\"liveStartBtn\" type=\"button\">Start strategy</button>\n          <button class=\"btn secondary\" id=\"liveStopBtn\" type=\"button\">Stop strategy</button>\n        </p>\n        <p class=\"err\" id=\"liveEngineErr\"></p>\n      </div>\n      <div style=\"margin-top:20px\">\n        <h3>Pro — $45/month</h3>\n        <p class=\"muted\" id=\"proInfo\"></p>\n        <button class=\"btn secondary\" id=\"subscribeBtn\">Subscribe with Stripe (placeholder)</button>\n        <p class=\"err\" id=\"subMsg\"></p>\n        <div id=\"subManage\" hidden>\n          <p class=\"muted\" id=\"subCancelNote\"></p>\n          <button class=\"btn secondary\" id=\"cancelSubBtn\">Cancel subscription</button>\n          <button class=\"btn secondary\" id=\"resumeSubBtn\" hidden>Undo — keep my subscription</button>\n          <p id=\"subManageMsg\"></p>\n        </div>\n      </div>\n    </div>\n  </section>\n\n  <div class=\"card\">\n    <h2>Markets</h2>\n    <p class=\"muted\" id=\"marketsMsg\">Loading live prices…</p>\n    <label for=\"marketSearch\">Search markets</label>\n    <input type=\"text\" id=\"marketSearch\" placeholder=\"Search any coin or stock\">\n    <div class=\"check\">\n      <input type=\"checkbox\" id=\"showAllMarkets\">\n      <label for=\"showAllMarkets\">Show all markets</label>\n    </div>\n    <p class=\"muted\" id=\"marketsCount\"></p>\n    <table class=\"mtable\">\n      <thead>\n        <tr><td>Trade</td><td>Coin</td><td class=\"num\">Price</td><td class=\"num\">24h %</td></tr>\n      </thead>\n      <tbody id=\"marketsBody\"></tbody>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Your coins</h2>\n    <p class=\"muted\">Every coin you tick above gets its own settings card — its own amount, entry trigger, profit target, stop, and direction. The strategy trades with the numbers on each card.</p>\n    <div id=\"coinCards\"></div>\n    <form id=\"settingsForm\">\n      <label for=\"fMaxPos\">Max open positions (1–5)</label>\n      <input type=\"number\" id=\"fMaxPos\" min=\"1\" max=\"5\" step=\"1\">\n      <label for=\"fDailyCap\">Daily loss cap USD ($1–$500) — entries stop for the day once realised losses reach it</label>\n      <input type=\"number\" id=\"fDailyCap\" min=\"1\" max=\"500\" step=\"1\">\n      <p class=\"err\" id=\"settingsErr\"></p>\n      <p class=\"ok\" id=\"settingsOk\"></p>\n      <button class=\"btn\" type=\"submit\">Save settings</button>\n    </form>\n  </div>\n\n  <div class=\"card\">\n    <h2>My profile</h2>\n    <table>\n      <tr><td>Email</td><td id=\"profileEmail\">…</td></tr>\n      <tr><td>Plan</td><td id=\"profilePlan\">…</td></tr>\n      <tr><td>Mode</td><td id=\"profileMode\">Paper</td></tr>\n      <tr><td>Wallet</td><td id=\"profileWallet\">Not connected</td></tr>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Portfolio &amp; positions</h2>\n    <p id=\"paperBalance\">Paper balance: …</p>\n    <p class=\"muted\">Paper results are not real money. Live figures come straight from Hyperliquid for your connected wallet.</p>\n    <div id=\"paperPositions\"></div>\n    <div id=\"livePortfolio\"></div>\n    <div id=\"positionsList\"></div>\n  </div>\n</main>\n<script>\nlet me = null;\nlet marketsTimer = null;\nconst selectedCoins = new Set();\nconst coinSettings = new Map();\nconst COIN_DEFAULTS = { amountUsd: 25, entryTriggerPct: 2, takeProfitPct: 3, stopLossPct: 1.5, direction: 'both' };\nlet allMarkets = [];\nlet activeCoin = 'BTC';\nlet chartInterval = '15m';\nlet lastCandles = [];\nlet lastMarkers = [];\nlet inspectIdx = null;\nconst sparkCache = new Map();\nconst sparkFetchedAt = new Map();\n\nfunction fmtPrice(n) {\n  if (n >= 1) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });\n  return String(Number(n.toFixed(6)));\n}\nfunction fmtVol(n) {\n  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';\n  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';\n  return n.toFixed(0);\n}\n\nfunction marketRow(m) {\n  const chg = m.change24hPct == null ? '—' : (m.change24hPct >= 0 ? '+' : '') + m.change24hPct.toFixed(2) + '%';\n  const cls = m.change24hPct == null ? '' : (m.change24hPct >= 0 ? 'ok' : 'err');\n  const checked = selectedCoins.has(m.symbol) ? ' checked' : '';\n  const rowCls = m.symbol === activeCoin ? ' class=\"activerow\"' : '';\n  const sub = m.volume24h == null ? 'Hyperliquid' : 'Vol $' + fmtVol(m.volume24h);\n  return '<tr data-symbol=\"' + m.symbol + '\"' + rowCls + '><td><input type=\"checkbox\" class=\"coinPick\" data-symbol=\"' + m.symbol + '\"' + checked + '></td>' +\n    '<td><strong class=\"coinName\" data-symbol=\"' + m.symbol + '\">' + m.symbol + '</strong><span class=\"coinSub\">' + sub + '</span></td>' +\n    '<td class=\"num rowPrice\">$' + fmtPrice(m.price) + '</td>' +\n    '<td class=\"num ' + cls + '\">' + chg + '</td></tr>';\n}\n\nfunction visibleMarkets() {\n  const q = document.getElementById('marketSearch').value.trim().toUpperCase();\n  if (q) return allMarkets.filter(m => m.symbol.indexOf(q) !== -1);\n  if (document.getElementById('showAllMarkets').checked) return allMarkets;\n  return allMarkets.filter(m => m.featured);\n}\n\nfunction renderMarkets() {\n  const body = document.getElementById('marketsBody');\n  const featuredCount = allMarkets.filter(m => m.featured).length;\n  document.getElementById('marketsCount').textContent = featuredCount + ' featured · ' + allMarkets.length + ' markets on Hyperliquid';\n  const rows = visibleMarkets();\n  if (!rows.length) {\n    body.innerHTML = '<tr><td colspan=\"4\" class=\"muted\">No markets match your search.</td></tr>';\n    return;\n  }\n  body.innerHTML = rows.map(marketRow).join('');\n}\n\nasync function loadMarkets() {\n  const body = document.getElementById('marketsBody');\n  const msg = document.getElementById('marketsMsg');\n  try {\n    const res = await fetch('/api/markets');\n    const data = await res.json();\n    if (!res.ok) throw new Error('markets failed');\n    allMarkets = data.markets;\n    msg.textContent = 'Live prices from Hyperliquid — updated ' + new Date(data.at).toLocaleTimeString() + '. Click a coin to chart it; tick the coins you want your strategy to trade.';\n    renderMarkets();\n    updateChartHead();\n    renderPickedCards();\n  } catch {\n    msg.textContent = 'Live prices are unavailable right now — the list retries automatically.';\n    if (!allMarkets.length && !body.children.length) {\n      body.innerHTML = '<tr><td colspan=\"4\" class=\"muted\">No prices loaded yet.</td></tr>';\n    }\n  }\n}\n\ndocument.getElementById('marketSearch').addEventListener('input', renderMarkets);\ndocument.getElementById('showAllMarkets').addEventListener('change', renderMarkets);\n\ndocument.getElementById('marketsBody').addEventListener('change', (e) => {\n  if (!e.target.classList.contains('coinPick')) return;\n  const sym = e.target.getAttribute('data-symbol');\n  if (e.target.checked) {\n    selectedCoins.add(sym);\n    if (!coinSettings.has(sym)) coinSettings.set(sym, { amountUsd: COIN_DEFAULTS.amountUsd, entryTriggerPct: COIN_DEFAULTS.entryTriggerPct, takeProfitPct: COIN_DEFAULTS.takeProfitPct, stopLossPct: COIN_DEFAULTS.stopLossPct, direction: COIN_DEFAULTS.direction });\n  } else {\n    selectedCoins.delete(sym);\n    coinSettings.delete(sym);\n  }\n  renderCoinCards();\n});\n\ndocument.getElementById('marketsBody').addEventListener('click', (e) => {\n  if (e.target.classList.contains('coinPick')) return;\n  const row = e.target.closest ? e.target.closest('tr') : null;\n  if (!row) return;\n  const sym = row.getAttribute('data-symbol');\n  if (sym) setActiveCoin(sym);\n});\n\n/* Picked-coin cards (top) — one card per coin in the user's settings,\n   with a live price, the day's move, and a tiny sparkline of recent\n   15m closes. Clicking a card charts that coin. */\nfunction pickCard(sym) {\n  const m = allMarkets.find(x => x.symbol === sym);\n  const price = m ? '$' + fmtPrice(m.price) : '—';\n  let chg = '—';\n  let cls = '';\n  if (m && m.change24hPct != null) {\n    chg = (m.change24hPct >= 0 ? '+' : '') + m.change24hPct.toFixed(2) + '%';\n    cls = m.change24hPct >= 0 ? ' up' : ' down';\n  }\n  const active = sym === activeCoin ? ' active' : '';\n  return '<div class=\"pick-card' + active + '\" data-symbol=\"' + sym + '\">' +\n    '<div class=\"pick-sym\">' + sym + '</div>' +\n    '<div class=\"pick-price\">' + price + '</div>' +\n    '<div class=\"pick-chg' + cls + '\">' + chg + '</div>' +\n    '<canvas class=\"spark\" data-symbol=\"' + sym + '\"></canvas></div>';\n}\n\nfunction renderPickedCards() {\n  const box = document.getElementById('pickedCards');\n  if (!box) return;\n  const syms = [...coinSettings.keys()];\n  if (!syms.length) {\n    box.className = '';\n    box.innerHTML = '<p class=\"muted picked-empty\">Your picked coins appear here as cards — tick coins in the Markets list below to add them.</p>';\n    return;\n  }\n  box.className = 'picked-grid';\n  box.innerHTML = syms.map(pickCard).join('');\n  syms.forEach(sym => { drawSpark(sym); ensureSpark(sym); });\n}\n\ndocument.getElementById('pickedCards').addEventListener('click', (e) => {\n  const card = e.target.closest ? e.target.closest('.pick-card') : null;\n  if (!card) return;\n  const sym = card.getAttribute('data-symbol');\n  if (sym) setActiveCoin(sym);\n});\n\nasync function ensureSpark(sym) {\n  const last = sparkFetchedAt.get(sym) || 0;\n  if (Date.now() - last < 15000 && sparkCache.has(sym)) return;\n  sparkFetchedAt.set(sym, Date.now());\n  try {\n    const res = await fetch('/api/candles?coin=' + encodeURIComponent(sym) + '&interval=15m');\n    const data = await res.json();\n    if (!res.ok) return;\n    sparkCache.set(sym, (data.candles || []).map(c => c.c));\n    drawSpark(sym);\n  } catch { /* sparkline retries on the next refresh */ }\n}\n\nfunction drawSpark(sym) {\n  const canvas = document.querySelector('canvas.spark[data-symbol=\"' + sym + '\"]');\n  if (!canvas) return;\n  const closes = sparkCache.get(sym);\n  if (!closes || closes.length < 2) return;\n  const m = allMarkets.find(x => x.symbol === sym);\n  const up = !m || m.change24hPct == null ? closes[closes.length - 1] >= closes[0] : m.change24hPct >= 0;\n  const dpr = window.devicePixelRatio || 1;\n  const w = canvas.clientWidth || 140;\n  const h = 36;\n  canvas.width = w * dpr;\n  canvas.height = h * dpr;\n  const ctx = canvas.getContext('2d');\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n  ctx.clearRect(0, 0, w, h);\n  let lo = Infinity, hi = -Infinity;\n  closes.forEach(v => { lo = Math.min(lo, v); hi = Math.max(hi, v); });\n  const pad = (hi - lo) * 0.1 || 1;\n  hi += pad; lo -= pad;\n  const stepX = w / (closes.length - 1);\n  const y = (v) => h - ((v - lo) / (hi - lo)) * h;\n  ctx.strokeStyle = up ? '#2ebd85' : '#f6465d';\n  ctx.lineWidth = 1.5;\n  ctx.beginPath();\n  closes.forEach((v, i) => {\n    const x = i * stepX;\n    if (i === 0) ctx.moveTo(x, y(v)); else ctx.lineTo(x, y(v));\n  });\n  ctx.stroke();\n}\n\nfunction updateChartHead() {\n  document.getElementById('chartSymbol').textContent = activeCoin;\n  const m = allMarkets.find(x => x.symbol === activeCoin);\n  const priceEl = document.getElementById('chartPrice');\n  const chgEl = document.getElementById('chartChange');\n  if (!m) { priceEl.textContent = ''; chgEl.textContent = ''; return; }\n  priceEl.textContent = '$' + fmtPrice(m.price);\n  if (m.change24hPct == null) { chgEl.textContent = ''; chgEl.className = ''; }\n  else {\n    chgEl.textContent = (m.change24hPct >= 0 ? '+' : '') + m.change24hPct.toFixed(2) + '% today';\n    chgEl.className = m.change24hPct >= 0 ? 'ok' : 'err';\n  }\n}\n\nfunction setActiveCoin(sym) {\n  if (!sym || sym === activeCoin) return;\n  activeCoin = sym;\n  inspectIdx = null;\n  renderMarkets();\n  renderPickedCards();\n  updateChartHead();\n  updateManualPanel();\n  loadCandles();\n  loadTrades();\n}\n\nasync function loadCandles() {\n  const msg = document.getElementById('chartMsg');\n  try {\n    const res = await fetch('/api/candles?coin=' + encodeURIComponent(activeCoin) + '&interval=' + chartInterval);\n    const data = await res.json();\n    if (!res.ok) throw new Error('candles failed');\n    lastCandles = data.candles || [];\n    drawChart();\n  } catch {\n    msg.textContent = 'Chart data is unavailable right now — it retries automatically.';\n  }\n}\n\nfunction drawChart() {\n  const canvas = document.getElementById('priceChart');\n  const msg = document.getElementById('chartMsg');\n  const dpr = window.devicePixelRatio || 1;\n  const w = canvas.clientWidth || 600;\n  const h = canvas.clientHeight || 220;\n  canvas.width = w * dpr;\n  canvas.height = h * dpr;\n  const ctx = canvas.getContext('2d');\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n  ctx.clearRect(0, 0, w, h);\n  if (!lastCandles.length) {\n    msg.textContent = 'No chart data for ' + activeCoin + ' right now.';\n    document.getElementById('candleInfo').textContent = 'No candle details right now.';\n    return;\n  }\n  msg.textContent = activeCoin + ' · ' + chartInterval + ' candles · live from Hyperliquid';\n  let lo = Infinity, hi = -Infinity;\n  lastCandles.forEach(c => { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });\n  const pad = (hi - lo) * 0.08 || 1;\n  hi += pad; lo -= pad;\n  const y = (v) => h - ((v - lo) / (hi - lo)) * h;\n  const step = w / lastCandles.length;\n  const bw = Math.max(1, Math.floor(step * 0.6));\n  lastCandles.forEach((c, i) => {\n    const x = i * step + step / 2;\n    const up = c.c >= c.o;\n    ctx.strokeStyle = up ? '#2ebd85' : '#f6465d';\n    ctx.fillStyle = ctx.strokeStyle;\n    ctx.beginPath();\n    ctx.moveTo(x, y(c.h));\n    ctx.lineTo(x, y(c.l));\n    ctx.stroke();\n    const top = y(Math.max(c.o, c.c));\n    const btm = y(Math.min(c.o, c.c));\n    ctx.fillRect(x - bw / 2, top, bw, Math.max(1, btm - top));\n  });\n  drawMarkers(ctx, y, step);\n  drawCrosshair(ctx, y, step, h);\n  renderCandleInfo();\n}\n\n/* Candle inspect — tap, press-and-hold or drag across the chart (touch\n   or mouse) to select the nearest candle. A dashed crosshair line marks\n   it on the chart, and the fixed #candleInfo line above the chart shows\n   its full details the way an exchange does: date + time, open / high /\n   low / close, the change inside the candle, its volume, and its\n   approximate turnover (volume x close). Defaults to the latest candle\n   until the user picks one. */\nfunction inspectIndex() {\n  if (!lastCandles.length) return -1;\n  if (inspectIdx == null || inspectIdx < 0 || inspectIdx >= lastCandles.length) return lastCandles.length - 1;\n  return inspectIdx;\n}\n\nfunction renderCandleInfo() {\n  const el = document.getElementById('candleInfo');\n  if (!el) return;\n  const idx = inspectIndex();\n  if (idx < 0) { el.textContent = 'No candle details right now.'; return; }\n  const c = lastCandles[idx];\n  const d = new Date(c.t);\n  const when = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ' ' +\n    d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });\n  const chg = c.o > 0 ? ((c.c - c.o) / c.o) * 100 : 0;\n  const cls = chg >= 0 ? 'ci-up' : 'ci-down';\n  const vol = typeof c.v === 'number' && Number.isFinite(c.v) ? c.v : 0;\n  el.innerHTML =\n    '<span class=\"ci-time\">' + when + '</span>' +\n    '<span><span class=\"ci-lab\">Open</span> $' + fmtPrice(c.o) + '</span>' +\n    '<span><span class=\"ci-lab\">High</span> $' + fmtPrice(c.h) + '</span>' +\n    '<span><span class=\"ci-lab\">Low</span> $' + fmtPrice(c.l) + '</span>' +\n    '<span><span class=\"ci-lab\">Close</span> $' + fmtPrice(c.c) + '</span>' +\n    '<span class=\"' + cls + '\">' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</span>' +\n    '<span><span class=\"ci-lab\">Volume</span> ' + fmtVol(vol) + '</span>' +\n    '<span><span class=\"ci-lab\">Turnover \\u2248</span> $' + fmtPrice(vol * c.c) + '</span>';\n}\n\nfunction drawCrosshair(ctx, y, step, h) {\n  if (inspectIdx == null || !lastCandles.length) return;\n  const idx = inspectIndex();\n  const c = lastCandles[idx];\n  if (!c) return;\n  const x = idx * step + step / 2;\n  ctx.save();\n  ctx.strokeStyle = 'rgba(234, 236, 239, 0.55)';\n  ctx.lineWidth = 1;\n  ctx.setLineDash([4, 4]);\n  ctx.beginPath();\n  ctx.moveTo(x, 0);\n  ctx.lineTo(x, h);\n  ctx.stroke();\n  ctx.setLineDash([]);\n  ctx.fillStyle = '#eaecef';\n  ctx.beginPath();\n  ctx.arc(x, y(c.c), 3, 0, Math.PI * 2);\n  ctx.fill();\n  ctx.restore();\n}\n\n/* Trade markers — the user's own buys and sells for the charted coin,\n   drawn like a real exchange: a green up-triangle under the candle for\n   a buy, a red down-triangle above it for a sell, plus a thin line at\n   the trade price. A marker counts as a buy when it opens a long or\n   closes a short, and as a sell when it opens a short or closes a long. */\nconst INTERVAL_MS = { '1m': 60000, '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };\n\nfunction drawMarkers(ctx, y, step) {\n  if (!lastMarkers.length || !lastCandles.length) return;\n  const intervalMs = INTERVAL_MS[chartInterval] || 900000;\n  const firstT = lastCandles[0].t;\n  const endT = lastCandles[lastCandles.length - 1].t + intervalMs;\n  lastMarkers.forEach((mk) => {\n    if (mk.t < firstT || mk.t >= endT) return;\n    const idx = Math.floor((mk.t - firstT) / intervalMs);\n    if (idx < 0 || idx >= lastCandles.length) return;\n    const candle = lastCandles[idx];\n    const x = idx * step + step / 2;\n    const entryType = mk.kind === 'entry' || mk.kind === 'manual-entry';\n    const isBuy = entryType ? mk.side === 'long' : mk.side === 'short';\n    const color = isBuy ? '#2ebd85' : '#f6465d';\n    ctx.strokeStyle = color;\n    ctx.fillStyle = color;\n    ctx.globalAlpha = 0.55;\n    ctx.beginPath();\n    ctx.moveTo(x - step / 2, y(mk.px));\n    ctx.lineTo(x + step / 2, y(mk.px));\n    ctx.stroke();\n    ctx.globalAlpha = 1;\n    ctx.beginPath();\n    if (isBuy) {\n      const ly = y(candle.l);\n      ctx.moveTo(x, ly + 5);\n      ctx.lineTo(x - 6, ly + 15);\n      ctx.lineTo(x + 6, ly + 15);\n    } else {\n      const hy = y(candle.h);\n      ctx.moveTo(x, hy - 5);\n      ctx.lineTo(x - 6, hy - 15);\n      ctx.lineTo(x + 6, hy - 15);\n    }\n    ctx.closePath();\n    ctx.fill();\n  });\n}\n\nasync function loadTrades() {\n  try {\n    const res = await fetch('/api/trades?coin=' + encodeURIComponent(activeCoin));\n    if (!res.ok) return;\n    const data = await res.json();\n    lastMarkers = data.markers || [];\n    drawChart();\n  } catch { /* markers retry on the next refresh */ }\n}\n\nArray.prototype.forEach.call(document.querySelectorAll('.intbtn'), (btn) => {\n  btn.addEventListener('click', () => {\n    Array.prototype.forEach.call(document.querySelectorAll('.intbtn'), (b) => b.classList.remove('active'));\n    btn.classList.add('active');\n    chartInterval = btn.getAttribute('data-interval');\n    inspectIdx = null;\n    loadCandles();\n  });\n});\n\n/* Chart inspect gestures: pointerdown starts the selection and\n   pointermove drags it, for touch and mouse alike. The canvas uses\n   touch-action: pan-y, so vertical page scrolling still works while a\n   horizontal drag inspects candles. */\n(function () {\n  const cv = document.getElementById('priceChart');\n  if (!cv) return;\n  let inspecting = false;\n  function pick(e) {\n    if (!lastCandles.length) return;\n    const rect = cv.getBoundingClientRect();\n    if (!rect.width) return;\n    const step = rect.width / lastCandles.length;\n    let idx = Math.floor((e.clientX - rect.left) / step);\n    idx = Math.max(0, Math.min(lastCandles.length - 1, idx));\n    if (idx !== inspectIdx) {\n      inspectIdx = idx;\n      drawChart();\n    }\n  }\n  cv.addEventListener('pointerdown', (e) => {\n    inspecting = true;\n    try { cv.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }\n    pick(e);\n  });\n  cv.addEventListener('pointermove', (e) => {\n    if (inspecting || e.pointerType === 'mouse') pick(e);\n  });\n  ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) =>\n    cv.addEventListener(t, () => { inspecting = false; }));\n})();\n\nfunction coinCard(sym) {\n  const s = coinSettings.get(sym);\n  return '<div class=\"coin-card\"><h3>' + sym + '</h3><div class=\"grid\">' +\n    '<div><label>Amount USD ($10–$10,000)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"amountUsd\" min=\"10\" max=\"10000\" step=\"1\" value=\"' + s.amountUsd + '\"></div>' +\n    '<div><label>Entry trigger % (0.3–10)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"entryTriggerPct\" min=\"0.3\" max=\"10\" step=\"0.1\" value=\"' + s.entryTriggerPct + '\"></div>' +\n    '<div><label>Take profit % (0.5–20)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"takeProfitPct\" min=\"0.5\" max=\"20\" step=\"0.1\" value=\"' + s.takeProfitPct + '\"></div>' +\n    '<div><label>Stop loss % (0.5–10)</label><input type=\"number\" class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"stopLossPct\" min=\"0.5\" max=\"10\" step=\"0.1\" value=\"' + s.stopLossPct + '\"></div>' +\n    '<div><label>Direction</label><select class=\"cc-field\" data-symbol=\"' + sym + '\" data-field=\"direction\">' +\n      '<option value=\"long\"' + (s.direction === 'long' ? ' selected' : '') + '>Long only</option>' +\n      '<option value=\"short\"' + (s.direction === 'short' ? ' selected' : '') + '>Short only</option>' +\n      '<option value=\"both\"' + (s.direction === 'both' ? ' selected' : '') + '>Long + Short (both)</option>' +\n    '</select></div>' +\n    '</div></div>';\n}\n\nfunction renderCoinCards() {\n  const box = document.getElementById('coinCards');\n  if (!coinSettings.size) {\n    box.innerHTML = '<p class=\"muted\">No coins picked yet — tick coins in the Markets list above and each one gets its own settings card here.</p>';\n    renderPickedCards();\n    return;\n  }\n  box.innerHTML = [...coinSettings.keys()].map(coinCard).join('');\n  renderPickedCards();\n}\n\nfunction coinFieldChanged(e) {\n  if (!e.target.classList.contains('cc-field')) return;\n  const sym = e.target.getAttribute('data-symbol');\n  const field = e.target.getAttribute('data-field');\n  const entry = coinSettings.get(sym);\n  if (!entry) return;\n  entry[field] = field === 'direction' ? e.target.value : Number(e.target.value);\n}\ndocument.getElementById('coinCards').addEventListener('input', coinFieldChanged);\ndocument.getElementById('coinCards').addEventListener('change', coinFieldChanged);\n\nasync function loadSettings() {\n  const res = await fetch('/api/settings');\n  if (!res.ok) return;\n  const data = await res.json();\n  const s = data.settings;\n  if (!s) return;\n  document.getElementById('fMaxPos').value = s.maxPositions;\n  document.getElementById('fDailyCap').value = s.dailyLossCapUsd;\n  selectedCoins.clear();\n  coinSettings.clear();\n  (s.coins || []).forEach(c => {\n    selectedCoins.add(c.symbol);\n    coinSettings.set(c.symbol, { amountUsd: c.amountUsd, entryTriggerPct: c.entryTriggerPct, takeProfitPct: c.takeProfitPct, stopLossPct: c.stopLossPct, direction: c.direction });\n  });\n  renderCoinCards();\n}\n\nfunction renderProfile() {\n  if (!me) return;\n  document.getElementById('profileEmail').textContent = me.email;\n  let planText;\n  if (me.isOwner) planText = 'Pro — owner (free)';\n  else if (me.subscriptionActive && me.subscriptionStatus === 'cancelling' && me.subscriptionCancelAt) planText = 'Pro — set to cancel on ' + new Date(me.subscriptionCancelAt).toLocaleDateString();\n  else if (me.subscriptionActive) planText = 'Pro';\n  else if (me.trialActive) {\n    const days = Math.max(0, Math.ceil((new Date(me.trialEndsAt).getTime() - Date.now()) / 86400000));\n    planText = 'Paper trial — ' + days + ' day' + (days === 1 ? '' : 's') + ' left';\n  } else planText = 'Free — paper trial ended';\n  document.getElementById('profilePlan').textContent = planText;\n  document.getElementById('profileWallet').textContent = me.walletConnected ? me.walletAddress : 'Not connected';\n}\n\nlet portfolio = null;\n\nfunction fmtUsd(n) {\n  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });\n}\n\nfunction shortAddress(a) {\n  return a ? a.slice(0, 6) + '…' + a.slice(-4) : '';\n}\n\nasync function loadPortfolio() {\n  try {\n    const res = await fetch('/api/portfolio');\n    if (!res.ok) return;\n    portfolio = await res.json();\n    renderPortfolio();\n  } catch { /* portfolio retries on the next refresh */ }\n}\n\nfunction renderPortfolio() {\n  const paperEl = document.getElementById('paperBalance');\n  const paperPosEl = document.getElementById('paperPositions');\n  const liveEl = document.getElementById('livePortfolio');\n  const list = document.getElementById('positionsList');\n  if (!paperEl || !list) return;\n  const paperBal = portfolio && portfolio.paper ? portfolio.paper.balanceUsd : null;\n  paperEl.textContent = paperBal != null\n    ? 'Paper balance: ' + fmtUsd(paperBal) + ' (practice money — not real money)'\n    : 'Paper balance: loading…';\n  const paperPositions = portfolio && portfolio.paper && Array.isArray(portfolio.paper.positions) ? portfolio.paper.positions : (me && Array.isArray(me.positions) ? me.positions : []);\n  if (paperPosEl) {\n    if (!paperPositions.length) {\n      paperPosEl.innerHTML = '<p class=\"muted\">Paper positions: none.</p>';\n    } else {\n      paperPosEl.innerHTML = '<table>' + paperPositions.map(p => {\n        const sym = p.symbol || p.coin || '—';\n        const side = p.side || p.direction || '';\n        const size = p.size != null ? String(p.size) : (p.amountUsd != null ? '$' + p.amountUsd : '');\n        const entryPxVal = p.entryPx != null ? p.entryPx : p.entryPrice;\n        const entry = entryPxVal != null ? '@ $' + fmtPrice(Number(entryPxVal)) : '';\n        return '<tr><td>' + sym + '</td><td>' + side + '</td><td>' + size + '</td><td>' + entry + '</td></tr>';\n      }).join('') + '</table>';\n    }\n  }\n  const live = portfolio ? portfolio.live : null;\n  if (liveEl) {\n    if (live && live.error) {\n      liveEl.innerHTML = '<p class=\"err\">Live balance unavailable right now — it retries automatically.</p>';\n    } else if (live) {\n      liveEl.innerHTML = '<h3>Live wallet</h3><table>' +\n        '<tr><td>Wallet</td><td>' + shortAddress(live.address) + '</td></tr>' +\n        '<tr><td>Account value</td><td>' + fmtUsd(live.perpAccountValueUsd) + '</td></tr>' +\n        '<tr><td>Withdrawable</td><td>' + fmtUsd(live.withdrawableUsd) + '</td></tr>' +\n        '<tr><td>Spot USDC</td><td>' + fmtUsd(live.spotUsdc) + '</td></tr>' +\n        '</table>';\n    } else {\n      liveEl.innerHTML = '';\n    }\n  }\n  const livePositions = live && Array.isArray(live.positions) ? live.positions : null;\n  if (livePositions) {\n    if (!livePositions.length) {\n      list.innerHTML = '<p class=\"muted\">No open positions yet — your positions will appear here.</p>';\n      return;\n    }\n    list.innerHTML = '<table>' + livePositions.map(p => {\n      const side = p.size >= 0 ? 'Long' : 'Short';\n      const pnlCls = p.unrealizedPnl >= 0 ? 'ok' : 'err';\n      const pnl = (p.unrealizedPnl >= 0 ? '+$' : '-$') + fmtPrice(Math.abs(p.unrealizedPnl));\n      const bare = String(p.coin).split(':').pop().toUpperCase();\n      return '<tr><td>' + p.coin + '</td><td>' + side + '</td><td>' + p.size + '</td><td>@ $' + fmtPrice(p.entryPx) + '</td><td class=\"' + pnlCls + '\">' + pnl + '</td><td><button type=\"button\" class=\"btn secondary closePosBtn\" data-symbol=\"' + bare + '\">Close</button></td></tr>';\n    }).join('') + '</table>';\n    return;\n  }\n  list.innerHTML = paperPositions.length\n    ? ''\n    : '<p class=\"muted\">No open positions yet — your positions will appear here.</p>';\n  renderPaperPanel();\n}\n\nasync function load() {\n  const res = await fetch('/api/me');\n  if (!res.ok) { window.location.href = '/signin.html'; return; }\n  const data = await res.json();\n  me = data.user;\n  document.getElementById('hello').textContent = 'Hello, ' + me.name;\n  const badge = document.getElementById('planBadge');\n  badge.textContent = me.isOwner ? 'Owner — Pro free' : (me.proAccess ? 'Pro' : 'Free / trial');\n  document.getElementById('trialInfo').textContent = me.trialActive\n    ? 'Paper trial active until ' + new Date(me.trialEndsAt).toLocaleString()\n    : (me.trialEndsAt ? 'Paper trial ended ' + new Date(me.trialEndsAt).toLocaleDateString() : '');\n  renderEngineStatus();\n  renderWalletGuide();\n  const block = document.getElementById('liveBlock');\n  block.textContent = data.liveBlockReason ? 'Live trading is locked: ' + data.liveBlockReason : '';\n  document.getElementById('proInfo').textContent = me.isOwner\n    ? 'Owner account — you never pay.'\n    : (me.subscriptionActive ? 'Your Pro subscription is active.' : 'Live mode needs Pro plus a connected wallet.');\n  renderSubscription();\n  loadOwnerStats();\n  if (me.walletConnected) {\n    document.getElementById('walletAddress').value = me.walletAddress;\n    document.getElementById('walletOk').textContent = 'Wallet saved: ' + me.walletAddress;\n  }\n  if (me.agentKeySet) {\n    document.getElementById('agentOk').textContent = 'Agent key saved (stored encrypted) — agent wallet ' + (me.agentAddress || '') + '.';\n  }\n  renderProfile();\n  renderPortfolio();\n  loadPortfolio();\n  await loadSettings();\n  loadMarkets();\n  loadCandles();\n  loadTrades();\n  updateManualPanel();\n  if (!marketsTimer) marketsTimer = setInterval(() => { loadMarkets(); loadCandles(); loadPortfolio(); loadTrades(); refreshMe(); }, 15000);\n}\n\ndocument.getElementById('settingsForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('settingsErr');\n  const ok = document.getElementById('settingsOk');\n  err.textContent = ''; ok.textContent = '';\n  if (!coinSettings.size) { err.textContent = 'Pick at least one coin in the Markets list.'; return; }\n  const coins = [...coinSettings.entries()].map(([symbol, v]) => ({\n    symbol,\n    amountUsd: v.amountUsd,\n    entryTriggerPct: v.entryTriggerPct,\n    takeProfitPct: v.takeProfitPct,\n    stopLossPct: v.stopLossPct,\n    direction: v.direction,\n  }));\n  const res = await fetch('/api/settings', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      maxPositions: Number(document.getElementById('fMaxPos').value),\n      dailyLossCapUsd: Number(document.getElementById('fDailyCap').value),\n      coins,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Could not save settings.'; return; }\n  ok.textContent = 'Settings saved.';\n});\n\nconst tabPaper = document.getElementById('tabPaper');\nconst tabLive = document.getElementById('tabLive');\ntabPaper.onclick = () => {\n  tabPaper.classList.add('active'); tabLive.classList.remove('active');\n  document.getElementById('panelPaper').hidden = false;\n  document.getElementById('panelLive').hidden = true;\n  document.getElementById('profileMode').textContent = 'Paper';\n};\ntabLive.onclick = () => {\n  tabLive.classList.add('active'); tabPaper.classList.remove('active');\n  document.getElementById('panelPaper').hidden = true;\n  document.getElementById('panelLive').hidden = false;\n  document.getElementById('profileMode').textContent = 'Live';\n};\n\ndocument.getElementById('connectBtn').onclick = async () => {\n  const err = document.getElementById('walletErr');\n  const ok = document.getElementById('walletOk');\n  err.textContent = ''; ok.textContent = '';\n  const res = await fetch('/api/wallet/connect', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ address: document.getElementById('walletAddress').value }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Could not connect.'; return; }\n  ok.textContent = data.note;\n  load();\n};\n\ndocument.getElementById('subscribeBtn').onclick = async () => {\n  const msg = document.getElementById('subMsg');\n  msg.textContent = '';\n  const res = await fetch('/api/subscribe', { method: 'POST' });\n  const data = await res.json();\n  msg.textContent = data.error || data.note || '';\n};\n\nfunction renderSubscription() {\n  const box = document.getElementById('subManage');\n  if (!box || !me) return;\n  const cancelBtn = document.getElementById('cancelSubBtn');\n  const resumeBtn = document.getElementById('resumeSubBtn');\n  const note = document.getElementById('subCancelNote');\n  const subBtn = document.getElementById('subscribeBtn');\n  const show = !me.isOwner && me.subscriptionActive;\n  box.hidden = !show;\n  if (subBtn) subBtn.hidden = !!show;\n  if (!show) return;\n  const cancelling = me.subscriptionStatus === 'cancelling' && me.subscriptionCancelAt;\n  const when = cancelling ? new Date(me.subscriptionCancelAt).toLocaleDateString() : '';\n  cancelBtn.hidden = !!cancelling;\n  resumeBtn.hidden = !cancelling;\n  note.textContent = cancelling\n    ? 'Your subscription is set to cancel on ' + when + '. Pro stays on until then, and no further charges happen after that date.'\n    : '';\n  const proInfo = document.getElementById('proInfo');\n  if (proInfo) proInfo.textContent = cancelling\n    ? 'Your Pro subscription is active until ' + when + '.'\n    : 'Your Pro subscription is active.';\n}\n\ndocument.getElementById('cancelSubBtn').onclick = async () => {\n  const msg = document.getElementById('subManageMsg');\n  msg.textContent = '';\n  msg.className = '';\n  if (!window.confirm('Cancel your Pro subscription?\\n\\nPro stays on until the end of your current paid period. After that date your account goes back to the free plan and no further charges happen.')) return;\n  const res = await fetch('/api/subscription/cancel', { method: 'POST' });\n  const data = await res.json();\n  if (!res.ok) { msg.className = 'err'; msg.textContent = data.error || 'Could not cancel right now. Please try again.'; return; }\n  me = data.user;\n  renderSubscription();\n  renderProfile();\n  msg.className = 'ok';\n  msg.textContent = data.note || 'Your subscription is set to cancel.';\n};\n\ndocument.getElementById('resumeSubBtn').onclick = async () => {\n  const msg = document.getElementById('subManageMsg');\n  msg.textContent = '';\n  msg.className = '';\n  const res = await fetch('/api/subscription/resume', { method: 'POST' });\n  const data = await res.json();\n  if (!res.ok) { msg.className = 'err'; msg.textContent = data.error || 'Could not undo the cancellation right now. Please try again.'; return; }\n  me = data.user;\n  renderSubscription();\n  renderProfile();\n  msg.className = 'ok';\n  msg.textContent = data.note || 'Your subscription will stay active.';\n};\n\ndocument.getElementById('signOut').onclick = async (e) => {\n  e.preventDefault();\n  await fetch('/api/signout', { method: 'POST' });\n  window.location.href = '/';\n};\n\nfunction engineStatusText(on, modeLabel) {\n  const parts = [modeLabel + ' strategy: ' + (on ? 'running' : 'stopped') + '.'];\n  if (me && me.lastEngineScanAt) parts.push('Last scan ' + new Date(me.lastEngineScanAt).toLocaleTimeString() + '.');\n  if (me && me.lastEngineNote) parts.push(me.lastEngineNote);\n  return parts.join(' ');\n}\n\nfunction renderEngineStatus() {\n  if (!me) return;\n  const paperEl = document.getElementById('paperStatus');\n  if (paperEl) paperEl.textContent = engineStatusText(me.enginePaperOn, 'Paper');\n  const liveEl = document.getElementById('liveStatus');\n  if (liveEl) liveEl.textContent = engineStatusText(me.engineLiveOn, 'Live');\n  const errText = me.lastEngineError || '';\n  const pe = document.getElementById('paperEngineErr');\n  if (pe) pe.textContent = me.enginePaperOn ? errText : '';\n  const le = document.getElementById('liveEngineErr');\n  if (le) le.textContent = me.engineLiveOn ? errText : '';\n}\n\nasync function refreshMe() {\n  try {\n    const res = await fetch('/api/me');\n    if (!res.ok) return;\n    const data = await res.json();\n    me = data.user;\n    renderProfile();\n    renderEngineStatus();\n    renderWalletGuide();\n    renderSubscription();\n  } catch { /* refresh retries on the next cycle */ }\n}\n\n/* Wallet guide — open and prominent until BOTH a wallet address and an\n   agent key are saved; after that it collapses to a small How it works\n   link that re-opens it on click. */\nlet guideExpanded = false;\nfunction renderWalletGuide() {\n  const guide = document.getElementById('walletGuide');\n  const link = document.getElementById('walletGuideLink');\n  if (!guide || !link) return;\n  const connected = !!(me && me.walletConnected && me.agentKeySet);\n  guide.hidden = connected && !guideExpanded;\n  link.hidden = !connected;\n}\ndocument.getElementById('walletGuideShow').addEventListener('click', (e) => {\n  e.preventDefault();\n  guideExpanded = !guideExpanded;\n  renderWalletGuide();\n});\n\nasync function engineAction(mode, action, errElId) {\n  const err = document.getElementById(errElId);\n  if (err) err.textContent = '';\n  const res = await fetch('/api/engine', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ mode, action }),\n  });\n  const data = await res.json();\n  if (!res.ok) { if (err) err.textContent = data.error || 'Could not change the strategy.'; return; }\n  await refreshMe();\n}\n\ndocument.getElementById('paperStartBtn').onclick = () => engineAction('paper', 'start', 'paperEngineErr');\ndocument.getElementById('paperStopBtn').onclick = () => engineAction('paper', 'stop', 'paperEngineErr');\ndocument.getElementById('liveStartBtn').onclick = () => engineAction('live', 'start', 'liveEngineErr');\ndocument.getElementById('liveStopBtn').onclick = () => engineAction('live', 'stop', 'liveEngineErr');\n\ndocument.getElementById('agentBtn').onclick = async () => {\n  const err = document.getElementById('agentErr');\n  const ok = document.getElementById('agentOk');\n  err.textContent = ''; ok.textContent = '';\n  const input = document.getElementById('agentKey');\n  const res = await fetch('/api/wallet/agentkey', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ agentPrivateKey: input.value }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Could not save the agent key.'; return; }\n  input.value = '';\n  ok.textContent = data.note || 'Agent key saved.';\n  await refreshMe();\n};\n\n/* Manual trading — the panel under the Live wallet block. The coin is\n   whichever coin is being charted; the amount starts from that coin's\n   saved per-coin amount. Every order asks first — real money moves. */\nfunction updateManualPanel() {\n  const coinEl = document.getElementById('manualCoin');\n  if (coinEl) coinEl.textContent = activeCoin;\n  const amt = document.getElementById('manualAmount');\n  if (amt) {\n    const s = coinSettings.get(activeCoin);\n    amt.value = s ? s.amountUsd : COIN_DEFAULTS.amountUsd;\n  }\n}\n\nasync function manualTrade(side) {\n  const err = document.getElementById('manualErr');\n  const ok = document.getElementById('manualOk');\n  err.textContent = ''; ok.textContent = '';\n  const amount = Number(document.getElementById('manualAmount').value);\n  const label = side === 'long' ? 'Buy / Long' : 'Sell / Short';\n  if (!window.confirm('Place a real-money market order?\\n\\n' + label + ' ' + activeCoin + ' — $' + amount + ' margin at 2x leverage, through your own wallet.')) return;\n  const res = await fetch('/api/trade/manual', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ symbol: activeCoin, side, amountUsd: amount }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'The order could not be placed.'; return; }\n  ok.textContent = data.note || 'Order placed.';\n  loadPortfolio();\n  loadTrades();\n}\n\ndocument.getElementById('manualBuyBtn').onclick = () => manualTrade('long');\ndocument.getElementById('manualSellBtn').onclick = () => manualTrade('short');\n\ndocument.getElementById('positionsList').addEventListener('click', async (e) => {\n  const btn = e.target.closest ? e.target.closest('.closePosBtn') : null;\n  if (!btn) return;\n  const sym = btn.getAttribute('data-symbol');\n  const err = document.getElementById('manualErr');\n  const ok = document.getElementById('manualOk');\n  err.textContent = ''; ok.textContent = '';\n  if (!window.confirm('Close your whole ' + sym + ' position at the market price?\\n\\nThis is a real-money order through your own wallet.')) return;\n  const res = await fetch('/api/trade/close', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ symbol: sym }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'The position could not be closed.'; return; }\n  ok.textContent = data.note || 'Position closed.';\n  loadPortfolio();\n  loadTrades();\n});\n\nfunction renderPaperPanel() {\n  const openEl = document.getElementById('paperOpenPositions');\n  const histEl = document.getElementById('paperTradeHistory');\n  if (!openEl || !histEl) return;\n  const paper = portfolio && portfolio.paper ? portfolio.paper : null;\n  const positions = paper && Array.isArray(paper.positions) ? paper.positions : [];\n  if (!positions.length) {\n    openEl.innerHTML = '<p class=\"muted\">None.</p>';\n  } else {\n    openEl.innerHTML = '<table>' + positions.map(p =>\n      '<tr><td>' + p.symbol + '</td><td>' + p.side + '</td><td>' + p.size + '</td><td>@ $' + fmtPrice(p.entryPx) + '</td><td>TP +' + p.takeProfitPct + '% · SL −' + p.stopLossPct + '%</td></tr>'\n    ).join('') + '</table>';\n  }\n  const history = paper && Array.isArray(paper.history) ? paper.history : [];\n  if (!history.length) {\n    histEl.innerHTML = '<p class=\"muted\">No closed paper trades yet.</p>';\n  } else {\n    histEl.innerHTML = '<table>' + history.slice(0, 10).map(h => {\n      const cls = h.pnlUsd >= 0 ? 'ok' : 'err';\n      const pnl = (h.pnlUsd >= 0 ? '+$' : '-$') + fmtPrice(Math.abs(h.pnlUsd));\n      const why = h.reason === 'tp' ? 'take profit' : 'stop loss';\n      return '<tr><td>' + h.symbol + '</td><td>' + h.side + '</td><td>$' + fmtPrice(h.entryPx) + ' → $' + fmtPrice(h.exitPx) + '</td><td class=\"' + cls + '\">' + pnl + '</td><td>' + why + '</td></tr>';\n    }).join('') + '</table>';\n  }\n}\n\nasync function loadOwnerStats() {\n  if (!me || !me.isOwner) return;\n  let stats;\n  try {\n    const res = await fetch('/api/owner/stats');\n    if (!res.ok) return;\n    stats = await res.json();\n  } catch { return; }\n  const picked = document.getElementById('pickedCards');\n  if (!picked || document.getElementById('ownerStatsCard')) return;\n  const card = document.createElement('div');\n  card.className = 'card';\n  card.id = 'ownerStatsCard';\n  const rows = [\n    ['Visits (total)', stats.visitsTotal],\n    ['Visits today', stats.visitsToday],\n    ['Free trial sign-ups (total accounts)', stats.totalAccounts],\n    ['On free trial now', stats.freeTrialActive],\n    ['Pro accounts', stats.proAccounts],\n  ];\n  let html = '<h2>Visitors & sign-ups</h2><table>';\n  for (const [label, value] of rows) {\n    html += '<tr><td>' + label + '</td><td>' + (typeof value === 'number' ? value : 0) + '</td></tr>';\n  }\n  html += '</table><p class=\"muted\">Only you can see this. Visit counts start from when this counter was added.</p>';\n  card.innerHTML = html;\n  picked.parentNode.insertBefore(card, picked);\n}\n\nload();\n</script>\n</body>\n</html>\n",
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

// ---------------------------------------------------------------------------
// PWA — installable web app (manifest + icons)
// ---------------------------------------------------------------------------

const PWA_MANIFEST = {
  name: 'Cryptoworld 11',
  short_name: 'CW11',
  description: 'Trading strategy platform — practice on paper, then trade with your own wallet.',
  start_url: '/dashboard.html',
  scope: '/',
  display: 'standalone',
  background_color: '#0b0e11',
  theme_color: '#0b0e11',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
};

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">' +
  '<rect width="512" height="512" rx="96" fill="#0b0e11"/>' +
  '<circle cx="256" cy="256" r="148" fill="none" stroke="#2ebd85" stroke-width="26"/>' +
  '<text x="256" y="288" font-family="Arial, Helvetica, sans-serif" font-size="104" font-weight="700" fill="#2ebd85" text-anchor="middle">CW11</text>' +
  '</svg>';

// PNG icons (dark square, green coin ring, "CW11" mark), generated at build
// time and embedded as base64 so the single-file deploy stays self-contained.
const ICON_192_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAADoklEQVR42u3cQW4USRBA0dxbsuSLcEuOxdnMigPgrurKyP8Wf4dGdES8Ksxgr4/Pr2+p2jIEASABIAEgASABIAEgASABIAEgASABIAEgASABIAEgASABIAGgf/368/tHmR0Axx85HAA4digAcPQwAODoYQDA0cMAgMMHAQBHDwMADh8EABw+CAA4fggAmHL4PgcAmcP3GQFIHb/PDUDuAMziTAjL8Z+/aLM5HIDlmlMSgIWaWxaABZphFoDDN88sAIdvtlkAjt+MswAcvnlnATh+c88CcPzmnwXg8O0iC8Dx20kWgOOHIAvA8UMAgOM/FgEAjh8CABw/BAA4fggA+OkAHd58BAA4fgjKABw/BE/vFAABYFCq7nYMAId1NoIUAMcPwS57Xl6PKu96eSqovO9lGCrvHQAB4PhV3T8AAmC3ATgYCI4C4OmvXe9gefqr/BZYnv4qvwWWp7/KbwEABIDjVxUBAAIAAAHg+BVEAIAAAEAAOH4FEQAgAAAQAAAIgPd+KAegp+9lefqr/BYAQAAAIAAAEADNL4Bf+f3+72e6+9ff/d857QthAAAAAAAAAIj9+f+qQ7zjoK+a2aSvvZ66HQAAAAAAAAAA4FFIvgYAAAAAAAAAAAAAAAAAAAAAAAAAAJgI4J1/bQoAAAAAAAAAAADw4P8JfuXXAAAAAADMBjDpn0MD4J9D+36ATb8f4Kr5TdoDAAAA4JviASgC8FMh5KdCACAAABAAswF8+OG4GnQvfjy6sk9/AAQAAAIAAAEAgVrHD4AAAEAAQKDg8QMgAAAQABAoePwACICdPiwEjv84AN4C2vkWVlG9PP3fCsBbQLvewCrrV/vpD4AAMASV9w6AADAMVfe9PQAIOsefAOAtAMBOe16Go/J+l9ejyrtdBqXyTgEQAAam6i6Xwam8w7EAIJh9/ABA4PgBgMDxAwCB4wfg1cFCYEdHAIDA8ecBQGAneQAQ2EUewKuDB8H8xwOAwNzzACAw7zyAK5YCghmPBgCB2eYBXLUoEMxzLIArl1aGYIaDAVy9wBIEczsEgIWaEwA3LfckCGYTAHDXoqcu3CyCAN6x/J0PoPq5AXjgGHY4jMJnBGDQkdx5MKd8DgBiEKZWuYsMAAgcfx4ACA4fABAcPgAw2DkASQh2DEAOg10CkMNgZwDkMNgNABkUZg7A8TjMDgAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQDp8+v7L3w/ANSl8yvVAAAAAElFTkSuQmCC';
const ICON_512_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAAPg0lEQVR42u3cwU0kUdpt0ZynhIQj6SVmYRsYgYKMe/YarOl7RfHdE7vrb/Xj+fH5AwC0PPwlAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAQMPr++sS/m5BAAADH/Sr+d2BAAAGP/ACAQQA4EMvDEAAAD7kogAEAPjgIwhAAIAPPoIABAD44CMIQACADz6CAAQA+OgjBkAAgI8+YgAEAPjoIwZAAICPPmIABAA++j5kiAEQAPjwgxAAAYCPPogBBAD48IMQQACADz8IAQQA+OiDGEAAgA8/CAEEAPjwgxBAAIAPPwgBBAD48IMQQACADz8IAQQAPvwgBGwBAgAffhACIADw8QcRAAIAH34QAiAA8OHn2o+JvzshgAAAHw8fBL93v3cEAPgIGHt34S4QAGDgDbq7cTcIAIw4Rts9uScEAIbaQOPO3BkCAKNsiHF7bg8BgPE1urhJN4kAwNAaWNyoG0UAYFQNKu7W3SIAMKLGE3fsjhEAGExjidt22wgADKRxxJ27cwQARtEY4u7dPQIAA2gA8Q68AwQAmdHzu8W78C4QAIRGzu8Vb8QbQQAQGja/U7wX7wUBgCED78f7QQCwOF5+n3hL3hICgNBg+V3iXXlXCABCI+X3iDfmjSEACA2T3yHem/eGAMB/IgFvz9tDAOA/hYB36B0iADh+dPz+8Ca9SQQAhga8TW8TAcDqwPjd4Z16pwgAQqPi94Y3680iADAk4O16uwgAVgfE7wy8YwQARgPwnhEArI6F3xd42wgADATgjSMAMAyAt44AYGIQ/K7Au0cAYAQA7x8BgMcP2AEEABOP3u8JbIJNEAB46IBt8HsSAHjggI1AAOBhA7YCAcB5j9rvB2yGzRAAeMiA7bAdAgAPGLAhNkQA4OECtsSWCAA8WMCm+P0IADxUwLYgADxSDxSwLwgAj9PjBOwMAsCj9CgBe4MA8Bg9RsDuIAA8Qo8QsD8IAA/Q4wNsEALAw/PwAFuEAPDgPDjAJgkAfwkeGmCbbJMAIPLI/E4A+yQA/EV4XICdslMCAI8KsFf2SgAw86D8PgCbhQDwkABslwDAAwKwYQIAjwewYTZMAODhALbMlgkAPBjAptk0AcAdH4vfBWDXEAAeCYB9QwD4ZzIAGycA/CWoYwA7JwDwKADsnQDAYwCwewIADwGwe3ZPAHgEHgFg/+yfAPAAHD9gA22gAHD4Dh+whbZQADh6Rw/YQlsoABy8gwdsok0UAA7doQO20TYKAEfuyAHbaBsFgAN34ICNtJECIHrcfgeAnbSTAkDZAthKWykAVC2AvbSXAkDRAthMBICaBbCbCABHDGA/BYC/BAcMYD8FAI4XwI4KAIfrcAHsqABwtI4WwJ4KAAfrWAFsqgBwqI4VwK4KAIfqSAFsqwBwpI4UsK22VQA4UAcK2FgbKwAcp79/wMbaWAHgMAFsra0VAI4SwNbaWgHgIAFsrs0VAI4RwObaXAFw0jH6uwfsrt0VAEoUwPbaXgGgQgHsr/0VAAoUwAbbYAGgPgHssB0WAA4PwA7bYQHgn54AbLEtFgCqE8Ae22MB4OAA7LEAcGyODcAuCwCH5tAA7LIAcGgODcAuCwBH5sgA7LMAcGAODMA+CwAH5rgAbLQAcFgCAMBOCwCHBYCdFgD+aQkAWy0AVCUA9loAOCgAAWCvBYB/UgIQATZbADgmAJttswWAf04CsNt2WwAoSQDbbbsFgCMCsN22WwA4IgDbLQAckAMCsOG9DRcAjgfAhgsAx+N4AGy4AHA8jgfAhgsAh+NwAGy5AHA0AgDAlgsARyMAAGy5AHA0ANhyAeBgALDpAsCxAGDTBYBjAcCmCwDHAoBNFwCnHIsHCmDXBYBSBMC2CwBHAoBtFwCOxEM95vdw99+/P9+Zd28jbLsAcCQeqgDw5xMA2HYB4L8o4ncgAPz5BAD2XQA4EL8DAeDPJwCw7wLAPxH5PQgAfz4BYFtsvABwHH4PAsCfTwDYFhsvAByH34MA8OcTALbFxgsAxyEAfGD9+fy8tsXGCwCHIQB8YP35/Lz2xc4LAIchAHxg/fn8vPZFADgMh+GD4+d97zur7YqPuJ0XAA5DAAgAASAAsPMCwH85RAAIAAEgALD1AsBRCAABIAAEALZeADgKASAABIAAwNYLAP93IQEgAASAABAB9l4AOAgBIAAEgACwRfZeADgIASAABICf1xb5nQkAByEABIAPop/X3vudCQAHIQD8vD6Ifl57LwAchIPwP3UqANyLn9feCwAH4REbOB9Y9+LntfcCwEF4xAbdB9a9+HntvQBwEALAoPvAuhc/r70XAP6XoTw6g+4D614EgM0XAI7BozPo/nzuxXbYfAHgGASAn9efz73YDpsvAByDgfPz+vO5FwFg8wWA/0KIgfPz+vO5F+y+AHAIBs7P68/nXrD7AsAhGDg/rz+fe8HuCwCHYOD8vP587gW7LwAcgoHz8/rzuRcBYPcFgEMwcD6w/nzuxR7ZfQHgEAycD6w/n5/XHtl9AeAQDJwPrD+fn1cA2H0B4BAMnA+sP5+f1+4LAIfgEAycD6x78fPafQHgEDxgA+cD6178vHZfADgED9ig+8C6Fz+v3RcADsEDNuh/+3nv/v+ee/Hz2n0B4BA8YAMnANyLn9fuCwCH4BEbdAHgXvy8Nl8AOAYBYNAFgHsRADZfADgGj86gCwD3IgBsvgBwDB6dn1cAuBfbYfMFgP9CiADw8woA9yIA7L0AcBAGTgAIAPeCvRcADsLACQAB4F6w9wLAQRg4ASAA3Av2XgA4CAN3xgd75f9fH0Q/r70XAA7CIxYAAsAH0c9r7wWAg/CIBYAA8EH089p7AeAgBIAAEAA+iALA3gsAB+HRCQAB4IMoAOy9APC/DOXRCQABIADshq0XAI5CAAgAASAABICtFwCOwsAJAAEgALD1AsD/XcjACQAB4H1g5wWAwzBwAkAAeB/YeQHgMPwe3vv78IHd/v36ee2LAHAYDsNgCgAfRD+vfREADsNxGEwB4IMoAGyLAHAcHqkAEAACwLbYeAHgODxSASAABIBtsfECwHF4lAJAAAgA22LjBYD/gggCQAAIANti3wWAA/FIBYAAEAC2xb4LAP9E5JEKAAEgAOyKbRcAjsRDFQACQADYFdsuABwJALZdADgSAGy7APBfFAEQAHZdAChFAB9/my4AHAuATbfpAsCxANh0my4AHAuATbfpiQBwMAC23JYLAEcDYMttuQBwNAC2XAA4GkcDYMsFgMNxOAA2XAA4HscDYMMFgONxPAA2XAA4HgEAYMMFgAMSAQC2WwA4IgBstwBwRADYbgEwfUQiAMBuCwAlCYDNFgCOCQCbLQD8cxIA9loAOCgAAWCvBYB/UgKw1bZaAKhKADttpwWAwwKw03ZaAPinJQAbbaMFgLoEsM/2WQA4MAD7bJ+jAeDIAOxyfZcFgEMDsMsCwKE5NAC7LAAcm2MDsMcCwME5OAB7LAAcnKMDsMUCwOE5OgA7LAAcnsMDsMMCwOE5PgAbLAAcoOMDsL8CQIEC2F7bKwBUKIDdtbsCQIkC2FybKwAcI4DNtbkCwEEC2FpbKwAcJYCttbUCwGEC2FgbKwAcJ4CNRQA4UADbKgBwpAC2VQA4UocKYFcFgGN1qAA2VQA4VgcLYE8FgKN1tAB2VAA4XIcLYEcFgON1vID9tJ8CwAE7YMB+2k8B4IgdMWA37aYAcMiOGbCZNlMAOGjHDNhLeykAFC2ArbSVAkDVAthJOykAlC2AjUQAOHAA24gAcOQAthEB4NABbKIAwMED2EIBgKMHsIUCAIcPYAMFALc5fg8AsH8IAI8AwO4hADwEALuHAPAYAOwdAsCjALBzAoCRh+FxADYOAaCOAewbAsAjAbBrCAD/TAZg0wQAHgyALRMAeDiADbNhAgCPB7BhNkwA4AEBtst2CQA8JMBm2SwBwE0fkwcF2CsEgEcFYKcEAB4XYJ/skwBg/oF5ZIBtEgD+Ijw0wCbZJAGABwfYIlskAPDwABtkgwQAm4/PAwT7Y38EAB4hYHfsjgDAYwTsjb0RAHiUgJ2xMwIAjxOwL/ZFADD0QD1SsC22RQDgoQI2xaYIADxYwJbYEgGAhwvYEBsiAPCAAdthOwQAHjJgMxAAnP6YPWqwFbZCAOBhAzbCRggAPHDANtgGAYCHDtgEBADbD96jBztgBwQAHj/g/SMAMAKAd48AIDEGBgG8dQQAhgHwxhEAGAjA20YAkBgKYwHeMwIAowF4xwgAauNhQMDbRQBgSMCb9WYRANQGxajgnXqnCADC42Jg8Da9TQQAhga8SW8SAUBtcIwO3qF3iAAgPD4GCG/P20MA4D+FgPfmvSEA8J9IwBvzxhAAZAbKSOFdeVcIAMJjZbDwlrwlBADh4TJeeD/eDwIAQwbei/eCAKA4aoYNb8QbQQAQHjgjh3fhXSAACI+d0cM78A4QABhAv2PcPQgAqmNoFHHnCAB/CcTH0UC6bbeNAID4WBpMd+yOEQAQHk8j6m7dLQIADKpRdaNuFAEA5YE1tG7STSIAMLpG1/i6PbeHAMAQY5TdmTtDAGCgMdTuyT0hADDaGHF3424QABh0cgPvd+suEACIAEY/An5HPv4IAPBBOPzj4e/Ohx8BAEIAfPgRACAEwIcfAQAiAHz8EQAgBMCHHwEAQgB8+BEAIATw4QcBAEIAH34QACAE8OEHAQBCAB9+EAAIAR8VfPhBACAGwEcfBABCAHz4QQAgBMCHHwQAYgB89EEAIATAhx8B4C8BMQA++ggAEAP46IMAADGAjz4IABAD+OiDAAAxgI8+CAAQBPjggwAAQYAPPggAEAT44IMAAEGADz4IABAF+NiDAABh4EMPCAAQCD7wgAAA/jsY/N2CAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAIAA8BcBAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAgADwlwAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAABAAAIAAAgFG/QlIfXMBD6N0AAAAASUVORK5CYII=';

const PRO_PRICE_CENTS = 4500; // $45/month
const TRIAL_MS = 2 * 24 * 60 * 60 * 1000; // free 2-day paper trial

// Subscription state with lazy period-end revert: a subscription marked
// "cancelling" keeps Pro until its cancel date; once that date passes, the
// plan resolves as free everywhere plan/Pro is checked (publicUser below is
// the single resolution path), even before the record itself is updated.
function subscriptionState(u) {
  const cancelAt = u.subscriptionCancelAt || null;
  const cancelling = u.subscriptionStatus === 'cancelling' && !!cancelAt;
  if (cancelling && new Date(cancelAt).getTime() <= Date.now()) {
    return { active: false, status: 'cancelled', cancelAt: null, expired: true };
  }
  if (u.subscriptionActive) {
    return cancelling
      ? { active: true, status: 'cancelling', cancelAt, expired: false }
      : { active: true, status: 'active', cancelAt: null, expired: false };
  }
  return { active: false, status: 'none', cancelAt: null, expired: false };
}

// End of the current calendar month (UTC), as an ISO string. Used as the
// cancel date when a subscription record carries no period end of its own.
function endOfCurrentMonthIso() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 1).toISOString();
}

// Best-effort Stripe mirror of a cancel/resume. Stripe checkout is not wired
// yet, so this only acts when the user record carries a Stripe subscription
// id AND a secret key is configured; otherwise it quietly does nothing and
// the app-side state above stays the source of truth.
async function stripeSetCancelAtPeriodEnd(user, cancelAtPeriodEnd) {
  const subId = user && (user.stripeSubscriptionId || user.stripe_subscription_id);
  const key = process.env.STRIPE_SECRET_KEY;
  if (!subId || !key) return;
  try {
    await fetch('https://api.stripe.com/v1/subscriptions/' + encodeURIComponent(subId), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        cancel_at_period_end: cancelAtPeriodEnd ? 'true' : 'false',
      }).toString(),
    });
  } catch {
    /* best effort only — never break the app-side flow over Stripe */
  }
}

function publicUser(u) {
  if (!u) return null;
  const now = Date.now();
  const trialActive = u.trialEndsAt && new Date(u.trialEndsAt).getTime() > now;
  const sub = subscriptionState(u);
  const proAccess = !!(u.isOwner || sub.active);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    isOwner: !!u.isOwner,
    proAccess,
    subscriptionActive: sub.active,
    subscriptionStatus: sub.status,
    subscriptionCancelAt: sub.cancelAt,
    trialEndsAt: u.trialEndsAt || null,
    trialActive: !!trialActive,
    walletConnected: !!u.walletAddress,
    walletAddress: u.walletAddress || null,
    // Agent (trade-only) key state — the key itself is NEVER exposed; only
    // whether one is saved, and the agent wallet's public address.
    agentKeySet: !!u.agentKeyEnc,
    agentAddress: u.agentAddress || null,
    enginePaperOn: !!u.enginePaperOn,
    engineLiveOn: !!u.engineLiveOn,
    lastEngineError: u.lastEngineError || null,
    lastEngineNote: u.lastEngineNote || null,
    lastEngineScanAt: u.lastEngineScanAt || null,
    // Open paper positions stored on the account, if any.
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
  if (!userView.walletConnected) return 'Live mode needs a connected wallet (your own Hyperliquid wallet address).';
  if (!userView.agentKeySet) return 'Live mode needs your trade-only agent key — add it in the Live tab below.';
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
      return sendJson(res, 400, { error: 'Interval must be one of 1m, 5m, 15m, 1h, 4h, 1d.' });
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
      subscriptionStatus: null,
      subscriptionCancelAt: null,
      trialEndsAt: new Date(now.getTime() + TRIAL_MS).toISOString(),
      walletAddress: null,
      paperBalanceUsd: PAPER_BALANCE_DEFAULT_USD,
      positions: [],
      paperHistory: [],
      liveHistory: [],
      enginePaperOn: false,
      engineLiveOn: false,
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
    // Persist a scheduled cancellation whose date has passed (the plan
    // already resolves as free via publicUser; this settles the record).
    if (subscriptionState(user).expired) {
      user.subscriptionActive = false;
      user.subscriptionStatus = 'cancelled';
      user.subscriptionCancelAt = null;
      store.save(db);
    }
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
    return sendJson(res, 200, {
      paper: {
        balanceUsd: user.paperBalanceUsd,
        positions: Array.isArray(user.positions) ? user.positions : [],
        history: Array.isArray(user.paperHistory) ? user.paperHistory.slice(0, 50) : [],
      },
      live,
    });
  }

  // Chart markers — the signed-in user's own trades for one coin, merged
  // from paper history + open paper positions and live history + open
  // live brackets. Shape: [{ t, px, kind, side }] sorted by time, with
  // kind 'entry' | 'exit' | 'manual-entry' | 'manual-close'.
  if (p === '/api/trades' && req.method === 'GET') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const coin = String(url.searchParams.get('coin') || '').toUpperCase();
    if (!coin) return sendJson(res, 400, { error: 'Say which coin — for example /api/trades?coin=BTC.' });
    const st = ensureEngineState(user);
    const markers = [];
    for (const h of user.paperHistory || []) {
      if (h.symbol === coin) markers.push({ t: Date.parse(h.closedAt) || 0, px: h.exitPx, kind: 'exit', side: h.side });
    }
    for (const pos of user.positions || []) {
      if (pos.symbol === coin) markers.push({ t: Date.parse(pos.openedAt) || 0, px: pos.entryPx, kind: 'entry', side: pos.side });
    }
    for (const h of user.liveHistory || []) {
      if (h.symbol === coin) markers.push({ t: h.t, px: h.px, kind: h.kind, side: h.side });
    }
    for (const b of st.liveBrackets) {
      if (b.symbol === coin) markers.push({ t: Date.parse(b.openedAt) || 0, px: b.entryPx, kind: 'entry', side: b.side });
    }
    markers.sort((a, b) => a.t - b.t);
    return sendJson(res, 200, { coin, markers });
  }

  // Wallet connect — saves the user's own Hyperliquid wallet (master)
  // address. The trade-only agent key is added separately, below.
  if (p === '/api/wallet/connect' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const address = String(body.address || '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return sendJson(res, 400, { error: 'Enter a valid wallet address (0x…).' });
    }
    user.walletAddress = address;
    store.save(db);
    const view = publicUser(user);
    return sendJson(res, 200, { user: view, liveBlockReason: liveBlockReason(view), note: 'Wallet address saved.' });
  }

  // Agent key — accepts the private key of an API (agent) wallet the user
  // created and approved inside Hyperliquid for their master wallet. The
  // key is verified against Hyperliquid's extraAgents list, then stored
  // ONLY as AES-256-GCM ciphertext. It is never logged and never returned.
  if (p === '/api/wallet/agentkey' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const key = String(body.agentPrivateKey || '').trim();
    if (!AGENT_KEY_RE.test(key)) {
      return sendJson(res, 400, { error: 'That does not look like an agent private key — it should start with 0x followed by 64 hex characters.' });
    }
    if (!user.walletAddress) {
      return sendJson(res, 400, { error: 'Save your wallet address first, then add the agent key that belongs to it.' });
    }
    if (!encryptionKey()) {
      return sendJson(res, 500, { error: 'Secure key storage is not switched on on the server yet (ENCRYPTION_KEY is missing), so your key was NOT saved. Please ask the platform owner to finish this setup first.' });
    }
    let agentAddress;
    try {
      agentAddress = new (ethersLib().Wallet)(key).address;
    } catch {
      return sendJson(res, 400, { error: 'That key could not be read. Check it and try again.' });
    }
    let agents;
    try {
      agents = await hlInfo({ type: 'extraAgents', user: user.walletAddress });
    } catch {
      return sendJson(res, 502, { error: 'Could not check your API wallets with Hyperliquid right now. Please try again in a moment.' });
    }
    const nowMs = Date.now();
    const approved = Array.isArray(agents) && agents.some((a) =>
      a && String(a.address || '').toLowerCase() === agentAddress.toLowerCase() &&
      (a.validUntil == null || Number(a.validUntil) > nowMs));
    if (!approved) {
      return sendJson(res, 400, { error: 'That agent wallet is not approved for your wallet yet. In Hyperliquid, open Settings → API Wallets, create an API wallet and approve it, then paste its private key here.' });
    }
    user.agentKeyEnc = encryptSecret(key);
    user.agentAddress = agentAddress;
    store.save(db);
    return sendJson(res, 200, {
      agentKeySet: true,
      agentAddress,
      note: 'Agent key saved — stored encrypted. It can trade only; it can never withdraw.',
    });
  }

  // Engine control — start/stop the paper or live strategy for this user.
  if (p === '/api/engine' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const mode = String(body.mode || '');
    const action = String(body.action || '');
    if (!['paper', 'live'].includes(mode) || !['start', 'stop'].includes(action)) {
      return sendJson(res, 400, { error: 'Mode must be paper or live, and action must be start or stop.' });
    }
    ensureEngineState(user);
    if (mode === 'paper') {
      user.enginePaperOn = action === 'start';
    } else if (action === 'start') {
      const view = publicUser(user);
      if (!view.proAccess) return sendJson(res, 400, { error: 'Live strategy needs Pro access.' });
      if (!user.walletAddress) return sendJson(res, 400, { error: 'Save your wallet address first.' });
      if (!user.agentKeyEnc) return sendJson(res, 400, { error: 'Add your trade-only agent key first.' });
      user.engineLiveOn = true;
    } else {
      user.engineLiveOn = false;
    }
    if (action === 'start') user.lastEngineError = null;
    store.save(db);
    const view = publicUser(user);
    return sendJson(res, 200, {
      enginePaperOn: view.enginePaperOn,
      engineLiveOn: view.engineLiveOn,
      note: (mode === 'paper' ? 'Paper' : 'Live') + ' strategy ' + (action === 'start' ? 'started.' : 'stopped.'),
    });
  }

  // Manual trading — the user places their own market order through their
  // saved trade-only agent key, at fixed 2x leverage (amountUsd is the
  // margin). Works whether or not the strategy engine is running.
  if (p === '/api/trade/manual' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const symbol = String(body.symbol || '').toUpperCase();
    const side = String(body.side || '');
    const amountUsd = Number(body.amountUsd);
    if (!symbol) return sendJson(res, 400, { error: 'Pick a coin to trade.' });
    if (!['long', 'short'].includes(side)) return sendJson(res, 400, { error: 'Side must be long or short.' });
    if (!Number.isFinite(amountUsd) || amountUsd < 10 || amountUsd > 10000) {
      return sendJson(res, 400, { error: 'Amount must be between $10 and $10,000.' });
    }
    const block = manualTradeBlock(user);
    if (block) return sendJson(res, 400, { error: block });
    const approvalErr = await agentApprovalError(user);
    if (approvalErr) return sendJson(res, 400, { error: approvalErr });
    let px;
    let meta;
    try {
      const ctx = await manualOrderContext(symbol);
      px = ctx.px;
      meta = ctx.meta;
    } catch {
      return sendJson(res, 502, { error: 'Live prices are unavailable right now. Please try again in a moment.' });
    }
    if (!meta || px == null) return sendJson(res, 400, { error: symbol + ' is not a market on Hyperliquid.' });
    const size = roundSize((amountUsd * ENGINE_LEVERAGE) / px, meta.szDecimals);
    if (size <= 0) return sendJson(res, 400, { error: 'That amount is too small for one order of ' + symbol + '.' });
    try {
      const client = getExchangeClient(user);
      await client.updateLeverage({ asset: meta.assetId, isCross: true, leverage: ENGINE_LEVERAGE });
      const status = await placeMarketOrder(client, user, meta, side === 'long', size, false, px);
      const fillPx = status && status.filled && Number.isFinite(parseFloat(status.filled.avgPx))
        ? parseFloat(status.filled.avgPx)
        : px;
      pushLiveHistory(user, { symbol, kind: 'manual-entry', side, px: fillPx, t: Date.now() });
      store.save(db);
      return sendJson(res, 200, {
        ok: true,
        symbol,
        side,
        size,
        px: fillPx,
        note: 'Order placed: ' + (side === 'long' ? 'Buy / Long' : 'Sell / Short') + ' ' + size + ' ' + symbol +
          ' at about $' + fillPx + ' (2x, $' + amountUsd + ' margin).',
      });
    } catch (e) {
      return sendJson(res, 502, { error: 'The order could not be placed: ' + String((e && e.message) || e) });
    }
  }

  // Manual close — closes the user's whole open position in one coin with
  // a reduce-only market order through their agent key. Any engine exit
  // bracket for that coin is dropped along with the position.
  if (p === '/api/trade/close' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const body = await readBody(req);
    const symbol = String(body.symbol || '').toUpperCase();
    if (!symbol) return sendJson(res, 400, { error: 'Pick a coin to close.' });
    const block = manualTradeBlock(user);
    if (block) return sendJson(res, 400, { error: block });
    const approvalErr = await agentApprovalError(user);
    if (approvalErr) return sendJson(res, 400, { error: approvalErr });
    const live = await fetchLivePortfolio(user.walletAddress);
    if (!live || live.error) {
      return sendJson(res, 502, { error: 'Could not read your Hyperliquid account right now. Please try again in a moment.' });
    }
    const pos = (live.positions || []).find((x) => bareSymbol(x.coin) === symbol);
    if (!pos) return sendJson(res, 400, { error: 'You have no open ' + symbol + ' position to close.' });
    let px;
    let meta;
    try {
      const ctx = await manualOrderContext(symbol);
      px = ctx.px;
      meta = ctx.meta;
    } catch {
      return sendJson(res, 502, { error: 'Live prices are unavailable right now. Please try again in a moment.' });
    }
    if (!meta) return sendJson(res, 400, { error: symbol + ' is not a market on Hyperliquid.' });
    const refPx = px != null ? px : pos.entryPx;
    const side = pos.size >= 0 ? 'long' : 'short';
    try {
      const client = getExchangeClient(user);
      await placeMarketOrder(client, user, meta, pos.size < 0, Math.abs(pos.size), true, refPx);
      const st = ensureEngineState(user);
      st.liveBrackets = st.liveBrackets.filter((b) => b.symbol !== symbol);
      pushLiveHistory(user, { symbol, kind: 'manual-close', side, px: refPx, t: Date.now(), reason: 'manual' });
      store.save(db);
      return sendJson(res, 200, {
        ok: true,
        symbol,
        side,
        note: 'Position closed: ' + symbol + ' ' + side + ' ' + Math.abs(pos.size) + ' at about $' + refPx + '.',
      });
    } catch (e) {
      return sendJson(res, 502, { error: 'The close order could not be placed: ' + String((e && e.message) || e) });
    }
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

  // Cancel subscription — Pro stays on until the end of the current paid
  // period, then the account returns to the free plan and nothing more is
  // charged. Acts on the signed-in user's own account only.
  if (p === '/api/subscription/cancel' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    if (user.isOwner) {
      return sendJson(res, 400, { error: 'Owner account — Pro is free, so there is no subscription to cancel.' });
    }
    const state = subscriptionState(user);
    if (!state.active) {
      return sendJson(res, 400, { error: 'You do not have an active Pro subscription to cancel.' });
    }
    if (state.status === 'cancelling') {
      return sendJson(res, 200, {
        ok: true,
        user: publicUser(user),
        note:
          'Your subscription is already set to cancel on ' +
          new Date(state.cancelAt).toLocaleDateString() +
          '. Pro stays on until then.',
      });
    }
    // Period end: the record's own period end when one is stored (e.g. once
    // Stripe is wired); until then, the end of the current calendar month.
    const periodEnd =
      user.subscriptionPeriodEnd || user.subscriptionEndsAt || endOfCurrentMonthIso();
    user.subscriptionStatus = 'cancelling';
    user.subscriptionCancelAt = periodEnd;
    await stripeSetCancelAtPeriodEnd(user, true);
    store.save(db);
    return sendJson(res, 200, {
      ok: true,
      user: publicUser(user),
      note:
        'Your subscription is set to cancel on ' +
        new Date(periodEnd).toLocaleDateString() +
        '. Pro stays on until then, and no further charges happen after that date.',
    });
  }

  // Undo a scheduled cancellation while still in the paid period — the
  // subscription simply stays active.
  if (p === '/api/subscription/resume' && req.method === 'POST') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
    const state = subscriptionState(user);
    if (state.status !== 'cancelling') {
      return sendJson(res, 400, { error: 'Your subscription is not set to cancel.' });
    }
    user.subscriptionStatus = 'active';
    user.subscriptionCancelAt = null;
    await stripeSetCancelAtPeriodEnd(user, false);
    store.save(db);
    return sendJson(res, 200, {
      ok: true,
      user: publicUser(user),
      note: 'Your subscription will stay active — the cancellation is undone.',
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

  // Test-only hooks — present ONLY when CW11_TEST=1 (local testing). They
  // 404 in every normal deployment.
  if (p.startsWith('/api/test/')) {
    if (process.env.CW11_TEST !== '1') return sendJson(res, 404, { error: 'Not found.' });
    if (p === '/api/test/run-scan' && req.method === 'POST') {
      await runEnginePass();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/test/set-ref' && req.method === 'POST') {
      const body = await readBody(req);
      const db = store.load();
      const user = store.findUserByEmail(db, body.email);
      if (!user) return sendJson(res, 404, { error: 'No such user.' });
      const mode = body.mode === 'live' ? 'live' : 'paper';
      const symbol = String(body.symbol || '').toUpperCase();
      const refPx = Number(body.refPx);
      if (!symbol || !Number.isFinite(refPx) || refPx <= 0) {
        return sendJson(res, 400, { error: 'symbol and a positive refPx are required.' });
      }
      ensureEngineState(user)[mode + 'Refs'][symbol] = refPx;
      store.save(db);
      return sendJson(res, 200, { ok: true, mode, symbol, refPx });
    }
    if (p === '/api/test/set-paper-bracket' && req.method === 'POST') {
      const body = await readBody(req);
      const db = store.load();
      const user = store.findUserByEmail(db, body.email);
      if (!user) return sendJson(res, 404, { error: 'No such user.' });
      const symbol = String(body.symbol || '').toUpperCase();
      const pos = (Array.isArray(user.positions) ? user.positions : []).find((x) => x.symbol === symbol);
      if (!pos) return sendJson(res, 404, { error: 'No open paper position for that symbol.' });
      for (const field of ['takeProfitPct', 'stopLossPct', 'entryPx']) {
        if (body[field] != null && Number.isFinite(Number(body[field]))) pos[field] = Number(body[field]);
      }
      store.save(db);
      return sendJson(res, 200, { ok: true, position: pos });
    }
    return sendJson(res, 404, { error: 'Not found.' });
  }

  // Owner-only site stats. Anyone who is not the signed-in owner gets the
  // same 404 as a route that does not exist, so the endpoint is never
  // advertised to visitors or other accounts.
  if (p === '/api/owner/stats' && req.method === 'GET') {
    const db = store.load();
    const user = store.userForSession(db, sessionToken(req));
    if (!user || !user.isOwner) return sendJson(res, 404, { error: 'Not found.' });
    const stats = ensureStats(db);
    const now = Date.now();
    let freeTrialActive = 0;
    let proAccounts = 0;
    const signupsByDay = {};
    for (const u of db.users) {
      const sub = subscriptionState(u);
      if (sub.active && !u.isOwner) proAccounts += 1;
      const onTrial = u.trialEndsAt && new Date(u.trialEndsAt).getTime() > now;
      if (onTrial && !u.isOwner && !sub.active) freeTrialActive += 1;
      if (u.createdAt) {
        const day = String(u.createdAt).slice(0, 10);
        if (day) signupsByDay[day] = (signupsByDay[day] || 0) + 1;
      }
    }
    return sendJson(res, 200, {
      visitsTotal: stats.visitsTotal,
      visitsToday: stats.visitsByDay[statsDayKey()] || 0,
      visitsByDay: stats.visitsByDay,
      totalAccounts: db.users.length,
      freeTrialActive,
      proAccounts,
      signupsByDay,
    });
  }

  if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });

  // --- PWA: manifest + icons ---
  if (p === '/manifest.webmanifest' && req.method === 'GET') {
    const body = JSON.stringify(PWA_MANIFEST);
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'public, max-age=3600',
    });
    return res.end(body);
  }
  if ((p === '/icons/icon-192.png' || p === '/icons/icon-512.png') && req.method === 'GET') {
    const buf = Buffer.from(p === '/icons/icon-192.png' ? ICON_192_PNG_BASE64 : ICON_512_PNG_BASE64, 'base64');
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=86400',
    });
    return res.end(buf);
  }
  if (p === '/icons/icon.svg' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
    return res.end(ICON_SVG);
  }

  // --- Pages ---
  // Count a visit each time the landing page is served. Owner-only data:
  // it is only ever read back through /api/owner/stats.
  if (req.method === 'GET' && p === '/') {
    const db = store.load();
    recordVisit(db);
    store.save(db);
  }
  if (serveStatic(req, res, p)) return;
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

(async () => {
  if (process.env.DATABASE_URL) {
    let ok = false;
    try {
      ok = await initPgStore();
    } catch (err) {
      console.error('[store] Postgres init failed:', err.message);
    }
    if (!ok) {
      console.warn(
        '[store] WARNING: DATABASE_URL is set but Postgres is unreachable — ' +
          'falling back to the local file store at ' +
          DATA_FILE +
          '. Accounts will NOT persist across redeploys until the database is reachable.'
      );
    }
  }
  server.listen(PORT, () => {
    console.log(`Cryptoworld 11 running at http://localhost:${PORT}`);
  });
})();

// Strategy engine loop — one pass every 30 seconds over every user with
// the paper or live engine switched on. runEnginePass guards against
// overlapping passes and captures per-user errors on the user record.
setInterval(() => {
  runEnginePass().catch(() => {});
}, ENGINE_SCAN_MS);
