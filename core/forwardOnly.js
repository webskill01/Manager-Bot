// Forward-only bot (bot-myduty): one WhatsApp session + the ride forwarder. No sheet, no
// Telegram, no member engines, no scheduled jobs. Config: bots/<bot>/forwarder.json and
// FORWARDER_URL / FORWARDER_TOKEN / STATS_PORT / PANEL_TOKEN in its .env.
// ponytail: no group ops yet; switch the bot to core/index.js (tracker profile) when it needs them.
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  makeWASocket, DisconnectReason, useMultiFileAuthState, makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { createForwarder } from './forwarder/index.js';
import { markLinkedAt, inWarmup } from './warmup.js';
import { mountAdmin } from './adminApi.js';
import { createDutyActivity } from './dutyActivity.js';

export async function startForwardOnly({ botDir, authDir, log, warmupHours = 72 }) {
  let sock = null, latestQR = null, qrAt = 0, attempts = 0, loggedOut = false, timer = null;
  let auth = null;   // { state, saveCreds }; null → reload from authDir (after a panel reset)
  const started = Date.now();
  const getSock = () => sock;
  const warmingUp = () => inWarmup(authDir, warmupHours);
  const forwarder = createForwarder({ botDir, log, getSock, warmingUp });
  // config.json `dutyActivity` { days, warningsPerDay, maxRemovalsPerDay, warningText } +
  // DUTY_GROUP_ID in .env (public repo: ids stay out of git). Either missing → off.
  let botCfg = {};
  try { botCfg = JSON.parse(fs.readFileSync(path.join(botDir, 'config.json'), 'utf8')); } catch { /* none */ }
  const activity = botCfg.dutyActivity && process.env.DUTY_GROUP_ID
    ? createDutyActivity({ botDir, settings: { ...botCfg.dutyActivity, groupId: process.env.DUTY_GROUP_ID }, getSock, log, warmingUp, exempt: botCfg.allowedNumbers || [] })
    : null;

  async function connect() {
    if (!auth) auth = await useMultiFileAuthState(authDir);
    const { state, saveCreds } = auth;
    const linkedAtLoad = !!state.creds?.me;
    const web = await fetchLatestWaWebVersion();
    const { version } = web.isLatest ? web : await fetchLatestBaileysVersion();
    const quiet = pino({ level: 'silent' });
    const s = sock = makeWASocket({
      version, logger: quiet, browser: Browsers.ubuntu('Chrome'),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet) },
      markOnlineOnConnect: false, syncFullHistory: false, getMessage: async () => undefined,
      defaultQueryTimeoutMs: 60000, connectTimeoutMs: 60000, keepAliveIntervalMs: 30000,
    });
    s.ev.on('creds.update', async () => {
      if (!linkedAtLoad && state.creds?.me) markLinkedAt(authDir);   // fresh link → warm-up clock
      await saveCreds();
    });
    s.ev.on('messages.upsert', forwarder.onUpsert);
    if (activity) s.ev.on('messages.upsert', activity.onUpsert);
    s.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (s !== sock) return;   // an old socket replaced by a panel reconnect/reset
      if (qr) { latestQR = qr; qrAt = Date.now(); log.info(`📱 QR ready — open http://<server>:${process.env.STATS_PORT}/qr and scan`); }
      if (connection === 'open') {
        latestQR = null; attempts = 0; loggedOut = false;
        log.info(`✅ CONNECTED — forward-only${warmingUp() ? ' (🐣 warm-up: forwarding paused)' : ''}`);
        forwarder.start();
        activity?.start();
        // Group ids for forwarder.json: one read per connect, written next to it.
        try {
          const groups = Object.values(await s.groupFetchAllParticipating()).map(g => ({ id: g.id, name: g.subject }));
          fs.writeFileSync(path.join(botDir, 'groups.json'), JSON.stringify(groups, null, 2));
          log.info(`👥 In ${groups.length} group(s) — list in groups.json`);
        } catch (err) { log.warn(`⚠️  group list: ${err.message}`); }
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) { loggedOut = true; log.error('❌ Logged out — reset the session from the panel and relink'); return; }
        const wait = Math.min(3000 * 2 ** attempts++, 60000);
        log.warn(`⚠️  Connection closed (${code}) — reconnecting in ${wait / 1000}s`);
        timer = setTimeout(() => connect().catch(err => log.error(`❌ reconnect: ${err.message}`)), wait);
      }
    });
  }

  function restartSocket() {
    clearTimeout(timer);
    const old = sock; sock = null;
    try { old?.end?.(undefined); } catch { /* already closed */ }
    attempts = 0;
    connect().catch(err => log.error(`❌ reconnect: ${err.message}`));
  }

  const app = express();
  const health = () => ({
    botName: process.env.BOT_NAME || path.basename(botDir), connected: !!sock?.user, loggedOut,
    warmingUp: warmingUp(), waitingForQr: !sock?.user && !!latestQR, forwarding: forwarder.stats(),
    uptime: Date.now() - started,
  });
  // Bots panel (bots.easecab.com): same /admin routes as the full bot, when PANEL_TOKEN is set.
  mountAdmin(app, {
    token: process.env.PANEL_TOKEN, forwarder, getSock, log, health,
    exit: () => stop(),
    session: {
      reconnect() {
        if (loggedOut) throw new Error('Logged out by WhatsApp — reset the session and scan a new QR');
        restartSocket();
      },
      reset() {   // old keys MOVED aside (never deleted), then a new QR comes up
        log.warn('🛠️  [admin] session reset from the panel — new QR follows');
        const backup = `${authDir}.reset-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        clearTimeout(timer);
        try { sock?.end?.(undefined); } catch { /* already closed */ }
        sock = null;
        if (fs.existsSync(authDir)) fs.renameSync(authDir, backup);
        auth = null; latestQR = null; loggedOut = false;
        restartSocket();
        return path.basename(backup);
      },
      async qr() {
        if (!latestQR || Date.now() - qrAt > 60000) return null;
        return { image: await QRCode.toDataURL(latestQR, { width: 360, margin: 2 }), at: qrAt };
      },
      async pair(number) {
        if (sock?.user) throw new Error('Already connected');
        if (!sock || !latestQR) throw new Error('Not ready yet — wait for the QR, then retry');
        let digits = String(number || '').replace(/\D/g, '');
        if (digits.length === 10) digits = `91${digits}`;
        if (digits.length < 11 || digits.length > 15) throw new Error('Enter the 10-digit number');
        return sock.requestPairingCode(digits);
      },
      endWarmup() {
        const m = path.join(authDir, 'linked-at.json');
        if (fs.existsSync(m)) fs.renameSync(m, `${m}.bak-warmup-skipped`);
        log.warn('🛠️  [admin] warm-up ended from the panel');
      },
    },
  });

  // QR + pairing code for linking without the panel, and the status JSON.
  app.get('/qr', async (_, res) => {
    if (!latestQR) return res.status(404).send('No QR — already linked, or wait a few seconds.');
    res.type('png').send(await QRCode.toBuffer(latestQR, { width: 400, margin: 2 }));
  });
  app.get('/qr.txt', async (_, res) => {   // same QR as text, for pasting into a chat/terminal
    if (!latestQR) return res.status(404).send('No QR');
    res.type('text').send(await QRCode.toString(latestQR, { type: 'utf8', margin: 1 }));
  });
  app.get('/pair', async (req, res) => {
    const digits = String(req.query.phone || '').replace(/\D/g, '');
    if (!latestQR || digits.length < 12) return res.status(400).send('Use /pair?phone=91XXXXXXXXXX while unlinked.');
    try { res.send(`Pairing code: ${await sock.requestPairingCode(digits)}`); } catch (err) { res.status(500).send(err.message); }
  });
  app.get(['/', '/health'], (_, res) => res.json(health()));
  app.listen(Number(process.env.STATS_PORT) || 3014, '0.0.0.0');

  function stop() { forwarder.stop(); activity?.stop(); sock?.end?.(); process.exit(0); }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await connect();
}
