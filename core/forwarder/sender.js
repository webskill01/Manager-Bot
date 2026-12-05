// Ride sender, ported from whatsapp-taxi-bot-multibot core/router.js with the same timings,
// plus oracle-v2's later fix (wait out the per-group cooldown instead of dropping the ride).
// Sends on the bot's live socket via getSock(), with its own pacing. It deliberately does
// not use the command queue, so kick/approve never wait behind ride delays.

// Fleet-wide stamps (multibot/oracle GLOBAL_CONFIG.knownBrandings = the app's 21 seeds in
// EaseCab packages/shared/constants/botFilters.js KNOWN_BRANDINGS). Stripped before ours
// is appended so stamps never stack.
// TODO: once EaseCab exposes its live branding list (bot_filter_entries 'branding'), check
// against that instead of this copy.
export const KNOWN_BRANDINGS = Object.freeze([
  '- 🚨 Forwarded Duty 🚨', '- 📢 Forward Duty 📢', '- 🚨 Forwarded ਡਿਊਟੀ 🚨',
  '- 📢 Duty Forwarded 📢', '- 📢 Forwarded ਡਿਊਟੀ 📢', '- 🚨 Duty Forwarded 🚨', // nitin extras 02-12-2026
  '- 🚕 Forwarded Duty 🚕', '- 🚕 Duty Forwarded 🚕', '- 🚕 Forwarded ਡਿਊਟੀ 🚕',
  '- 🔔 Forwarded Duty 🔔', '- 🔔 Duty Forwarded 🔔', '- 🔔 Forwarded ਡਿਊਟੀ 🔔',
  '- 🚗 Forwarded Duty 🚗', '- 🚗 Duty Forwarded 🚗', '- 🚗 Forwarded ਡਿਊਟੀ 🚗',
  '- ⭐ Forwarded Duty ⭐', '- ⭐ Duty Forwarded ⭐', '- ⭐ Forwarded ਡਿਊਟੀ ⭐',
  '- 📍 Forwarded Duty 📍', '- 📍 Duty Forwarded 📍', '- 📍 Forwarded ਡਿਊਟੀ 📍',
  '- 🚙 Forwarded Duty 🚙', '- 🚙 Duty Forwarded 🚙', '- 🚙 Forwarded ਡਿਊਟੀ 🚙',
  // bot-myduty (02-12-2026). Must also be in EaseCab admin → Bot filters → branding.
  '- 🚕 *MyDuty* 🚕', '- 📲 _via MyDuty_', '- 🔔 *MyDuty* · Forwarded Duty 🔔',
  '- 🚖 _MyDuty Forward_ 🚖', '- `MyDuty` 🚗', '- 📍 *MyDuty* Duty Alert 📍',
  '- ⭐ _Shared by MyDuty_ ⭐', '- 🚙 *MyDuty* ਡਿਊਟੀ 🚙',
]);

export function stripBranding(text, variants = KNOWN_BRANDINGS) {
  let base = String(text || '').replace(/\s+$/, '');
  for (let peeled = true; peeled;) {
    peeled = false;
    for (const v of variants) {
      if (v && base.endsWith(v)) { base = base.slice(0, -v.length).replace(/\s+$/, ''); peeled = true; }
    }
  }
  return base;
}

export function applyBranding(text, own = [], random = Math.random) {
  const base = stripBranding(text, [...new Set([...own, ...KNOWN_BRANDINGS])]);
  if (!own.length) return base;
  return `${base}\n\n${own[Math.floor(random() * own.length)]}`;
}

// Pace = daily/24 per hour; up to PACE_BURST unused rides are saved in quiet hours (night) for
// busy ones. Was a 20-ride bucket refilled at (daily-20)/24h: the night's share was thrown away
// and busy days stopped near 860/1200 (03-12-2026). The hourly and 24h caps still bind.
const PACE_BURST = 400;

const DEFAULTS = {
  limits: { hourly: 100, daily: 1200 },   // per bot, per ride
  processingDelay: [2000, 7000],
  typing: { perChar: 4, min: 1000, max: 1800 },
  gap: { min: 800, max: 1500, weight: 0.65 },
  pause: { chance: 0.15, min: 1500, max: 3000 },
  cooldownMs: 1000,
  timeoutMs: 15000,
  breaker: { maxFailures: 10, breakMs: 60000 },
};

