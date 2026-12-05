import fs from 'fs';
import path from 'path';
import { randomBetween, sleep, normalizePhone, withAllTag } from './globalConfig.js';

export function createTrialRemovalEngine(config, log, getSock, notify, adminLids = new Set()) {
  const stateFile = path.join(config.botDir, 'trial-state.json');
  const tc = config.trial;

  let _timeouts = [];
  let _running = false;

  // ── State helpers ─────────────────────────────────────────────────────────

  function loadState() {
    try {
      if (fs.existsSync(stateFile)) return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch (err) { log.warn(`⚠️  Trial state read failed: ${err.message}`); }
    return null;
  }

  function saveState(state) {
    try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); }
    catch (err) { log.error(`❌ Trial state save failed: ${err.message}`); }
  }

  function deleteState() {
    try { if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile); }
    catch (err) { log.warn(`⚠️  Trial state delete failed: ${err.message}`); }
  }

  function clearTimeouts() {
    for (const t of _timeouts) clearTimeout(t);
    _timeouts = [];
  }

  // ── Whitelist matching ────────────────────────────────────────────────────
  // Phone JID (91XXXXXXXXXX@s.whatsapp.net) → normalize to 10 digits → check trial.whitelist
  // LID JID (XXXXXXXXX:XX@lid)              → check numeric prefix against auto-resolved adminLids
  // Anything else                           → treat as protected (never remove)

  function isWhitelisted(jid) {
    if (jid.endsWith('@s.whatsapp.net')) {
      const digits = jid.replace('@s.whatsapp.net', '').replace(/\D/g, '');
      const phone10 = normalizePhone(digits);
      return [...(tc.whitelist || []), ...(config.allowedNumbers || [])].some(w => normalizePhone(w) === phone10);
    }
    if (jid.endsWith('@lid')) {
      const rawLid = jid.replace('@lid', '').split(':')[0];
      // Auto-resolved admin LIDs (from allowedNumbers), with config.allowedLids as manual fallback
      return adminLids.has(rawLid) ||
        (config.allowedLids || []).some(lid => String(lid).split(':')[0] === rawLid);
    }
    return true;
  }

  // Kickable participant JIDs. Baileys exposes the JID as `jid` on some builds and `id` on
  // others — read both; a participant with neither is un-identifiable and left alone.
  // LID-addressed groups report p.id as @lid with the paired phone JID on p.phoneNumber:
  // honor the phone whitelist through it, or whitelisted members get kicked by their LID.
  // Group admins, the bot itself and the bot's operators (allowedNumbers) are never kicked.
  function removableJids(participants) {
    const me = getSock()?.user || {};
    const self = [me.id, me.lid].filter(Boolean).map(j => String(j).split(/[:@]/)[0]);
    return (participants || [])
      .filter(p => {
        const id = p.jid || p.id || '';
        if (!id || p.admin || self.includes(id.split(/[:@]/)[0]) || isWhitelisted(id)) return false;
        if (p.phoneNumber && isWhitelisted(p.phoneNumber)) return false;
        return true;
      })
      .map(p => p.jid || p.id);
  }

  // ── Message sending ───────────────────────────────────────────────────────

  // Warning text tagged @all, then the image with its caption (operator, 04-12-2026: no
  // video any more). The day's first warning is pinned for 24h; pinning needs admin, a
  // failure is logged and the batch goes on.
  async function sendBatchMessages() {
    const sock = getSock();
    if (!sock?.user) throw new Error('Socket not connected');
    const groupJid = tc.groupId;

    const sent = await sock.sendMessage(groupJid, withAllTag(tc.messages.warningText));
    const today = new Date().toDateString();   // TZ=Asia/Kolkata (ecosystem)
    const st = loadState();
    if (st && st.pinnedDay !== today && sent?.key) {
      try {
        await sleep(randomBetween(2000, 4000));
        await sock.sendMessage(groupJid, { pin: sent.key, type: 1, time: 86400 });
        st.pinnedDay = today; saveState(st);
        log.info('📌 Trial warning pinned for 24h');
      } catch (err) { log.warn(`⚠️  Pin failed: ${err.message}`); }
    }
    await sleep(randomBetween(3000, 5000));

    if (tc.messages.image?.path) {
      const imageBuffer = fs.readFileSync(path.resolve(config.botDir, tc.messages.image.path));
      await sock.sendMessage(groupJid, { image: imageBuffer, caption: tc.messages.image.caption || '' });
    }
    await sleep(randomBetween(2000, 4000));
  }

  // ── Batch execution ───────────────────────────────────────────────────────

  async function runBatch(batchIndex) {
    if (_running) {
      log.warn(`⚠️  Trial batch ${batchIndex + 1} skipped — another batch still running`);
      return;
    }
    _running = true;

    try {
      const sock = getSock();
      if (!sock?.user) {
        log.warn(`⚠️  Trial batch ${batchIndex + 1} skipped — socket not connected`);
        return;
      }

      // Guard against re-firing a batch that already ran. scheduleFromState() re-arms every
      // not-done batch on each reconnect; if an earlier batch was skipped (socket down), a still
      // -pending later batch can be re-scheduled with a >0 stagger delay and fire again AFTER it
      // already completed — removing a second batch of ~10 members and breaking the anti-ban
      // pacing. The sibling removal/ghost engines have this same done-check.
      const preState = loadState();
      if (!preState?.active) {
        log.info(`⏭️  Trial batch ${batchIndex + 1} skipped — no active cycle`);
        return;
      }
      if (preState.batches[batchIndex]?.done) {
        log.info(`⏭️  Trial batch ${batchIndex + 1} already done — skipping re-fire`);
        return;
      }

      log.info(`🚀 Trial removal batch ${batchIndex + 1} starting`);

      let metadata;
      try {
        metadata = await sock.groupMetadata(tc.groupId);
      } catch (err) {
        log.error(`❌ Trial group metadata failed: ${err.message}`);
        return;
      }

      const removable = removableJids(metadata.participants);

      if (removable.length === 0) {
        log.info('✅ Trial group clear — only whitelisted members remain');
        const state = loadState();
        if (state) { state.batches[batchIndex].done = true; saveState(state); }
        await notifyCompletion(state?.totalRemoved || 0);
        clearTimeouts();
        deleteState();
        return;
      }

      try {
        await sendBatchMessages();
      } catch (err) {
        log.warn(`⚠️  Batch messages failed (continuing with removal): ${err.message}`);
      }

      // batchSize: a number, or { min, max } drawn per batch (5-7 since 04-12-2026).
      const bs = tc.batchSize;
      const batchSize = Math.min(typeof bs === 'object' ? randomBetween(bs.min, bs.max) : (bs || 10), removable.length);
      const toRemove = [...removable].sort(() => Math.random() - 0.5).slice(0, batchSize);

      let removed = 0;
      for (let i = 0; i < toRemove.length; i++) {
        const currentSock = getSock();
        if (!currentSock?.user) { log.warn('⚠️  Socket lost mid-batch — stopping'); break; }
        try {
          await currentSock.groupParticipantsUpdate(tc.groupId, [toRemove[i]], 'remove');
          removed++;
          log.info(`🚫 Trial removed: ${toRemove[i]}`);
        } catch (err) {
          log.warn(`⚠️  Remove failed ${toRemove[i]}: ${err.message}`);
        }
        if (i < toRemove.length - 1) {
          await sleep(randomBetween(config.rateLimits.groupOpGapMinMs, config.rateLimits.groupOpGapMaxMs));
        }
      }

      // Mark done only after all removals finish
      const state = loadState();
      if (state) {
        state.batches[batchIndex].done = true;
        state.totalRemoved = (state.totalRemoved || 0) + removed;
        saveState(state);
      }
      log.info(`✅ Trial batch ${batchIndex + 1} done — removed ${removed}`);

      // Check if group is fully clear after this batch
      try {
        const fresh = await getSock()?.groupMetadata(tc.groupId);
        const remaining = removableJids(fresh?.participants);
        if (remaining.length === 0) {
          log.info('✅ Trial group fully cleared');
          await notifyCompletion(state?.totalRemoved || removed);
          clearTimeouts();
          deleteState();
        }
      } catch (err) {
        log.warn(`⚠️  Post-batch check failed: ${err.message}`);
      }

      // If all today's batches are done but group still has members, auto-schedule next window
      const autoState = loadState();
      if (autoState?.active && autoState.batches.every(b => b.done)) {
        await scheduleNextDay(autoState.totalRemoved || 0);
      }

    } finally {
      _running = false;
    }
  }

  // ── Admin notification ────────────────────────────────────────────────────

  // Operator-facing only, so it goes wherever the bot talks to operators (Telegram).
  // It used to land as a WhatsApp DM on the operator's own phone: bot-initiated socket
  // traffic for a message nobody needed on WhatsApp.
  async function notifyCompletion(totalRemoved) {
    const msg = `✅ Trial removal cycle complete.\nTotal removed this cycle: ${totalRemoved} members.\nGroup is clear — ready for next round of links.`;
    try { await notify?.(msg); }
    catch (err) { log.warn(`⚠️  Completion notify failed: ${err.message}`); }
  }

  // ── Auto-continuation ─────────────────────────────────────────────────────
  // Called when all batches for the current window are done but the group still
  // has non-whitelisted members. Generates a fresh set of batches for the next
  // available 10am–10pm IST window and persists + schedules them.

  async function scheduleNextDay(accumulatedRemoved) {
    const count = randomBetween(tc.batchesPerDay?.min ?? 3, tc.batchesPerDay?.max ?? 3);
    // Always tomorrow's window. Using what was left of today's re-booked a single batch every
    // time the last one finished, which sent a "continuing" alert every ~25 min until 9 PM.
    const times = generateBatchTimes(count, { tomorrow: true });
    const state = {
      active: true,
      startedAt: new Date().toISOString(),
      batches: times.map(t => ({ scheduledAt: new Date(t).toISOString(), done: false })),
      totalRemoved: accumulatedRemoved,
    };
    saveState(state);
    scheduleFromState(state);

    const timeLabels = state.batches.map((b, i) => {
      const t = new Date(b.scheduledAt).toLocaleTimeString('en-IN', {
        hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
      });
      return `  ${i + 1}. ${t}`;
    }).join('\n');

    const msg = `🔄 Trial removal continuing — ${times.length} batches scheduled:\n${timeLabels}`;
    try { await notify?.(msg); }
    catch (err) { log.warn(`⚠️  Next-day notify failed: ${err.message}`); }
    log.info(`🔄 Trial removal auto-scheduled for next window — ${times.length} batches`);
  }

  // ── Scheduling ────────────────────────────────────────────────────────────

  function scheduleFromState(state) {
    clearTimeouts();
    const now = Date.now();
    let overdueCount = 0;

    for (let i = 0; i < state.batches.length; i++) {
      if (state.batches[i].done) continue;

      const scheduledAt = new Date(state.batches[i].scheduledAt).getTime();
      const delay = Math.max(0, scheduledAt - now);

      // Overdue batches staggered 5 min apart so they don't overlap
      let effectiveDelay;
      if (delay === 0) {
        effectiveDelay = overdueCount * 5 * 60 * 1000;
        overdueCount++;
        log.info(`⚡ Trial batch ${i + 1} overdue — running in ${Math.round(effectiveDelay / 60000)}min`);
      } else {
        effectiveDelay = delay;
        const timeStr = new Date(scheduledAt).toLocaleTimeString('en-IN', {
          hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
        });
        log.info(`⏰ Trial batch ${i + 1} scheduled at ${timeStr}`);
      }

      const t = setTimeout(() => runBatch(i), effectiveDelay);
      _timeouts.push(t);
    }
  }

  function generateBatchTimes(count, { tomorrow = false } = {}) {
    const IST_OFFSET_MS  = 5.5 * 60 * 60 * 1000;   // UTC+5:30
    const WINDOW_START_H = 9 * 60 * 60 * 1000;      // 09:00 as ms since midnight
    const WINDOW_END_H   = 21 * 60 * 60 * 1000;     // 21:00 as ms since midnight
    const minGapMs       = 90 * 60 * 1000;           // ≥90 min between batches
    const minFirstMs     = 20 * 60 * 1000;           // first batch ≥ 20 min from now

    const nowMs = Date.now();
    // ms elapsed since last IST midnight (IST time of day)
    const istTimeOfDay = (nowMs + IST_OFFSET_MS) % (24 * 60 * 60 * 1000);
    // Unix ms of the most recent IST midnight
    const todayIstMidnight = nowMs - istTimeOfDay;

    let windowStart = todayIstMidnight + WINDOW_START_H;
    let windowEnd   = todayIstMidnight + WINDOW_END_H;

    // Past today's window, or the caller wants the next day — use tomorrow's window
    if (tomorrow || nowMs >= windowEnd) {
      windowStart += 24 * 60 * 60 * 1000;
      windowEnd   += 24 * 60 * 60 * 1000;
    }

    // First batch no earlier than window open or now+20min
    let earliest = Math.max(windowStart, nowMs + minFirstMs);

    // Edge: started right before end of window — push to tomorrow
    if (earliest >= windowEnd) {
      windowStart += 24 * 60 * 60 * 1000;
      windowEnd   += 24 * 60 * 60 * 1000;
      earliest = windowStart;
    }

    // One slot per batch, spread evenly across what is left of the window, with the time
    // jittered inside its own slot.
    //
    // The old shape was a random walk from the window's open: batch 1 was drawn uniformly
    // across everything up to windowEnd − (count−1) × 90min, so on most days the FIRST batch
    // of the cycle landed in the afternoon and the morning went unused — then the min-gap
    // walk crowded the rest into the evening. Slots pin batch 1 to the first ~2 hours and
    // still leave every time random within its own slot.
    //
    // Jitter is the middle half of the slot, so two neighbours cannot meet at a slot boundary
    // and lose the spacing the anti-ban pacing depends on. minGapMs stays as the hard floor.
    const slot = Math.max(0, windowEnd - earliest) / count;
    const times = [];
    let prev = -Infinity;
    for (let i = 0; i < count; i++) {
      const t = Math.max(earliest + (i + 0.25 + Math.random() * 0.5) * slot, prev + minGapMs);
      // The floor can push the tail past the window on a cycle started late in the day. Drop
      // those rather than spill: a removal blast at 1 AM is the thing this window exists to
      // prevent, and scheduleNextDay picks the remainder up tomorrow.
      if (t >= windowEnd) break;
      times.push(t);
      prev = t;
    }
    return times;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  function start() {
    if (!tc?.groupId) return '❌ trial.groupId not set in config.json.';

    const existing = loadState();
    if (existing?.active) {
      return '⚠️ Removal cycle already running. Send "stop removal" to cancel first.';
    }

    const count = randomBetween(tc.batchesPerDay?.min ?? 3, tc.batchesPerDay?.max ?? 3);
    const times = generateBatchTimes(count);
    const state = {
      active: true,
      startedAt: new Date().toISOString(),
      batches: times.map(t => ({ scheduledAt: new Date(t).toISOString(), done: false })),
      totalRemoved: 0,
    };

    saveState(state);
    scheduleFromState(state);

    const timeLabels = state.batches.map((b, i) => {
      const d = new Date(b.scheduledAt);
      const t = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
      return `  ${i + 1}. ${t}`;
    }).join('\n');

    return `✅ Trial removal started — ${times.length} batches today:\n${timeLabels}\n\nEach batch sends the warning (@all, first one pinned 24h) + image, then removes ${typeof tc.batchSize === 'object' ? `${tc.batchSize.min}-${tc.batchSize.max}` : tc.batchSize || 10} random members.\nSend "stop removal" to cancel.`;
  }

  function stopCommand() {
    const state = loadState();
    if (!state?.active) return '❌ No active removal cycle running.';
    clearTimeouts();
    deleteState();
    log.info('🛑 Trial removal stopped by command');
    return '🛑 Trial removal stopped. State cleared.';
  }

  // Called on every connection.open — idempotent, reschedules from state file
  function resume() {
    const state = loadState();
    if (!state?.active) return;
    const pending = state.batches.filter(b => !b.done).length;
    if (pending === 0) { deleteState(); return; }
    log.info(`🔄 Resuming trial removal — ${pending} batch(es) pending`);
    scheduleFromState(state);
  }

  return { start, stopCommand, resume };
}
