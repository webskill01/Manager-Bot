// Ride forwarding on the manager bot's own WhatsApp session (replaces multibot + oracle-v2).
//
// Config: bots/<bot>/forwarder.json (gitignored; this repo is public). It is hot-reloaded,
// so enabled/paused/disabledTargets/alwaysOn/sources change with no restart. See
// forwarder.example.json. Secrets: FORWARDER_URL / FORWARDER_TOKEN in the bot's .env.
//
// Isolation: every entry point is wrapped. A forwarder fault is logged and counted, and
// never reaches member management or the socket. It sends via getSock() with its own pacing,
// outside the command queue.

import fs from 'fs';
import path from 'path';
import { createIntake } from './intake.js';
import { createSender, stripBranding, KNOWN_BRANDINGS } from './sender.js';
import { acceptSource, routeRide } from './route.js';

const DUP_TTL_MS = 2 * 3600e3;
const MAX_AGE_MS = 5 * 60e3;   // same gate as intake, re-checked after queueing
const DEFAULT_LIMITS = { hourly: 200, daily: 2000 };
const CITY_REPORT_MS = 24 * 3600e3;
const fingerprint = (t) => stripBranding(t).toLowerCase().replace(/\s+/g, ' ').trim();

export function createForwarder({
  botDir, log, getSock, warmingUp = () => false, env = process.env,
  intakeFactory = createIntake, sender = createSender({ log }), watch = true, now = Date.now,
}) {
  const file = path.join(botDir, 'forwarder.json');
  let cfg = null;
  let intake = null;
  let ready = false;
  const sentText = new Map();          // fingerprint → ts
  const seenCities = new Set();
  // One ride at a time per bot: a post-reconnect catch-up would otherwise fire many sends
  // into the same groups at once and race the per-group cooldown.
  // ponytail: plain promise chain, unbounded; the stale check below drains a backlog fast.
  let chain = Promise.resolve();
  const enqueue = (r) => { chain = chain.then(() => handle(r)); return chain; };
  const stats = { received: 0, matched: 0, sent: 0, skipped: {}, errors: 0, lastRideAt: null };
  const skip = (reason) => { stats.skipped[reason] = (stats.skipped[reason] || 0) + 1; };

  function load() {
    try {
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      log.warn(`[fwd] forwarder.json unreadable — keeping previous: ${err.message}`);
      return cfg;
    }
  }

  function checkBranding() {
    // The app strips only the brandings it knows, so it can only drop a forward that comes
    // back if our stamp is on its list. An unknown stamp gets past the app's 48h dedup.
    const unknown = (cfg?.brandingSuffixes || []).filter((s) => !KNOWN_BRANDINGS.includes(s));
    if (unknown.length) log.warn(`⚠️  [fwd] branding not in the fleet/app list (loop risk — add it in EaseCab bot filters): ${unknown.join(' | ')}`);
  }

  function sync() {
    const want = ready && cfg?.enabled === true;
    if (want && !intake) {
      if (!env.FORWARDER_URL || !env.FORWARDER_TOKEN) { log.warn('[fwd] enabled but FORWARDER_URL/FORWARDER_TOKEN missing in .env'); return; }
      intake = intakeFactory({ url: env.FORWARDER_URL, token: env.FORWARDER_TOKEN, log, onRide: (r) => { enqueue(r); } });
      intake.start().catch((err) => log.error(`[fwd] intake crashed: ${err.message}`));
      log.info(`🚕 [fwd] forwarding ON (${cfg.mode}, sources=${cfg.sources || 'own'})`);
    } else if (!want && intake) {
      intake.stop();
      intake = null;
      log.info('🚕 [fwd] forwarding OFF');
    }
  }

  function reload() {
    try { cfg = load(); checkBranding(); sync(); } catch (err) { log.error(`[fwd] reload: ${err.message}`); }
  }

  async function handle(ride) {
    try {
      stats.received++;
      stats.lastRideAt = now();
      for (const c of [ride.pickupCity, ride.dropCity]) if (c) seenCities.add(String(c).toLowerCase());
      const c = cfg;
      if (!c?.enabled) return skip('disabled');
      if (!acceptSource(ride, c)) return skip('source');
      const r = routeRide(ride, c);
      if (!r.targets.length) return skip(r.reason || 'noTargets');
      stats.matched++;
      if (!getSock()?.user) return skip('offline');
      if (warmingUp()) return skip('warmup');

      if (now() - Date.parse(ride.receivedAt) > MAX_AGE_MS) return skip('stale');   // NaN → keep

      const fp = fingerprint(ride.rawText);
      const t = now();
      for (const [k, at] of sentText) if (t - at > DUP_TTL_MS) sentText.delete(k);
      if (sentText.has(fp)) return skip('duplicate');
      sentText.set(fp, t);               // claimed before the 2–7s delay: concurrent copies skip

      const res = await sender.send(getSock, r.targets, ride.rawText, r.label, c.brandingSuffixes || [], c.limits || DEFAULT_LIMITS);
      if (res.reason) skip(res.reason);
      if (!res.sent) sentText.delete(fp);  // nothing went out → a later copy may still go
      stats.sent += res.sent;
    } catch (err) {
      stats.errors++;
      log.error(`[fwd] ride ${ride?.id}: ${err.message}`);
    }
  }

  function unmatchedCities() {
    const scope = cfg?.mode === 'paths'
      ? Object.keys(cfg.cityTargetGroups || {})
      : (cfg?.pipelines || []).flatMap((p) => p.cityScope);
    return [...new Set(scope)].filter((c) => c !== '*' && !seenCities.has(c.toLowerCase()));
  }

  reload();
  if (watch) {
    try { fs.watchFile(file, { interval: 1000, persistent: false }, (a, b) => { if (a.mtimeMs !== b.mtimeMs) reload(); }); }
    catch (err) { log.warn(`[fwd] cannot watch forwarder.json: ${err.message}`); }
    setTimeout(() => {
      const miss = unmatchedCities();
      if (cfg?.enabled && miss.length) log.warn(`[fwd] 24h: config cities no streamed ride matched (rename to EaseCab names?): ${miss.join(', ')}`);
    }, CITY_REPORT_MS).unref();
  }

  return {
    // Called on socket open outside warm-up; idempotent.
    start() { ready = true; sync(); },
    stop() { ready = false; sync(); if (watch) fs.unwatchFile(file); },
    reload,
    handle,
    idle: () => chain,
    unmatchedCities,
    stats: () => ({ enabled: !!cfg?.enabled, mode: cfg?.mode, sources: cfg?.sources || 'own', paused: !!cfg?.paused, stream: intake?.status() || null, ...stats }),
  };
}
