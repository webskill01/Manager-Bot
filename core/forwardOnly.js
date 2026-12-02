// Forward-only bot (bot-myduty): one WhatsApp session + the ride forwarder. No sheet, no
// Telegram, no member engines, no scheduled jobs. Config: bots/<bot>/forwarder.json and
// FORWARDER_URL / FORWARDER_TOKEN / STATS_PORT in its .env.
// ponytail: no group ops yet; switch the bot to core/index.js (tracker profile) when it needs them.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {
  makeWASocket, DisconnectReason, useMultiFileAuthState, makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { createForwarder } from './forwarder/index.js';
import { markLinkedAt, inWarmup } from './warmup.js';

export async function startForwardOnly({ botDir, authDir, log, warmupHours = 72 }) {
  let sock = null, latestQR = null, attempts = 0;
  const getSock = () => sock;
  const warmingUp = () => inWarmup(authDir, warmupHours);
  const forwarder = createForwarder({ botDir, log, getSock, warmingUp });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const linkedAtLoad = !!state.creds?.me;

  async function connect() {
    const web = await fetchLatestWaWebVersion();
    const { version } = web.isLatest ? web : await fetchLatestBaileysVersion();
    const quiet = pino({ level: 'silent' });
    sock = makeWASocket({
      version, logger: quiet, browser: Browsers.ubuntu('Chrome'),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet) },
      markOnlineOnConnect: false, syncFullHistory: false, getMessage: async () => undefined,
      defaultQueryTimeoutMs: 60000, connectTimeoutMs: 60000, keepAliveIntervalMs: 30000,
    });
    sock.ev.on('creds.update', async () => {
      if (!linkedAtLoad && state.creds?.me) markLinkedAt(authDir);   // fresh link → warm-up clock
      await saveCreds();
    });
    sock.ev.on('messages.upsert', forwarder.onUpsert);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) { latestQR = qr; log.info(`📱 QR ready — open http://<server>:${process.env.STATS_PORT}/qr and scan`); }
      if (connection === 'open') {
        latestQR = null; attempts = 0;
        log.info(`✅ CONNECTED — forward-only${warmingUp() ? ' (🐣 warm-up: forwarding paused)' : ''}`);
        forwarder.start();
        // Group ids for forwarder.json: one read per connect, written next to it.
        try {
          const groups = Object.values(await sock.groupFetchAllParticipating()).map(g => ({ id: g.id, name: g.subject }));
          fs.writeFileSync(path.join(botDir, 'groups.json'), JSON.stringify(groups, null, 2));
          log.info(`👥 In ${groups.length} group(s) — list in groups.json`);
        } catch (err) { log.warn(`⚠️  group list: ${err.message}`); }
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) { log.error('❌ Logged out — delete baileys_auth and relink'); return; }
        const wait = Math.min(3000 * 2 ** attempts++, 60000);
        log.warn(`⚠️  Connection closed (${code}) — reconnecting in ${wait / 1000}s`);
        setTimeout(() => connect().catch(err => log.error(`❌ reconnect: ${err.message}`)), wait);
      }
    });
  }

  // QR + pairing code for linking, forwarder stats. Same port scheme as the other bots.
  http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/qr') {
        if (!latestQR) { res.writeHead(404).end('No QR — already linked, or wait a few seconds.'); return; }
        res.writeHead(200, { 'content-type': 'image/png' }).end(await QRCode.toBuffer(latestQR, { width: 400, margin: 2 }));
      } else if (url.pathname === '/qr.txt') {   // same QR as text, for pasting into a chat/terminal
        if (!latestQR) { res.writeHead(404).end('No QR'); return; }
        res.end(await QRCode.toString(latestQR, { type: 'utf8', margin: 1 }));
      } else if (url.pathname === '/pair') {
        const digits = String(url.searchParams.get('phone') || '').replace(/\D/g, '');
        if (!latestQR || digits.length < 12) { res.writeHead(400).end('Use /pair?phone=91XXXXXXXXXX while unlinked.'); return; }
        res.end(`Pairing code: ${await sock.requestPairingCode(digits)}`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ connected: !!sock?.user, warmingUp: warmingUp(), forwarding: forwarder.stats() }));
      }
    } catch (err) { res.writeHead(500).end(err.message); }
  }).listen(Number(process.env.STATS_PORT) || 3014, '0.0.0.0');

  const stop = () => { forwarder.stop(); sock?.end?.(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await connect();
}
