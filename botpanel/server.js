// Bots panel: one admin page for all four bots — status, forwarding stats and controls.
// `node botpanel/server.js`, behind nginx/cloudflared on its own hostname (NOT panel.easecab.com,
// which is the team's lead panel). Talks to each bot's own HTTP server (core/adminApi.js) with
// PANEL_TOKEN, so it works whichever VPS a bot runs on. UI: panel/web (bots.html entry).
//
// botpanel/.env (gitignored — the repo is public):
//   BOTPANEL_PASSWORD=<12+ chars>          the only login
//   PANEL_TOKEN=<long random>              same value in every bot's .env
//   BOTS=bot-nitin=http://127.0.0.1:3010,bot-abhi=http://127.0.0.1:3011,...
//   BOTPANEL_PORT=8121                     optional
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { newToken, tokenHash, createRateLimit } from '../panel/lib/auth.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const COOKIE = 'bp_s';
const SESSION_MS = 30 * 86400e3;
const BOT_TIMEOUT_MS = 6000;

const pairs = (s) => Object.fromEntries(String(s || '').split(',')
  .map((p) => p.split('=').map((x) => x.trim())).filter(([k, v]) => k && v));
const sameText = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const cookieOf = (req) => String(req.headers.cookie || '').split(';').map((p) => p.trim().split('='))
  .find(([k]) => k === COOKIE)?.slice(1).join('=') || '';

export function createBotPanel({ password, token, bots, auditFile, staticDir, secure = true, fetchImpl = fetch, now = Date.now }) {
  const app = express();
  // ponytail: sessions in memory — a panel restart signs you out. One admin, so that's fine.
  const sessions = new Map();   // tokenHash → expiry
  const limit = createRateLimit();
  const audit = (action, bot = '-', detail = '') => {
    if (auditFile) fs.appendFile(auditFile, `${new Date(now()).toISOString()} | ${action} | ${bot} | ${detail}\n`, () => {});
  };

  async function callBot(name, p, body) {
    const base = bots[name];
    const res = await fetchImpl(base + p, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-panel-token': token, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(BOT_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `bot answered ${res.status}`), { status: res.status });
    return data;
  }

  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // JSON-only mutations + SameSite=Strict cookie: no cross-site form posts (CSRF).
    if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ error: 'JSON only' });
    next();
  });
  app.use(express.json({ limit: '32kb' }));

  app.post('/api/login', (req, res) => {
    const ip = req.ip;
    if (!limit.allowed(ip)) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes.' });
    if (!sameText(req.body?.password || '', password)) { limit.fail(ip); audit('login-failed', '-', ip); return res.status(401).json({ error: 'Wrong password' }); }
    limit.clear(ip);
    const t = newToken();
    sessions.set(tokenHash(t), now() + SESSION_MS);
    res.cookie(COOKIE, t, { httpOnly: true, secure, sameSite: 'strict', maxAge: SESSION_MS, path: '/' });
    audit('login', '-', ip);
    res.json({ ok: true });
  });

  const auth = (req, res, next) => {
    const h = tokenHash(cookieOf(req));
    const exp = sessions.get(h);
    if (exp && exp > now()) return next();
    sessions.delete(h);
    res.status(401).json({ error: 'login' });
  };

  app.post('/api/logout', (req, res) => { sessions.delete(tokenHash(cookieOf(req))); res.clearCookie(COOKIE, { path: '/' }); res.json({ ok: true }); });
  app.get('/api/me', auth, (_, res) => res.json({ ok: true, bots: Object.keys(bots) }));

  app.get('/api/bots', auth, async (_, res) => {
    const list = await Promise.all(Object.keys(bots).map(async (name) => {
      try { return { name, ok: true, state: await callBot(name, '/admin/state') }; }
      catch (err) { return { name, ok: false, error: err.name === 'TimeoutError' ? 'no answer (timeout)' : err.message }; }
    }));
    res.json({ bots: list, at: now() });
  });

  const known = (req, res, next) => (Object.hasOwn(bots, req.params.name) ? next() : res.status(404).json({ error: 'unknown bot' }));

  app.post('/api/bots/:name/forwarder', auth, known, async (req, res) => {
    try {
      const out = await callBot(req.params.name, '/admin/forwarder', req.body);
      audit('settings', req.params.name, JSON.stringify(req.body));
      res.json(out);
    } catch (err) { res.status(err.status === 400 ? 400 : 502).json({ error: err.message }); }
  });

  app.post('/api/bots/:name/restart', auth, known, async (req, res) => {
    try { await callBot(req.params.name, '/admin/restart', {}); audit('restart', req.params.name); res.json({ ok: true }); }
    catch (err) { res.status(502).json({ error: err.message }); }
  });

  // Session actions — the bot does the work; 409 from the bot (e.g. "logged out") goes through as-is.
  const SESSION = { reconnect: '/admin/reconnect', reset: '/admin/reset', pair: '/admin/pair', 'end-warmup': '/admin/warmup/end' };
  app.post('/api/bots/:name/session/:action', auth, known, async (req, res) => {
    const p = Object.hasOwn(SESSION, req.params.action) && SESSION[req.params.action];
    if (!p) return res.status(404).json({ error: 'unknown action' });
    try {
      const out = await callBot(req.params.name, p, req.params.action === 'pair' ? { number: req.body?.number } : {});
      audit(req.params.action, req.params.name, req.params.action === 'reset' ? `keys kept as ${out.result}` : '');
      res.json(out);
    } catch (err) { res.status(err.status === 409 ? 409 : 502).json({ error: err.message }); }
  });
  app.get('/api/bots/:name/qr', auth, known, async (req, res) => {
    try { res.json(await callBot(req.params.name, '/admin/qr')); }
    catch (err) { res.status(err.status === 404 ? 404 : 502).json({ error: err.message }); }
  });

  app.get('/api/audit', auth, (_, res) => {
    const lines = auditFile && fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').slice(-200).reverse() : [];
    res.json({ lines: lines.filter(Boolean).map((l) => { const [at, action, bot, detail] = l.split(' | '); return { at, action, bot, detail }; }) });
  });

  if (staticDir) {
    app.get('/', (_, res) => res.sendFile(path.join(staticDir, 'bots.html')));
    app.use(express.static(staticDir, { index: false }));
  }
  return app;
}

