import crypto from 'node:crypto';
import express from 'express';

// Bot side of the bots panel (botpanel/). Token-guarded with PANEL_TOKEN from the bot's .env;
// without it the routes don't exist (404), so a bot with no panel exposes nothing new.
//
//   GET  /admin/state      health + forwarding stats + settings + target groups (with names)
//   POST /admin/forwarder  { ...settings patch } → forwarder.update(), hot-reloaded
//   POST /admin/restart    exits; pm2 brings the bot back
//   POST /admin/reconnect  new socket, same keys
//   POST /admin/reset      keys moved aside (kept as a backup), fresh QR
//   GET  /admin/qr         { image (data URL), at } while a QR is live, else 404
//   POST /admin/pair       { number } → pairing code (link without scanning)
//   POST /admin/warmup/end skip the post-link warm-up
const NAMES_TTL_MS = 6 * 3600e3;   // one groupFetchAllParticipating per 6h at most (ban-safe read)

export function mountAdmin(app, { token, forwarder, getSock, health, log, session = {}, exit = () => process.exit(0), now = Date.now }) {
  if (!token) return;
  const want = Buffer.from(token);
  const authed = (req) => {
    const got = Buffer.from(String(req.get('x-panel-token') || ''));
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  };
  let names = {};
  let namesAt = 0;

  async function groupNames() {
    const sock = getSock();
    if (now() - namesAt < NAMES_TTL_MS || !sock?.user) return names;
    namesAt = now();   // set first: a failing fetch is not retried on every refresh
    try {
      const all = await sock.groupFetchAllParticipating();
      names = Object.fromEntries(Object.values(all || {}).map((g) => [g.id, g.subject || '']));
    } catch (err) { log.warn(`[admin] group names: ${err.message}`); }
    return names;
  }

  const r = express.Router();
  r.use((req, res, next) => (authed(req) ? next() : res.status(401).json({ error: 'unauthorized' })));
  r.use(express.json({ limit: '32kb' }));

  r.get('/state', async (_, res) => {
    const n = await groupNames();
    res.json({
      ...health(),
      settings: forwarder.settings(),
      targets: forwarder.targets().map((t) => ({ ...t, name: n[t.jid] || null, member: t.jid in n })),
    });
  });

  r.post('/forwarder', (req, res) => {
    try {
      const settings = forwarder.update(req.body);
      log.info(`🛠️  [admin] forwarder settings changed: ${Object.keys(req.body).join(', ')}`);
      res.json({ settings });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  r.post('/restart', (_, res) => {
    log.warn('🛠️  [admin] restart requested from the panel');
    res.json({ ok: true });
    setTimeout(exit, 500);
  });

  // Session actions: thin wrappers, errors go back as 409 with the reason.
  const act = (fn) => async (req, res) => {
    try { res.json({ ok: true, result: (await fn(req)) ?? null }); }
    catch (err) { res.status(409).json({ error: err.message }); }
  };
  r.post('/reconnect', act(() => session.reconnect()));
  r.post('/reset', act(() => { namesAt = 0; return session.reset(); }));
  r.post('/warmup/end', act(() => session.endWarmup()));
  r.post('/pair', act((req) => session.pair(req.body?.number)));
  r.get('/qr', async (_, res) => {
    const q = await session.qr?.();
    return q ? res.json(q) : res.status(404).json({ error: 'no QR right now' });
  });

  app.use('/admin', r);
}
