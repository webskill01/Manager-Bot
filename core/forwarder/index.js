// Ride forwarding on the manager bot's own WhatsApp session (replaces multibot + oracle-v2).
//
// Config: bots/<bot>/forwarder.json (gitignored; this repo is public). It is hot-reloaded,
// so enabled/paused/disabledTargets/alwaysOn/sources change with no restart. See
// forwarder.example.json. Secrets: FORWARDER_URL / FORWARDER_TOKEN in the bot's .env.
//
// Intake: the EaseCab stream; while it is down (60s+), the bot's own WhatsApp source groups
// (fallback.js). Variety between bots: skipChance drops a random share of rides per bot, and
// jitterMs holds each ride a few seconds before it queues.
//
// Isolation: every entry point is wrapped. A forwarder fault is logged and counted, and
// never reaches member management or the socket. It sends via getSock() with its own pacing,
// outside the command queue.

import fs from 'fs';
import path from 'path';
import { createIntake } from './intake.js';
import { createSender, stripBranding, KNOWN_BRANDINGS } from './sender.js';
import { acceptSource, routeRide } from './route.js';
import { messageToRide, loadBlocked } from './fallback.js';

const DUP_TTL_MS = 2 * 3600e3;
const MAX_AGE_MS = 2 * 60e3;   // never post a ride older than 2 min (from first sighting)
const DEFAULT_LIMITS = { hourly: 100, daily: 1200 };   // per bot, counted per ride
const DEFAULT_JITTER = [0, 10000];
const FALLBACK_AFTER_MS = 60e3;           // stream disconnected this long → fallback
// Connected but empty: the app's own WhatsApp sessions can die while the API stays up. In
// 07:00–23:00 IST the feed never runs below ~70 rides/h, so 10 silent minutes = stalled.
// Nights run 7–16 rides/h, so the bar there is 30 min (a false switch only means a short
// spell of own-group forwarding; the 2h duplicate check covers the overlap).
const QUIET_DAY_MS = 10 * 60e3;
const QUIET_NIGHT_MS = 30 * 60e3;
const BUSY_HOURS_IST = [7, 23];
const istHour = (t) => new Date(t + 5.5 * 3600e3).getUTCHours();
const CITY_REPORT_MS = 24 * 3600e3;
const fingerprint = (t) => stripBranding(t).toLowerCase().replace(/\s+/g, ' ').trim();