export function createSender({
  log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = Math.random, now = Date.now, ...opts
} = {}) {
  const c = { ...DEFAULTS, ...opts };
  const sent = { hourly: [], daily: [] };
  const pace = { tokens: 20, at: now() };   // small start: a restart also forgets the 24h count
  let capWarnAt = -Infinity;
  let lastSentAt = null;   // panel: "last ride" used to mean last RECEIVED, which kept ticking at the cap
  const lastSend = new Map();
  const perTarget = new Map();   // jid → messages sent since start (panel stats)
  const breaker = { failures: 0, open: false };
  const between = (min, max) => Math.floor(random() * (max - min + 1)) + min;

  function rateLimited(limits) {
    const t = now();
    sent.hourly = sent.hourly.filter((x) => t - x < 3_600_000);
    sent.daily = sent.daily.filter((x) => t - x < 86_400_000);
    if (sent.hourly.length >= limits.hourly || sent.daily.length >= limits.daily) return 'rateLimit';
    const burst = Math.max(1, Math.min(PACE_BURST, limits.daily - 1));
    pace.tokens = Math.min(burst, pace.tokens + (t - pace.at) * limits.daily / 86_400_000);
    pace.at = t;
    if (pace.tokens < 1) return 'pace';
    pace.tokens--;
    sent.hourly.push(t); sent.daily.push(t);
    return null;
  }

  function fail() {
    breaker.failures++;
    if (breaker.failures >= c.breaker.maxFailures && !breaker.open) {
      breaker.open = true;
      log.error(`🔴 [fwd] circuit breaker OPEN — pausing ${c.breaker.breakMs / 1000}s`);
      setTimeout(() => { breaker.open = false; breaker.failures = 0; log.info('🟢 [fwd] circuit breaker reset'); }, c.breaker.breakMs).unref?.();
    }
  }

  function gapMs() {
    if (random() < c.pause.chance) return between(c.pause.min, c.pause.max);
    const { min, max, weight } = c.gap, range = max - min;
    return random() < weight
      ? Math.floor(min + random() * range * weight)
      : Math.floor(min + range * weight + random() * range * (1 - weight));
  }

  async function sendOnce(getSock, jid, text) {
    const sock = getSock();
    if (!sock?.user) throw new Error('socket not connected');
    let timer;
    try {
      await Promise.race([
        sock.sendMessage(jid, { text }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Timeout')), c.timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  // Fisher-Yates
  function shuffle(a) {
    const s = [...a];
    for (let i = s.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [s[i], s[j]] = [s[j], s[i]]; }
    return s;
  }

  // → { sent, total, reason? }. Never throws.
  // limits: per bot from forwarder.json (oracle-imported bots keep 100/h, 2400/day).
  async function send(getSock, targets, rawText, label, brandingSuffixes = [], limits = c.limits) {
    if (breaker.open) return { sent: 0, total: targets.length, reason: 'breaker' };
    const limited = rateLimited(limits);
    if (limited === 'rateLimit' && now() - capWarnAt > 3_600_000 && (capWarnAt = now())) log.warn(`⚠️  [fwd] rate limit hit (${limits.hourly}/h, ${limits.daily}/day)`);
    if (limited) return { sent: 0, total: targets.length, reason: limited };   // 'pace' is routine: no log

    await sleep(between(...c.processingDelay));
    const text = applyBranding(rawText, brandingSuffixes, random);
    const order = shuffle(targets);

    const wait = Math.max(0, ...order.map((id) => c.cooldownMs - (now() - (lastSend.get(id) || -Infinity))));
    if (wait > 0) await sleep(wait);

    let ok = 0;
    for (let i = 0; i < order.length; i++) {
      if (breaker.open) { log.warn('🔴 [fwd] breaker opened mid-send — stopping'); break; }
      const jid = order[i];
      if (i === 0) {
        try { await getSock()?.sendPresenceUpdate?.('composing', jid); } catch {}
        await sleep(Math.min(Math.max(text.length * c.typing.perChar, c.typing.min), c.typing.max));
      } else {
        await sleep(gapMs());
      }
      lastSend.set(jid, now());
      try {
        try {
          await sendOnce(getSock, jid, text);
        } catch (err) {
          if (err.message !== 'Timeout') throw err;
          await sleep(1000);
          await sendOnce(getSock, jid, text);   // single retry on timeout
        }
        ok++;
        perTarget.set(jid, (perTarget.get(jid) || 0) + 1);
        if (breaker.failures > 0) breaker.failures--;
      } catch (err) {
        log.error(`❌ [fwd] ${label} → ${jid.slice(0, 18)}… ${err.message}`);
        fail();
        lastSend.delete(jid);
      }
    }
    if (ok) lastSentAt = now();
    log.info(`📤 [fwd] ${label}: ${ok}/${order.length}`);
    return { sent: ok, total: order.length };
  }

  // Rides counted against the limits: last hour, last 24h, and 24 hourly buckets (oldest
  // first) for the panel. ponytail: in memory, so it resets on restart like the limits do.
  function usage() {
    const t = now();
    const day = sent.daily.filter((x) => t - x < 86_400_000);
    const byHour = Array(24).fill(0);
    for (const x of day) byHour[23 - Math.floor((t - x) / 3_600_000)]++;
    // The 24h limit is a rolling window: at the cap a ride still goes out each time one from
    // 24h ago ages off. byHour[0] is the hour that ages off next, so it is the next hour's room.
    return { hour: day.filter((x) => t - x < 3_600_000).length, day: day.length, byHour, rollOff: byHour[0], lastSentAt, perTarget: Object.fromEntries(perTarget) };
  }

  return { send, breaker, usage };
}