// Run directly (or under pm2, whose argv[1] is its own wrapper) → read botpanel/.env and listen on 127.0.0.1.
if (import.meta.url === pathToFileURL(path.resolve(process.env.pm_exec_path || process.argv[1] || '')).href) {
  const envFile = path.join(DIR, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const e = process.env;
  const bots = pairs(e.BOTS);
  const errors = [];
  if ((e.BOTPANEL_PASSWORD || '').length < 12) errors.push('BOTPANEL_PASSWORD (12+ chars)');
  if ((e.PANEL_TOKEN || '').length < 32) errors.push('PANEL_TOKEN (32+ chars, same value in each bot .env)');
  if (!Object.keys(bots).length) errors.push('BOTS=bot-nitin=http://127.0.0.1:3010,...');
  if (errors.length) { console.error(`botpanel/.env is incomplete:\n  - ${errors.join('\n  - ')}`); process.exit(1); }
  const dist = path.join(DIR, '..', 'panel', 'web', 'dist');
  if (!fs.existsSync(path.join(dist, 'bots.html'))) console.warn('panel/web/dist/bots.html missing: run `npm run build` in panel/web');
  const port = Number(e.BOTPANEL_PORT || 8121);
  createBotPanel({
    password: e.BOTPANEL_PASSWORD, token: e.PANEL_TOKEN, bots, auditFile: path.join(DIR, 'audit.log'),
    staticDir: dist, secure: e.BOTPANEL_INSECURE !== '1',
  }).listen(port, '127.0.0.1', () => console.log(`Bots panel on 127.0.0.1:${port} · ${Object.keys(bots).join(', ')}`));
}