export function createForwarder({
  botDir, log, getSock, warmingUp = () => false, env = process.env,
  intakeFactory = createIntake, sender = createSender({ log }), watch = true, now = Date.now,
  random = Math.random, schedule = (fn, ms) => setTimeout(fn, ms).unref?.(),
  blocked = loadBlocked(path.join(botDir, '..', '..', 'forwarder-blocked.json'), log),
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
  const hold = (r) => {
    const [min, max] = cfg?.jitterMs || DEFAULT_JITTER;
    schedule(() => enqueue(r), Math.floor(min + random() * (max - min)));
  };
  let streamUpAt = 0;          // last time the stream was seen connected
  let streamRideAt = 0;        // last ride the stream delivered
  let fallbackWas = false;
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
      if (!env.FORWARDER_URL || !env.FORWARDER_TOKEN) { log.warn('[fwd] FORWARDER_URL/FORWARDER_TOKEN missing in .env — WhatsApp sources only'); return; }
      intake = intakeFactory({ url: env.FORWARDER_URL, token: env.FORWARDER_TOKEN, log, onRide: (r) => { streamRideAt = now(); hold(r); } });
      streamUpAt = streamRideAt = now();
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

  function fallbackActive() {
    if (!ready || cfg?.enabled !== true) return false;
    if (intake?.status().connected) streamUpAt = now();
    const t = now(), h = istHour(t);
    const down = !intake || t - streamUpAt > FALLBACK_AFTER_MS;
    const day = h >= BUSY_HOURS_IST[0] && h < BUSY_HOURS_IST[1];
    const quiet = t - streamRideAt > (day ? QUIET_DAY_MS : QUIET_NIGHT_MS);
    const on = down || quiet;
    if (on !== fallbackWas) log.warn(on ? `🟠 [fwd] EaseCab ${down ? 'stream down' : `feed silent ${day ? 10 : 30} min`} — forwarding from own WhatsApp sources` : '🟢 [fwd] EaseCab rides flowing — WhatsApp fallback off');
    fallbackWas = on;
    return on;
  }

  // messages.upsert listener. Cheap when the stream is up: one status check per batch.
  function onUpsert({ messages } = {}) {
    try {
      if (!fallbackActive()) return;
      const ownNumber = getSock()?.user?.id || '';
      for (const msg of messages || []) {
        const r = messageToRide(msg, cfg, { blocked, ownNumber });
        if (r?.skip) skip(`fb:${r.skip}`);
        else if (r?.ride) hold(r.ride);
      }
    } catch (err) { stats.errors++; log.error(`[fwd] fallback: ${err.message}`); }
  }

  async function handle(ride) {
    try {
      stats.received++;
      stats.lastRideAt = now();
      for (const c of [ride.pickupCity, ride.dropCity]) if (c) seenCities.add(String(c).toLowerCase());
      const c = cfg;
      if (!c?.enabled) return skip('disabled');
      if (!ride.fallback && !acceptSource(ride, c)) return skip('source');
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
      // Variety: this bot sits out a random share of rides. The claim above stays, so a
      // fallback copy of the same ride from another group doesn't get a second roll.
      if (random() < (c.skipChance || 0)) return skip('variety');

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

  // Every group this bot can post to → the pipelines / paths that lead there.
  function targets() {
    const via = new Map();
    const add = (jid, label) => { if (jid) via.set(jid, [...(via.get(jid) || []), label]); };
    if (cfg?.mode === 'paths') {
      for (const j of cfg.paidCommonGroupId || []) add(j, 'paid');
      for (const [city, j] of Object.entries(cfg.cityTargetGroups || {})) add(j, city);
      add(cfg.freeCommonGroupId, 'free');
    } else {
      for (const p of cfg?.pipelines || []) for (const j of p.targetGroups || []) add(j, p.name);
    }
    return [...via].map(([jid, labels]) => ({ jid, via: labels }));
  }

  // Panel edits. Only these keys, validated, written back into forwarder.json (other keys
  // and comments kept) and applied through the normal hot-reload path.
  function update(patch = {}) {
    const known = new Set(targets().map((t) => t.jid));
    const bool = (v) => typeof v === 'boolean';
    const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    const jids = (v) => Array.isArray(v) && v.every((j) => known.has(j));
    const rules = {
      enabled: bool, paused: bool,
      sources: (v) => v === 'all' || v === 'own',
      skipChance: (v) => typeof v === 'number' && v >= 0 && v <= 0.9,
      limits: (v) => v && int(v.hourly, 1, 500) && int(v.daily, 1, 5000) && Object.keys(v).length === 2,
      jitterMs: (v) => Array.isArray(v) && v.length === 2 && int(v[0], 0, 60000) && int(v[1], v[0], 60000),
      disabledTargets: jids, alwaysOn: jids,
    };
    for (const [k, v] of Object.entries(patch)) {
      if (!rules[k]) throw new Error(`unknown setting: ${k}`);
      if (!rules[k](v)) throw new Error(`invalid ${k}`);
    }
    const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...raw, ...patch }, null, 2));
    fs.renameSync(tmp, file);
    reload();
    return settings();
  }

  const settings = () => ({
    enabled: !!cfg?.enabled, paused: !!cfg?.paused, sources: cfg?.sources || 'own', mode: cfg?.mode,
    skipChance: cfg?.skipChance || 0, limits: cfg?.limits || DEFAULT_LIMITS, jitterMs: cfg?.jitterMs || DEFAULT_JITTER,
    disabledTargets: cfg?.disabledTargets || [], alwaysOn: cfg?.alwaysOn || [],
  });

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
    onUpsert,
    idle: () => chain,
    unmatchedCities,
    targets,
    update,
    settings,
    stats: () => ({ enabled: !!cfg?.enabled, mode: cfg?.mode, sources: cfg?.sources || 'own', paused: !!cfg?.paused, skipChance: cfg?.skipChance || 0, stream: intake?.status() || null, fallback: fallbackWas, ...stats, usage: sender.usage?.() || null }),
  };
}
