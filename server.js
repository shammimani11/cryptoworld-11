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

// Locked bot settings — single source of truth. Do not make these
// user-editable; the product spec locks them for every account.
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
function runScanOnce(accounts = []) {
  const eligible = accounts.filter((a) => a && a.mode === 'live' && a.proAccess && a.walletConnected);
  return {
    at: new Date().toISOString(),
    settings: LOCKED_SETTINGS,
    accountsChecked: accounts.length,
    accountsEligible: eligible.length,
    ordersPlaced: 0,
    note: 'Stub scan — bot engine not wired to Hyperliquid in the skeleton pass.',
  };
}

const bot = { LOCKED_SETTINGS, getSettings, runScanOnce };

// ---------------------------------------------------------------------------
// Embedded public assets (from public/ — served at the same paths)
// ---------------------------------------------------------------------------

const ASSETS = {
  "index.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Cryptoworld 11 — Trading Strategy Platform</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signin.html\">Sign in</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Start on paper. Go live when you say so.</h1>\n  <p class=\"muted\">Cryptoworld 11 is a trading strategy platform where you connect your own wallet, practice with paper trading, then trade with your own funds using the strategy you set. You choose your profit targets and your stop for losses, your money stays in your wallet, and the risks are clear from the start.</p>\n\n  <div class=\"card\">\n    <h2>How it works</h2>\n    <p>1. Read the Risk Policy and agree.<br>\n       2. Create your free account — paper trading starts with a free 2-day trial.<br>\n       3. When you're ready, subscribe to Pro ($45/month) and connect your own wallet to go live.</p>\n    <p><a class=\"btn\" href=\"/signup.html\">Create my free account</a>\n       <a class=\"btn secondary\" href=\"/policy.html\">Read the Risk Policy</a></p>\n  </div>\n\n  <div class=\"card\">\n    <h2>Locked strategy settings (same for everyone)</h2>\n    <table>\n      <tr><td>Directions</td><td>Long + Short</td></tr>\n      <tr><td>Entry</td><td>±2% move</td></tr>\n      <tr><td>Take profit</td><td>+3%</td></tr>\n      <tr><td>Stop loss</td><td>−1.5%</td></tr>\n      <tr><td>Per trade</td><td>$25</td></tr>\n      <tr><td>Max open positions</td><td>3</td></tr>\n    </table>\n  </div>\n\n  <div class=\"card\">\n    <h2>Plans</h2>\n    <p><strong>Paper</strong> — Free (2-day trial), no wallet needed.<br>\n       <strong>Pro</strong> — $45/month. Live trading with your own connected wallet.</p>\n  </div>\n</main>\n</body>\n</html>\n",
  "policy.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Risk Policy — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signup.html\">Create account</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Risk Policy</h1>\n  <div class=\"card\">\n    <div class=\"policy-box\" id=\"policyText\">Loading…</div>\n    <p class=\"muted\" id=\"policyVersion\"></p>\n    <p><a class=\"btn\" href=\"/signup.html\">Continue to sign-up</a></p>\n  </div>\n</main>\n<script>\nfetch('/api/policy').then(r => r.json()).then(d => {\n  document.getElementById('policyText').textContent = d.text;\n  document.getElementById('policyVersion').textContent = 'Policy version ' + d.version;\n});\n</script>\n</body>\n</html>\n",
  "signup.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Create account — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signin.html\">Sign in</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Create your free account</h1>\n\n  <div class=\"card\">\n    <h2>Step 1 of 2 — Read the Risk Policy and click to agree</h2>\n    <div class=\"policy-box\" id=\"policyText\">Loading…</div>\n    <div class=\"check\">\n      <input type=\"checkbox\" id=\"agree\">\n      <label for=\"agree\">I have read and agree to the Risk Policy.</label>\n    </div>\n    <p class=\"muted\" id=\"gateMsg\">Agree to the policy first — your account form unlocks after that.</p>\n  </div>\n\n  <div class=\"card\">\n    <h2>Step 2 of 2 — Your account</h2>\n    <form id=\"signupForm\">\n      <label for=\"name\">Your name</label>\n      <input type=\"text\" id=\"name\" autocomplete=\"name\" disabled>\n      <label for=\"email\">Email address</label>\n      <input type=\"email\" id=\"email\" autocomplete=\"email\" disabled>\n      <label for=\"password\">Password (at least 8 characters)</label>\n      <input type=\"password\" id=\"password\" autocomplete=\"new-password\" disabled>\n      <p class=\"err\" id=\"err\"></p>\n      <button class=\"btn\" id=\"createBtn\" type=\"submit\" disabled>Create my free account</button>\n    </form>\n    <p class=\"muted\">Paper trading starts right away with a free 2-day trial. No wallet needed for paper.</p>\n  </div>\n</main>\n<script>\nconst agree = document.getElementById('agree');\nconst fields = ['name', 'email', 'password'].map(id => document.getElementById(id));\nconst createBtn = document.getElementById('createBtn');\nconst gateMsg = document.getElementById('gateMsg');\n\nfetch('/api/policy').then(r => r.json()).then(d => {\n  document.getElementById('policyText').textContent = d.text;\n});\n\nagree.addEventListener('change', () => {\n  fields.forEach(f => { f.disabled = !agree.checked; });\n  createBtn.disabled = !agree.checked;\n  gateMsg.textContent = agree.checked\n    ? 'Policy agreed. Now create your account.'\n    : 'Agree to the policy first — your account form unlocks after that.';\n});\n\ndocument.getElementById('signupForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('err');\n  err.textContent = '';\n  const res = await fetch('/api/signup', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      name: document.getElementById('name').value,\n      email: document.getElementById('email').value,\n      password: document.getElementById('password').value,\n      policyAgreed: agree.checked,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Sign-up failed.'; return; }\n  window.location.href = '/dashboard.html';\n});\n</script>\n</body>\n</html>\n",
  "signin.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Sign in — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"/signup.html\">Create account</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1>Sign in</h1>\n  <div class=\"card\">\n    <form id=\"signinForm\">\n      <label for=\"email\">Email address</label>\n      <input type=\"email\" id=\"email\" autocomplete=\"email\">\n      <label for=\"password\">Password</label>\n      <input type=\"password\" id=\"password\" autocomplete=\"current-password\">\n      <p class=\"err\" id=\"err\"></p>\n      <button class=\"btn\" type=\"submit\">Sign in</button>\n    </form>\n  </div>\n</main>\n<script>\ndocument.getElementById('signinForm').addEventListener('submit', async (e) => {\n  e.preventDefault();\n  const err = document.getElementById('err');\n  err.textContent = '';\n  const res = await fetch('/api/signin', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({\n      email: document.getElementById('email').value,\n      password: document.getElementById('password').value,\n    }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Sign-in failed.'; return; }\n  window.location.href = '/dashboard.html';\n});\n</script>\n</body>\n</html>\n",
  "dashboard.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Dashboard — Cryptoworld 11</title>\n<link rel=\"stylesheet\" href=\"/styles.css\">\n</head>\n<body>\n<header class=\"site\">\n  <a class=\"logo\" href=\"/\">Cryptoworld <span>11</span></a>\n  <nav><a href=\"#\" id=\"signOut\">Sign out</a></nav>\n</header>\n<main class=\"wrap\">\n  <h1 id=\"hello\">Your dashboard</h1>\n  <p><span class=\"badge\" id=\"planBadge\">…</span> <span class=\"muted\" id=\"trialInfo\"></span></p>\n\n  <div class=\"tabs\">\n    <button class=\"tab active\" id=\"tabPaper\">Paper</button>\n    <button class=\"tab\" id=\"tabLive\">Live</button>\n  </div>\n\n  <section id=\"panelPaper\">\n    <div class=\"card\">\n      <h2>Paper trading</h2>\n      <p class=\"muted\">Practice money only — paper results are not real money. No wallet needed.</p>\n      <p id=\"paperStatus\">Strategy: stopped (skeleton — engine is stubbed).</p>\n      <p>Open paper positions: none.</p>\n    </div>\n  </section>\n\n  <section id=\"panelLive\" hidden>\n    <div class=\"card\">\n      <h2>Live trading</h2>\n      <p class=\"err\" id=\"liveBlock\"></p>\n      <div id=\"walletBox\">\n        <h3>Connect your wallet</h3>\n        <p class=\"muted\">Your own Hyperliquid wallet address and a <strong>trade-only</strong> API key. The app never holds your money, and a trade-only key can never withdraw. Never enter a private key or seed phrase.</p>\n        <label for=\"walletAddress\">Wallet address (0x…)</label>\n        <input type=\"text\" id=\"walletAddress\" placeholder=\"0x…\">\n        <label for=\"apiKey\">Trade-only API key (placeholder in this skeleton — stored nowhere)</label>\n        <input type=\"password\" id=\"apiKey\" placeholder=\"Placeholder only\">\n        <p class=\"err\" id=\"walletErr\"></p>\n        <p class=\"ok\" id=\"walletOk\"></p>\n        <button class=\"btn\" id=\"connectBtn\">Connect wallet (stub)</button>\n      </div>\n      <div style=\"margin-top:20px\">\n        <h3>Pro — $45/month</h3>\n        <p class=\"muted\" id=\"proInfo\"></p>\n        <button class=\"btn secondary\" id=\"subscribeBtn\">Subscribe with Stripe (placeholder)</button>\n        <p class=\"err\" id=\"subMsg\"></p>\n      </div>\n    </div>\n  </section>\n\n  <div class=\"card\">\n    <h2>Locked strategy settings</h2>\n    <table id=\"settingsTable\"></table>\n  </div>\n</main>\n<script>\nlet me = null;\n\nasync function load() {\n  const res = await fetch('/api/me');\n  if (!res.ok) { window.location.href = '/signin.html'; return; }\n  const data = await res.json();\n  me = data.user;\n  document.getElementById('hello').textContent = 'Hello, ' + me.name;\n  const badge = document.getElementById('planBadge');\n  badge.textContent = me.isOwner ? 'Owner — Pro free' : (me.proAccess ? 'Pro' : 'Free / trial');\n  document.getElementById('trialInfo').textContent = me.trialActive\n    ? 'Paper trial active until ' + new Date(me.trialEndsAt).toLocaleString()\n    : (me.trialEndsAt ? 'Paper trial ended ' + new Date(me.trialEndsAt).toLocaleDateString() : '');\n  document.getElementById('paperStatus').textContent = me.trialActive || me.proAccess\n    ? 'Strategy: stopped (skeleton — engine is stubbed). Paper access is open.'\n    : 'Strategy: stopped. Your free trial has ended — subscribe to keep going.';\n  const block = document.getElementById('liveBlock');\n  block.textContent = data.liveBlockReason ? 'Live trading is locked: ' + data.liveBlockReason : '';\n  document.getElementById('proInfo').textContent = me.isOwner\n    ? 'Owner account — you never pay.'\n    : (me.subscriptionActive ? 'Your Pro subscription is active.' : 'Live mode needs Pro plus a connected wallet.');\n  if (me.walletConnected) {\n    document.getElementById('walletOk').textContent = 'Wallet saved (stub): ' + me.walletAddress;\n  }\n  const s = await (await fetch('/api/bot/settings')).json();\n  const rows = [\n    ['Directions', s.settings.directions.join(' + ')],\n    ['Entry', '±' + s.settings.entryPct + '%'],\n    ['Take profit', '+' + s.settings.takeProfitPct + '%'],\n    ['Stop loss', s.settings.stopLossPct + '%'],\n    ['Per trade', '$' + s.settings.tradeUsd],\n    ['Max positions', s.settings.maxPositions],\n    ['Scan interval', 'every ' + s.settings.scanIntervalMinutes + ' minutes'],\n  ];\n  document.getElementById('settingsTable').innerHTML =\n    rows.map(r => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('');\n}\n\nconst tabPaper = document.getElementById('tabPaper');\nconst tabLive = document.getElementById('tabLive');\ntabPaper.onclick = () => {\n  tabPaper.classList.add('active'); tabLive.classList.remove('active');\n  document.getElementById('panelPaper').hidden = false;\n  document.getElementById('panelLive').hidden = true;\n};\ntabLive.onclick = () => {\n  tabLive.classList.add('active'); tabPaper.classList.remove('active');\n  document.getElementById('panelPaper').hidden = true;\n  document.getElementById('panelLive').hidden = false;\n};\n\ndocument.getElementById('connectBtn').onclick = async () => {\n  const err = document.getElementById('walletErr');\n  const ok = document.getElementById('walletOk');\n  err.textContent = ''; ok.textContent = '';\n  const res = await fetch('/api/wallet/connect', {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ address: document.getElementById('walletAddress').value }),\n  });\n  const data = await res.json();\n  if (!res.ok) { err.textContent = data.error || 'Could not connect.'; return; }\n  ok.textContent = data.note;\n  load();\n};\n\ndocument.getElementById('subscribeBtn').onclick = async () => {\n  const msg = document.getElementById('subMsg');\n  msg.textContent = '';\n  const res = await fetch('/api/subscribe', { method: 'POST' });\n  const data = await res.json();\n  msg.textContent = data.error || data.note || '';\n};\n\ndocument.getElementById('signOut').onclick = async (e) => {\n  e.preventDefault();\n  await fetch('/api/signout', { method: 'POST' });\n  window.location.href = '/';\n};\n\nload();\n</script>\n</body>\n</html>\n",
  "styles.css": "* { box-sizing: border-box; }\nbody { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b1220; color: #e8edf5; }\na { color: #6fd3ff; }\n.wrap { max-width: 880px; margin: 0 auto; padding: 24px 16px 64px; }\nheader.site { display: flex; justify-content: space-between; align-items: center; padding: 16px; max-width: 880px; margin: 0 auto; }\n.logo { font-weight: 800; font-size: 20px; color: #fff; text-decoration: none; }\n.logo span { color: #6fd3ff; }\n.card { background: #131c30; border: 1px solid #24304d; border-radius: 14px; padding: 20px; margin: 16px 0; }\nh1 { font-size: 32px; line-height: 1.15; margin: 8px 0 12px; }\nh2 { font-size: 20px; margin: 0 0 10px; }\n.btn { display: inline-block; background: #1f9d63; color: #fff; border: 0; border-radius: 10px; padding: 12px 20px; font-size: 16px; font-weight: 700; cursor: pointer; text-decoration: none; }\n.btn.secondary { background: #24304d; }\n.btn:disabled { opacity: .45; cursor: not-allowed; }\ninput[type=text], input[type=email], input[type=password] { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid #33436b; background: #0e1626; color: #fff; font-size: 16px; margin: 6px 0 14px; }\nlabel { font-size: 14px; color: #b9c4d8; }\n.policy-box { background: #0e1626; border: 1px solid #33436b; border-radius: 10px; padding: 16px; line-height: 1.55; }\n.check { display: flex; gap: 10px; align-items: flex-start; margin: 16px 0; }\n.check input { width: 20px; height: 20px; margin-top: 2px; }\n.err { color: #ff8a8a; min-height: 20px; }\n.ok { color: #7be3ae; }\n.muted { color: #9fb0ca; }\n.tabs { display: flex; gap: 8px; margin: 16px 0; }\n.tab { padding: 10px 18px; border-radius: 999px; border: 1px solid #33436b; background: #0e1626; color: #dbe5f5; cursor: pointer; font-weight: 700; }\n.tab.active { background: #1f9d63; border-color: #1f9d63; color: #fff; }\ntable { width: 100%; border-collapse: collapse; }\ntd { padding: 8px 4px; border-bottom: 1px solid #24304d; }\ntd:first-child { color: #9fb0ca; }\n.badge { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #24304d; font-size: 13px; }\n"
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

  // Bot scan — stub endpoint so the shape exists for the 5-minute cron later.
  if (p === '/api/bot/scan' && req.method === 'POST') {
    const db = store.load();
    const accounts = db.users.map((u) => {
      const v = publicUser(u);
      return { mode: 'live', proAccess: v.proAccess, walletConnected: v.walletConnected };
    });
    return sendJson(res, 200, bot.runScanOnce(accounts));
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
