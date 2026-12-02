import { normalizePhone, formatDate, todayStr, parseDate, getReferralsInBillingPeriod, clampedBillingDate, daysFromToday, overdueCohort, isTracker, pickVariant, friendlyDate } from '../globalConfig.js';
import { buildLinkBatches, renderTapLinks } from '../linkShare.js';
import { waMeLink } from '../manualGroupManager.js';
import { createLinkStore } from '../linkStore.js';
import { APP_STATUS_PENDING } from '../appFlow.js';
import { appDate, updatesFor, freshAmount } from '../appSync.js';
import { liveOnApp } from './appHandlers.js';

// The "pay on the app" message for a new add: one of messages.appPitch (varied per phone, so
// the operator never pastes the same sentence twice in a row) plus the Play Store link.
export function appPitch(config, phone) {
  const line = pickVariant(config.messages?.appPitch, phone) || 'Iste pay krke screenshot share krdo ji 🙏🏻';
  return `${line}\n${config.app?.playStoreUrl || ''}`.trim();
}

export function createMemberHandlers(store, groupManager, config, log, appSync = null) {
  // appCheck: ask the app whether a number already paid (then it joins on the app track).
  // appMode: app-only bot (groupTrack:false, e.g. abhi) — unpaid adds wait as PENDING_APP.
  // Otherwise unpaid adds are group-track members: ACTIVE, QR fee, the 12 links (old flow).
  const appCheck = !!appSync && !isTracker(config);
  const appMode = appCheck && config.groupTrack === false;
  const pitchReply = (phone) => {
    const text = appPitch(config, phone);
    return `📲 Tap to send:\n${waMeLink(phone, text)}\n\nOr copy:\n${text}`;
  };
  const inFlightAdds = new Set();
  const linkStore = createLinkStore(config, log);

  // Cache first, live fetch only as a fallback. The live path costs two WhatsApp round trips
  // per group (24 for nitin's twelve) and the operator waits through every one of them before
  // `add` answers; the cache answers instantly and is refreshed with `refreshlinks` when a
  // link actually changes. `phone` is only used by the fallback, which still filters to the
  // groups the member is missing from — the cache has no membership information, so it
  // returns every group. For an `add` that is the same set, and for `sendlinks` an extra link
  // to a group they are already in is harmless.
  async function linksFor(phone) {
    const cached = linkStore.all();
    if (cached.length > 0) return cached;
    try { return await groupManager.getInviteLinksForMissing(phone); }
    catch (err) { log.warn(`⚠️  Invite link fetch failed for ${phone}: ${err.message}`); return []; }
  }

  // app: `add Name 98… app` — paid the app price straight to us; the operator gives them the
  // month on the app by hand. Goes on the app track (APP_PAID_UNTIL) from today.
  async function handleAdd(args, { app = false } = {}) {
    if (args.length < 2) return '❌ Format: add [name] [phone]  or  add [name] [phone] [date 1-31]';

    const mutableArgs = [...args];

    // Extract optional "ref <refPhone> [prev|backdate]" suffix before any other parsing
    let referrerPhone = null;
    let isBackdate = false;
    const refIdx = mutableArgs.findIndex(a => a.toLowerCase() === 'ref');
    if (refIdx !== -1) {
      const refParts = mutableArgs.splice(refIdx); // removes 'ref' and everything after
      refParts.shift(); // drop 'ref' keyword
      isBackdate = refParts.some(p => ['prev', 'backdate'].includes(p.toLowerCase()));
      const phoneParts = refParts.filter(p => !['prev', 'backdate'].includes(p.toLowerCase()));
      if (phoneParts.length > 0) {
        const refNorm = normalizePhone(phoneParts.map(p => p.replace(/\D/g, '')).join(''));
        if (refNorm.length === 10) referrerPhone = refNorm;
      }
    }

    // Pop optional billing day (1-2 digits, 1–31) from end
    let billingDay = null;
    const maybeDate = mutableArgs[mutableArgs.length - 1];
    if (/^\d{1,2}$/.test(maybeDate) && parseInt(maybeDate) >= 1 && parseInt(maybeDate) <= 31) {
      billingDay = parseInt(mutableArgs.pop());
    }

    // Extract phone from the right: collect consecutive phone-part tokens
    // (3+ digits, or starts with + followed by digits). Stops when it hits a name token.
    // Leaves at least 1 token in mutableArgs for the name.
    const phoneParts = [];
    while (mutableArgs.length > 1) {
      const last = mutableArgs[mutableArgs.length - 1];
      if (/^\+\d+$/.test(last) || /^\d{3,}$/.test(last)) {
        phoneParts.unshift(last.replace(/\D/g, ''));
        mutableArgs.pop();
      } else {
        break;
      }
    }

    if (phoneParts.length === 0) return '❌ Format: add [name] [phone]  or  add [name] [phone] [date 1-31]';

    const phone = normalizePhone(phoneParts.join(''));
    if (phone.length !== 10) return '❌ Invalid number. Format: add Name 98551XXXXX';
    const name = mutableArgs.join(' ').trim();
    if (name.length < 2) return '❌ Name too short. Format: add Name 98551XXXXX';

    if (inFlightAdds.has(phone)) {
      return `⏳ Add for ${phone} already in progress — wait for it to finish.`;
    }

    const existing = store.findByPhone(phone);
    if (existing && existing.status === 'ACTIVE') {
      return appMode || existing.appPaidUntil
        ? `⚠️ ${existing.name} (${phone}) already ACTIVE. Renewals come from the app — check: platform ${phone}`
        : `⚠️ ${existing.name} (${phone}) already ACTIVE. Use 'renewed' to update billing.`;
    }
    if (existing && existing.status === APP_STATUS_PENDING) {
      return `🕐 ${existing.name} (${phone}) is already waiting for their app payment.\n\n${pitchReply(phone)}\n\nAlready paid? sendlinks ${phone}`;
    }
    // Tracker duplicates: someone mid-funnel must not be re-added as a fresh NEW join,
    // which would reset their join date and hide them from the call list for a month.
    if (existing && ['NEW', 'CALLED'].includes(existing.status)) {
      const label = existing.status === 'NEW' ? 'already in the group, waiting for their call' : 'already called';
      return `⚠️ ${existing.name} (${phone}) is ${label} (${existing.status}).\nSee: pending  ·  status ${phone}`;
    }
    if (existing && existing.status === 'MOVED') {
      return `⚠️ ${existing.name} (${phone}) already MOVED to the app.`;
    }
    if (existing && existing.status === 'REMOVED') {
      return `⚠️ ${existing.name} (${phone}) was previously removed. Use: rejoin ${phone}`;
    }

    inFlightAdds.add(phone);
    try {
      const now = new Date();
      const day = billingDay ?? now.getDate();
      const billingDate = formatDate(clampedBillingDate(now.getFullYear(), now.getMonth() + 1, day));

      // Compute refCreditDate before add if backdating — pins referral to referrer's PREVIOUS billing window
      let refCreditDate = '';
      if (referrerPhone && isBackdate) {
        const ref = store.findByPhone(referrerPhone);
        if (ref) {
          const billing = parseDate(ref.billingDate);
          if (billing) {
            // billingDate - 1 month - 1 day → falls in [billingDate-2m, billingDate-1m), i.e. previous period
            refCreditDate = formatDate(new Date(billing.getFullYear(), billing.getMonth() - 1, billing.getDate() - 1));
          }
        }
      }

      // Paid first, added after (the payment ping told you): straight to ACTIVE, billing = the
      // app plan's end, links in the reply. App unreachable → falls back to PENDING_APP, and
      // the next poll activates them anyway.
      let paid = null;
      if (appCheck) {
        try { const row = await appSync.lookup(phone); if (liveOnApp(row)) paid = row; }
        catch (err) { log.warn(`⚠️  add: app check failed for ${phone} — ${err.message}; adding as pending`); }
      }
      const until = paid ? appDate(paid.expiresAt) : app ? billingDate : '';

      await store.add({
        name,
        phone,
        joinDate: todayStr(),
        billingDate: until || billingDate,
        // App era: no money changes hands at the bot; the app sync fills paidLast on payment.
        // `app` wins over a live plan: they paid us and got the month from the admin.
        paidLast: app ? (config.app?.price ?? 149) : paid ? freshAmount(paid) : appMode ? 0 : config.joining.fee,
        reference: referrerPhone || '',
        ...(app ? { refLog: 'direct app' } : {}),
        refCreditDate,
        // Tracker bots start everyone at NEW — the head of the call funnel.
        ...(isTracker(config) ? { status: 'NEW' } : (paid || app) ? { appPaidUntil: until } : appMode ? { status: APP_STATUS_PENDING } : {}),
      });

      // Build referrer note (computed after add so store cache includes new member)
      let refNote = '';
      if (referrerPhone) {
        const referrer = store.findByPhone(referrerPhone);
        if (referrer) {
          // Append backdate audit log to referrer
          if (isBackdate && refCreditDate) {
            const billingObj = parseDate(referrer.billingDate);
            const periodStart = billingObj
              ? formatDate(new Date(billingObj.getFullYear(), billingObj.getMonth() - 2, billingObj.getDate()))
              : '?';
            const periodEnd = billingObj
              ? formatDate(new Date(billingObj.getFullYear(), billingObj.getMonth() - 1, billingObj.getDate()))
              : '?';
            const logEntry = `${name} (joined ${todayStr()}) backdated to ${periodStart}–${periodEnd} on ${todayStr()}`;
            const newLog = referrer.refLog ? `${referrer.refLog} | ${logEntry}` : logEntry;
            await store.update(referrerPhone, { refLog: newLog });
          }
          const refs = getReferralsInBillingPeriod(referrerPhone, referrer.billingDate, store.getAll()).length;
          const refTag = refs >= 2 ? `🎁 ${refs} refs this month — free renewal`
            : refs === 1 ? `★ 1 ref this month — ₹${config.renewal.referralAmount}` : '0 refs';
          const backdateNote = refCreditDate ? ' ⏪ backdated' : '';
          refNote = `\n👥 Referrer: ${referrer.name} — ${refTag}${backdateNote}`;
        } else {
          refNote = `\n⚠️ Referrer ${referrerPhone} not found in sheet.`;
        }
      }

      if (paid && !app) {
        return `✅ ${name} added — already paid on the app, active till ${friendlyDate(until)}.${refNote}\n\n${await linksReply(phone)}`;
      }
      if (app) {
        const appLink = config.appGroupLink ? `\n\n📲 App group: ${config.appGroupLink}` : '';
        return `✅ ${name} added (app) — ₹${config.app?.price ?? 149} paid to us, till ${friendlyDate(until)}.\n` +
          `👉 Give them the month on the app till ${until}.${refNote}\n\n${await linksReply(phone)}${appLink}`;
      }
      // No links until they pay: the app sync pings with the links the moment it sees it.
      if (appMode) {
        return `🕐 ${name} added — waiting for their app payment. Links go out once they pay.${refNote}\n\n` +
          `${pitchReply(phone)}\n\nAlready paid? sendlinks ${phone}`;
      }

      const links = await linksFor(phone);

      const welcome = config.welcomeMessage
        ? config.welcomeMessage.replace(/\{name\}/g, name)
        : null;
      const batchSize = config.linkBatchSize ?? 6;
      const batches = buildLinkBatches({ links, batchSize, welcome });

      const head = `✅ ${name} added to sheet.\n📅 Billing: ${billingDate}${refNote}`;
      const next = `\n\nWhen they join, use:\napprove  (approves all pending across all groups)`;

      // Branch on LINKS, not batches: with no links but a welcome configured, batches is
      // still length 1 (the welcome alone), and saying "Send them the links" over a message
      // containing none would be a quiet lie of the kind this codebase refuses elsewhere.
      if (links.length === 0) {
        const warn = `⚠️ No invite links available — share them from your own phone.`;
        return batches.length === 0
          ? `${head}\n\n${warn}${next}`
          : `${head}\n\n${warn}\n\n📲 Welcome message, ready to send:\n` +
            `${waMeLink(phone, batches[0])}${next}`;
      }

      // The bot deliberately sends NOTHING here. It used to fire 12 link messages plus a
      // welcome at a fixed 1,200 ms interval from the linked device, and that cadence — not
      // the links — is what reads as automation. The operator taps and sends from their own
      // phone instead.
      return `${head}\n\n${renderTapLinks(phone, batches, links.length, batchSize)}${next}`;
    } finally {
      inFlightAdds.delete(phone);
    }
  }

  async function handleSilentAdd(args) {
    if (args.length < 2) return '❌ Format: addsilent [Name] [phone]  or  addsilent [Name] [phone] [day 1-31]';

    const mutableArgs = [...args];

    // Pop optional billing day (1-2 digits, 1–31) from end
    let billingDay = null;
    const maybeDate = mutableArgs[mutableArgs.length - 1];
    if (/^\d{1,2}$/.test(maybeDate) && parseInt(maybeDate) >= 1 && parseInt(maybeDate) <= 31) {
      billingDay = parseInt(mutableArgs.pop());
    }

    // Extract phone from the right
    const phoneParts = [];
    while (mutableArgs.length > 1) {
      const last = mutableArgs[mutableArgs.length - 1];
      if (/^\+\d+$/.test(last) || /^\d{3,}$/.test(last)) {
        phoneParts.unshift(last.replace(/\D/g, ''));
        mutableArgs.pop();
      } else {
        break;
      }
    }

    if (phoneParts.length === 0) return '❌ Format: addsilent [Name] [phone]';
    const phone = normalizePhone(phoneParts.join(''));
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits.';
    const name = mutableArgs.join(' ').trim();
    if (name.length < 2) return '❌ Name too short.';

    if (inFlightAdds.has(phone)) return `⏳ Operation for ${phone} already in progress.`;

    const existing = store.findByPhone(phone);
    if (existing) {
      if (existing.status === 'ACTIVE') return `⚠️ ${existing.name} (${phone}) already ACTIVE.\nTo add them to all groups: rejoin ${phone}`;
      if (existing.status === 'REMOVED') return `⚠️ ${existing.name} already in sheet as REMOVED. Use: rejoin ${phone}`;
      if (existing.status === 'SKIPPED') return `⚠️ ${existing.name} already SKIPPED. Use: unskip ${phone}`;
    }

    inFlightAdds.add(phone);
    try {
      const now = new Date();
      const day = billingDay ?? now.getDate();
      const billingDate = formatDate(clampedBillingDate(now.getFullYear(), now.getMonth() + 1, day));

      await store.add({
        name,
        phone,
        joinDate: todayStr(),
        billingDate,
        // paidLast 0 → flags this as a silent/existing-member add: NOT counted as a new
        // member or join revenue in any report (summary/weekly/monthly/revenue/growth/churn).
        paidLast: 0,
        reference: '',
        ...(isTracker(config) ? { status: 'NEW' } : {}),
      });

      log.info(`📋 Silent add: ${name} (${phone}) — not counted as new member`);
      return `✅ ${name} (${phone}) added to sheet (no links sent, not counted as new member).\n📅 Billing: ${billingDate}\n\nNow use:\nrejoin ${phone}  →  adds directly to all groups`;
    } finally {
      inFlightAdds.delete(phone);
    }
  }

  async function handleKick(args) {
    if (args.length < 1) return '❌ Missing arguments. Format: kick [phone]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits: kick 98551XXXXX';

    // Works for ANY number — attempts group removal even if already REMOVED in
    // the sheet (a "ghost" can be marked REMOVED yet still physically in a group).
    const member = store.findByPhone(phone);

    const result = await groupManager.removeFromAllGroups(phone);
    if (result.blocked) return result.blocked;
    const { removed, failed, manual } = result;

    // Telegram bot: the sheet half still happens here, the group half is the operator's.
    // Mark REMOVED first so the record is right even if they do the groups later.
    if (manual) {
      if (member) {
        const wasRemoved = member.status === 'REMOVED';
        if (!wasRemoved) await store.update(phone, { status: 'REMOVED' });
        const note = wasRemoved ? ' (was already REMOVED)' : '';
        return `✅ ${member.name} marked REMOVED in sheet${note}.\n\n${manual}`;
      }
      return `ℹ️ ${phone} is not in the sheet — nothing to update.\n\n${manual}`;
    }

    if (member) {
      const wasRemoved = member.status === 'REMOVED';
      if (!wasRemoved) await store.update(phone, { status: 'REMOVED' });
      const note = wasRemoved ? ' (already REMOVED in sheet)' : '';
      let reply = `✅ Removed ${member.name} from ${removed.length}/${config.paidGroups.length} groups${note}`;
      if (failed.length > 0) reply += `\n⚠️ Failed ${failed.length} groups — sheet still marked REMOVED.`;
      return reply;
    }

    // Not in sheet — removed from groups only, no sheet update
    let reply = `✅ Removed ${phone} from ${removed.length}/${config.paidGroups.length} groups (not in sheet)`;
    if (failed.length > 0) reply += `\n⚠️ Failed ${failed.length} groups.`;
    return reply;
  }

  // Mark them REMOVED in the sheet and touch WhatsApp not at all.
  //
  // For the people who are already out of the groups. `kick` would walk all twelve groups to
  // find that out — twelve no-op calls and a minute of waiting per person — when the sheet is
  // the only thing that still says otherwise. Takes several numbers at once, because these
  // turn up in batches.
  async function handleRemove(args) {
    const phones = args.map(a => normalizePhone(a)).filter(p => p.length === 10);
    if (phones.length === 0) return '❌ Format: remove [phone] [phone2] ...';

    const done = [], already = [], missing = [];
    for (const phone of phones) {
      const member = store.findByPhone(phone);
      if (!member) { missing.push(phone); continue; }
      if (member.status === 'REMOVED') { already.push(`${member.name} (${phone})`); continue; }
      await store.update(phone, { status: 'REMOVED' });
      log.info(`🚫 Marked REMOVED in sheet (no group op): ${member.name} (${phone})`);
      done.push(`${member.name} (${phone})`);
    }

    return `✅ Marked REMOVED: ${done.length}` +
      (done.length ? `\n${done.join('\n')}` : '') +
      (already.length ? `\n\nAlready REMOVED (${already.length}):\n${already.join('\n')}` : '') +
      (missing.length ? `\n\n❌ Not in the sheet (${missing.length}): ${missing.join(', ')}` : '') +
      `\n\n_Sheet only — nobody was removed from any group._`;
  }

  async function handleSkip(args) {
    if (args.length < 2) return '❌ Missing arguments. Format: skip [phone] [reason]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits: skip 98551XXXXX reason';
    const reason = args.slice(1).join(' ');

    const member = store.findByPhone(phone);
    if (!member) return `❌ No member found for ${args[0]}. Try: find [name]`;

    // Advance billing date by one month so they aren't billed this cycle
    const currentBilling = parseDate(member.billingDate);
    let newBillingDate = member.billingDate;
    if (currentBilling) {
      const next = clampedBillingDate(currentBilling.getFullYear(), currentBilling.getMonth() + 1, currentBilling.getDate());
      newBillingDate = formatDate(next);
    }

    await store.update(phone, { status: 'SKIPPED', skipReason: reason, billingDate: newBillingDate });
    return `✅ ${member.name} marked SKIPPED — won't appear in auto-remove list.\nReason: ${reason}\n📅 Billing pushed to: ${newBillingDate}`;
  }

  async function handleDelay(args) {
    if (args.length < 1) return '❌ Format: delay [phone] [days]  (e.g. delay 98551XXXXX 1 — default 1 day)';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits: delay 98551XXXXX 1';

    const member = store.findByPhone(phone);
    if (!member) return `❌ No member found for ${args[0]}. Try: find [name]`;
    if (member.status !== 'ACTIVE') return `⚠️ ${member.name} is ${member.status} — delay only works for ACTIVE members.`;

    // Optional day count (default 1). "delay 98xxx" → tomorrow, "delay 98xxx 0" → today only.
    let days = 1;
    if (args[1] !== undefined) {
      if (!/^\d{1,2}$/.test(args[1])) return '❌ Days must be a number 0–31. Format: delay [phone] [days]';
      days = parseInt(args[1], 10);
    }
    days = Math.min(Math.max(days, 0), 31);

    const until = new Date();
    until.setHours(0, 0, 0, 0);
    until.setDate(until.getDate() + days);
    const delayUntil = formatDate(until);

    await store.update(phone, { delayUntil });

    const overdueDays = daysFromToday(member.billingDate);
    const overdueLabel = overdueDays !== null && overdueDays < 0
      ? ` (currently ${Math.abs(overdueDays)}d overdue)` : '';
    log.info(`⏸️  Delayed ${member.name} (${phone}) until ${delayUntil} [${days}d]`);
    return `⏸️ ${member.name} (${phone}) delayed until ${delayUntil}${overdueLabel}.\n` +
      `Hidden from the removal list until then — still tracked as overdue.\n` +
      `Reappears for removal after ${delayUntil} if still unpaid.`;
  }

  // Bulk `delay` — pauses the removal clock for everyone currently overdue, without
  // touching BILLING_DATE. Used after an outage so members aren't kicked for downtime
  // the bot caused. Preview by default; `delayall 7 confirm` applies (same
  // preview/confirm shape as kickghosts).
  async function handleDelayAll(args) {
    if (args.length < 1) return '❌ Format: delayall [days] [confirm]  (e.g. delayall 7 confirm)';
    if (!/^\d{1,2}$/.test(args[0])) return '❌ Days must be a number 0–31. Format: delayall [days] [confirm]';
    const days = Math.min(Math.max(parseInt(args[0], 10), 0), 31);
    const confirm = args[1]?.toLowerCase() === 'confirm';

    await store.refresh();
    const cohort = overdueCohort(store.getAll());
    if (cohort.length === 0) return '✅ Nobody is overdue right now — nothing to delay.';

    const until = new Date();
    until.setHours(0, 0, 0, 0);
    until.setDate(until.getDate() + days);
    const delayUntil = formatDate(until);

    const lines = cohort.slice(0, 15)
      .map((m, i) => `${i + 1}. ${m.name} (${m.phone}) — ${Math.abs(daysFromToday(m.billingDate))}d overdue`);
    const more = cohort.length > 15 ? `\n…and ${cohort.length - 15} more` : '';

    if (!confirm) {
      return `⏸️ DELAYALL PREVIEW — ${cohort.length} overdue member(s)\n\n${lines.join('\n')}${more}\n\n` +
        `Would delay all of them until ${delayUntil} (${days}d).\n` +
        `Billing dates are NOT changed — nobody's billing day shifts.\n\n` +
        `To apply: delayall ${days} confirm`;
    }

    // One batched write. Looping per member hits the Sheets 60-writes-per-minute cap and
    // silently leaves the tail undelayed.
    let result;
    try {
      result = await store.updateMany(cohort.map(m => m.phone), { delayUntil });
    } catch (err) {
      log.error(`❌ delayall failed: ${err.message}`);
      return `❌ Delay failed — NOBODY was delayed: ${err.message}\n\nNothing changed. Safe to retry.`;
    }

    log.info(`⏸️  delayall — ${result.updated}/${cohort.length} member(s) delayed until ${delayUntil}`);
    return `⏸️ Delayed ${result.updated} member(s) until ${delayUntil} (${days}d).\n` +
      `Billing dates unchanged — everyone still bills on their original day.\n` +
      `Hidden from final reminders and the removal list until then.` +
      (result.missing.length ? `\n\n⚠️ Not found in sheet (${result.missing.length}): ${result.missing.join(', ')}` : '');
  }

  async function handleUnskip(args) {
    if (args.length < 1) return '❌ Missing arguments. Format: unskip [phone]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits: unskip 98551XXXXX';

    const member = store.findByPhone(phone);
    if (!member) return `❌ No member found for ${args[0]}. Try: find [name]`;
    if (member.status !== 'SKIPPED') return `⚠️ ${member.name} is ${member.status}, not SKIPPED.`;

    await store.update(phone, { status: 'ACTIVE', skipReason: '' });
    return `✅ ${member.name} reverted to ACTIVE.`;
  }

  // `refreshlinks` — pull every group's current invite code and cache it. Run this once
  // after a group is reset or an invite revoked; nothing else needs to change and nothing
  // gets pushed to the server.
  async function handleRefreshLinks() {
    let result;
    const started = Date.now();
    try { result = await groupManager.getAllInviteLinks(); }
    catch (err) {
      return `❌ Cannot refresh: ${err.message}\n` +
        `Set links by hand instead: setlink [n] [url]  (see: links)`;
    }

    const { fetched, failed } = result;
    if (fetched.length === 0) return `❌ No invite codes could be fetched. Links unchanged.`;
    if (!linkStore.saveMany(fetched)) return `❌ Fetched ${fetched.length} links but could not save them.`;

    const mins = Math.round((Date.now() - started) / 1000 / 6) / 10;
    let msg = `✅ Cached ${fetched.length}/${config.paidGroups.length} invite links (${mins} min).`;
    if (failed.length > 0) {
      msg += `\n\n⚠️ ${failed.length} failed (previous link kept):\n` +
        failed.map(f => `   ${f.index}. ${linkStore.nameOf(f.groupId, f.index - 1)} — ${f.error}`).join('\n') +
        `\nFix one by hand with: setlink [n] [url]` +
        `\n⚠️ Do NOT re-run refreshlinks straight away — WhatsApp's limiter is still hot. setlink is instant and has no limit.`;
    }
    return msg;
  }

  // `setlink [n] [url]` — overwrite one cached link. The escape hatch for when the bot has
  // no socket (banned, re-linking) but the operator can still copy an invite off their phone.
  async function handleSetLink(args) {
    if (args.length < 2) return '❌ Format: setlink [group number] [invite url]   (see: links)';
    const index = Number(args[0]);
    if (!Number.isInteger(index) || index < 1 || index > config.paidGroups.length)
      return `❌ Group number must be 1-${config.paidGroups.length}. Run: links`;

    const url = args[1].trim();
    if (!/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9_-]+$/.test(url))
      return '❌ That is not a WhatsApp invite link. Expected: https://chat.whatsapp.com/XXXXXXXX';

    const saved = linkStore.set(index, url);
    if (!saved) return '❌ Could not save the link.';
    return `✅ ${index}. ${saved.groupName}\n${url}`;
  }

  // No phone: show the cached links the bot will actually send, with the numbers `setlink`
  // takes. With a phone: the old live, missing-only lookup.
  function handleCachedLinks() {
    const cached = linkStore.all();
    const missing = linkStore.missing();

    if (cached.length === 0) {
      return `⚠️ No invite links cached yet.\n` +
        `Run: refreshlinks   (fetches all ${config.paidGroups.length} from WhatsApp)\n` +
        `Or set them one at a time: setlink [n] [url]`;
    }

    const numbered = cached
      .map(l => `${config.paidGroups.indexOf(l.groupId) + 1}. ${l.groupName}\n   ${l.link}`)
      .join('\n');
    let msg = `🔗 Cached invite links (${cached.length}/${config.paidGroups.length}):\n\n${numbered}`;
    if (missing.length > 0)
      msg += `\n\n⚠️ Not cached:\n` + missing.map(g => `${g.index}. ${g.groupName}`).join('\n');
    msg += `\n\nUpdate: refreshlinks  (all)  ·  setlink [n] [url]  (one)`;
    return msg;
  }

  async function handleLinks(args) {
    if (args.length < 1) return handleCachedLinks();
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number.';

    const member = store.findByPhone(phone);
    if (!member) return `❌ No member found for ${args[0]}.`;

    const links = await groupManager.getInviteLinksForMissing(phone);

    // A socket-less bot has no invite links at all now: it cannot call groupInviteCode(),
    // and config no longer stores URLs because a stored one is stale the moment the number
    // is banned and re-linked. Say that plainly rather than printing links that don't work.
    if (groupManager.manual) {
      return `🔗 This bot has no WhatsApp connection, so it cannot fetch invite links.\n` +
        `Share the invites for ${member.name} from your own phone —` +
        ` open each group → Invite via link.`;
    }

    if (links.length === 0) return `✅ ${member.name} is in all ${config.paidGroups.length} groups.`;

    const linkLines = links.map(l => `• ${l.groupName}\n  ${l.link}`).join('\n\n');
    return `🔗 Invite links for ${member.name} (missing from ${links.length} groups):\n\n${linkLines}`;
  }

  async function handleGroupCheck(args) {
    if (args.length < 1) return '❌ Missing arguments. Format: groupcheck [phone]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number.';

    // Works for ANY number — sheet membership is not required.
    const member = store.findByPhone(phone);
    const who = member ? `${member.name} (${phone})` : `${phone} (not in sheet)`;

    const { inGroups, notInGroups } = await groupManager.checkMembership(phone);
    let reply = `📋 ${who} group membership:\n`;
    reply += `✅ In ${inGroups.length} groups:\n${inGroups.map(g => `   • ${g}`).join('\n')}`;
    if (notInGroups.length > 0) {
      reply += `\n❌ Missing from ${notInGroups.length} groups:\n${notInGroups.map(g => `   • ${g}`).join('\n')}`;
    }
    return reply;
  }

  async function handleApproveAll() {
    const result = await groupManager.approveAllPendingRequests();
    if (result.alreadyRunning) return '⏳ Approve already in progress — wait for it to finish before sending again.';

    const { approved, failed, totalApproved, totalGroups } = result;
    if (totalGroups === 0) return '✅ No pending join requests across any group.';

    let reply = `✅ Approved ${totalApproved} pending request(s) across ${approved.length} group(s):`;
    for (const { groupName, count } of approved) {
      reply += `\n   • ${groupName}: ${count} approved`;
    }
    if (failed.length > 0) {
      reply += `\n\n❌ Failed in ${failed.length} group(s):`;
      for (const { groupName, reason } of failed) {
        reply += `\n   • ${groupName}: ${reason}`;
      }
    }
    return reply;
  }

  // Pending join requests from numbers that are not ACTIVE on this sheet. Dry run lists them;
  // `rejectstrangers go` rejects them, one call per group. Members and hidden (LID) numbers stay.
  async function handleRejectStrangers(args = []) {
    await store.refresh?.();
    const member = (ph) => store.findByPhone(ph)?.status === 'ACTIVE';
    const list = (xs, f) => xs.map(f).join('\n');
    if (String(args[0] || '').toLowerCase() === 'go') {
      const { rejected, failed, totalRejected } = await groupManager.rejectAllPendingRequests((ph) => !ph || member(ph));
      if (!totalRejected && !failed.length) return '✅ No non-member requests to reject.';
      return `🧹 Rejected ${totalRejected} non-member request(s):\n${list(rejected, g => `   • ${g.groupName}: ${g.count}`)}` +
        (failed.length ? `\n\n❌ Failed in ${failed.length} group(s):\n${list(failed, g => `   • ${g.groupName}: ${g.reason}`)}` : '');
    }
    const byGroup = await groupManager.getAllPendingRequests();
    const strangers = new Set(), waiting = new Set();
    let reqs = 0, hidden = 0;
    for (const g of byGroup) for (const p of g.pending) {
      const ph = groupManager.requestPhone(p);
      if (!ph) hidden++;
      else if (member(ph)) waiting.add(ph);
      else { strangers.add(ph); reqs++; }
    }
    if (!strangers.size) return `✅ No non-member requests.${waiting.size ? ` ${waiting.size} member(s) waiting — approve.` : ''}${hidden ? ` ${hidden} hidden request(s) left alone.` : ''}`;
    return `🧹 ${strangers.size} non-member number(s) — ${reqs} request(s) across ${byGroup.length} group(s)\n` +
      `${[...strangers].join(', ')}\n\n` +
      `Kept: ${waiting.size} member(s) waiting${waiting.size ? ` (${[...waiting].join(', ')})` : ''}, ${hidden} hidden request(s)\n` +
      `👉 Reject them: rejectstrangers go`;
  }

  async function handleRejectAll() {
    const { rejected, failed, totalRejected, totalGroups } = await groupManager.rejectAllPendingRequests();

    if (totalGroups === 0) return '✅ No pending join requests to reject.';

    let reply = `🚫 Rejected ${totalRejected} pending request(s) across ${rejected.length} group(s):`;
    for (const { groupName, count } of rejected) {
      reply += `\n   • ${groupName}: ${count} rejected`;
    }
    if (failed.length > 0) {
      reply += `\n\n❌ Failed in ${failed.length} group(s):`;
      for (const { groupName, reason } of failed) {
        reply += `\n   • ${groupName}: ${reason}`;
      }
    }
    return reply;
  }

  async function handleRejoin(args) {
    if (args.length < 1) return '❌ Format: rejoin [phone]  or  rejoin [phone] [date 1-31]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Format: rejoin 98551XXXXX';

    const member = store.findByPhone(phone);
    if (!member) return `❌ ${phone} not in sheet.\n\nIf this is a previous member not tracked by bot, add them first:\naddsilent [Name] ${phone}\nThen run: rejoin ${phone}`;
    if (member.status === 'SKIPPED') return `⚠️ ${member.name} is SKIPPED. Use 'unskip ${phone}' first, then rejoin.`;
    if (member.status !== 'REMOVED' && member.status !== 'ACTIVE') return `⚠️ ${member.name} is ${member.status}. Cannot rejoin.`;

    if (inFlightAdds.has(phone)) return `⏳ Operation for ${phone} already in progress.`;

    // ACTIVE = addsilent flow (already in sheet, just needs group add — don't touch billing)
    // REMOVED = full reactivation (update sheet + group add)
    const isReactivation = member.status === 'REMOVED';

    let billingDay = null;
    if (isReactivation && args[1] && /^\d{1,2}$/.test(args[1]) && parseInt(args[1]) >= 1 && parseInt(args[1]) <= 31) {
      billingDay = parseInt(args[1]);
    }

    inFlightAdds.add(phone);
    try {
      let billingDate = member.billingDate;

      if (isReactivation) {
        const now = new Date();
        const day = billingDay ?? now.getDate();
        billingDate = formatDate(clampedBillingDate(now.getFullYear(), now.getMonth() + 1, day));
        await store.update(phone, {
          status: 'ACTIVE',
          billingDate,
          joinDate: todayStr(),
          paidLast: config.joining.fee,
          skipReason: '',
        });
      }
      log.info(`♻️  Reactivating ${member.name} (${phone}) in sheet [${isReactivation ? 'reactivation' : 'addsilent flow'}]`);

      let reply = isReactivation
        ? `✅ ${member.name} reactivated in sheet.\n📅 Billing: ${billingDate}`
        : `✅ ${member.name} sheet updated.\n📅 Billing: ${billingDate}`;

      reply += `\n\n👆 Now manually add ${member.name} (${phone}) to all groups from your WhatsApp.`;

      return reply;
    } finally {
      inFlightAdds.delete(phone);
    }
  }

  // App era: links only for someone the app says is paid, unless the operator says `force`.
  // Paying turns a PENDING_APP (or REMOVED) row ACTIVE right here, without waiting for the poll.
  async function handleSendLinks(args) {
    const force = args.some(a => a.toLowerCase() === 'force');
    const rest = args.filter(a => a.toLowerCase() !== 'force');
    if (rest.length < 1) return '❌ Format: sendlinks [phone]  (add "force" to skip the app check)';
    const phone = normalizePhone(rest.join(''));
    if (phone.length !== 10) return '❌ Invalid number.';
    if (!appSync || force) return linksReply(phone);

    let row;
    try { row = await appSync.lookup(phone); }
    catch (err) { return `❌ Could not reach the app: ${err.message}\nSend anyway: sendlinks ${phone} force`; }
    if (!liveOnApp(row)) {
      if (!appMode) return linksReply(phone);   // group-track bot: links for anyone, as before
      return `🚫 ${phone} has not paid on the app${row?.expiresAt ? ` (plan ended ${friendlyDate(appDate(row.expiresAt))})` : ''}.\n\n` +
        `${pitchReply(phone)}\n\nSend anyway: sendlinks ${phone} force`;
    }
    const member = store.findByPhone(phone);
    if (member && [APP_STATUS_PENDING, 'REMOVED'].includes(member.status)) {
      await store.update(phone, updatesFor({ member, until: appDate(row.expiresAt), amount: freshAmount(row) }, 'activate'));
    }
    return linksReply(phone);
  }

  async function linksReply(phone) {
    // Works for ANY number — sheet membership is not required (e.g. fresh prospects).
    const member = store.findByPhone(phone);

    const links = await linksFor(phone);

    const welcome = config.welcomeMessage
      ? config.welcomeMessage.replace(/\{name\}/g, member?.name || 'ji')
      : null;
    const batchSize = config.linkBatchSize ?? 6;
    const batches = buildLinkBatches({ links, batchSize, welcome });
    const who = member ? `${member.name} (${phone})` : phone;

    // Same honesty rule as handleAdd: no links means say so, even when a welcome exists.
    if (links.length === 0) {
      const warn = `⚠️ No invite links for ${who} — either they are already in every group,` +
        ` or this bot has no WhatsApp connection, in which case share them from your own phone.`;
      return batches.length === 0 ? warn
        : `${warn}\n\n📲 Welcome message, ready to send:\n${waMeLink(phone, batches[0])}`;
    }

    const note = member ? '' : `\nℹ️ ${phone} is not in the sheet.`;
    return `🔗 Links + welcome for ${who}${note}\n\n` +
      `${renderTapLinks(phone, batches, links.length, batchSize)}\n\n` +
      `When they join, use:\napprove  (approves all pending across all groups)`;
  }

  async function handleRef(parts) {
    // parts: [memberPhone, 'ref', ...referrerPhoneParts, optionally 'prev'/'backdate']
    if (parts.length < 3) return '❌ Format: [phone] ref [refPhone]  Example: 9876543210 ref 6284001093';
    const phone = normalizePhone(parts[0]);
    if (phone.length !== 10) return '❌ Invalid member phone.';

    const afterRef = parts.slice(2);
    const isBackdate = afterRef.some(p => ['prev', 'backdate'].includes(p.toLowerCase()));
    const refNorm = normalizePhone(
      afterRef.filter(p => !['prev', 'backdate'].includes(p.toLowerCase()))
        .map(p => p.replace(/\D/g, '')).join('')
    );
    if (refNorm.length !== 10) return '❌ Invalid referrer phone.';
    if (phone === refNorm) return '❌ Cannot set yourself as your own referrer.';

    const member = store.findByPhone(phone);
    if (!member) return `❌ No member found for ${parts[0]}. Try: find [name]`;

    const referrer = store.findByPhone(refNorm);
    let warning = referrer ? '' : `\n⚠️ Referrer ${refNorm} not found in sheet — reference recorded anyway.`;

    // Compute refCreditDate: pin to previous billing period (billingDate - 1 month - 1 day)
    // This ensures the ref falls in [billingDate-2m, billingDate-1m), NOT the current window
    let refCreditDate = '';
    let backdateNote = '';
    if (isBackdate && referrer) {
      const billing = parseDate(referrer.billingDate);
      if (billing) {
        refCreditDate = formatDate(new Date(billing.getFullYear(), billing.getMonth() - 1, billing.getDate() - 1));
        const periodStart = formatDate(new Date(billing.getFullYear(), billing.getMonth() - 2, billing.getDate()));
        const periodEnd   = formatDate(new Date(billing.getFullYear(), billing.getMonth() - 1, billing.getDate()));
        backdateNote = `\n⏪ Backdated to ${periodStart}–${periodEnd} window`;
      }
    }

    await store.update(phone, { reference: refNorm, ...(refCreditDate ? { refCreditDate } : {}) });

    // Append audit log to referrer
    if (isBackdate && referrer && refCreditDate) {
      const billing = parseDate(referrer.billingDate);
      const periodStart = billing
        ? formatDate(new Date(billing.getFullYear(), billing.getMonth() - 2, billing.getDate()))
        : '?';
      const periodEnd = billing
        ? formatDate(new Date(billing.getFullYear(), billing.getMonth() - 1, billing.getDate()))
        : '?';
      const logEntry = `${member.name} (joined ${member.joinDate}) backdated to ${periodStart}–${periodEnd} on ${todayStr()}`;
      const newLog = referrer.refLog ? `${referrer.refLog} | ${logEntry}` : logEntry;
      await store.update(refNorm, { refLog: newLog });
    }

    if (referrer) {
      const refs = getReferralsInBillingPeriod(refNorm, referrer.billingDate, store.getAll()).length;
      const refTag = refs >= 2 ? `🎁 ${refs} refs this month — free renewal`
        : refs === 1 ? `★ 1 ref this month — ₹${config.renewal.referralAmount}` : '0 refs this month';
      return `✅ ${member.name}'s referrer set to ${referrer.name} (${refNorm})\n${referrer.name}: ${refTag}${backdateNote}`;
    }

    return `✅ ${member.name}'s referrer set to ${refNorm}${warning}`;
  }

  function handleRefs(args) {
    if (args.length < 1) return '❌ Format: refs [phone]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number.';

    const member = store.findByPhone(phone);
    if (!member) return `❌ No member found for ${args[0]}. Try: find [name]`;

    const all = store.getAll();
    const currentRefs = getReferralsInBillingPeriod(phone, member.billingDate, all);
    const allTimeRefs = all.filter(m => m.reference && normalizePhone(m.reference) === phone);

    const billingObj = parseDate(member.billingDate);
    let periodStart = '?';
    if (billingObj) {
      const d = new Date(billingObj);
      d.setMonth(d.getMonth() - 1);
      periodStart = formatDate(d);
    }

    let msg = `📊 Refs for ${member.name} (${phone})\n`;
    msg += `Billing period (${periodStart} → ${member.billingDate}):\n`;
    if (currentRefs.length > 0) {
      msg += currentRefs.map(m => {
        const tag = m.refCreditDate ? ' ⏪ backdated' : '';
        return `  • ${m.name}  ${m.phone}  Joined ${m.joinDate}${tag}`;
      }).join('\n') + '\n';
    }
    const countLine = currentRefs.length === 0
      ? `  Count: 0`
      : currentRefs.length >= 2
        ? `  Count: ${currentRefs.length} → 🎉 Free renewal on ${member.billingDate}`
        : `  Count: 1 → 💰 ₹${config.renewal.referralAmount} on ${member.billingDate}`;
    msg += `${countLine}\n`;

    msg += `\nAll-time (${allTimeRefs.length} total):`;
    if (allTimeRefs.length > 0) {
      const sorted = [...allTimeRefs].sort((a, b) => {
        const da = parseDate(a.joinDate), db = parseDate(b.joinDate);
        return (db ? db.getTime() : 0) - (da ? da.getTime() : 0);
      });
      msg += '\n' + sorted.slice(0, 10).map(m => `  • ${m.name}  ${m.phone}  ${m.joinDate}`).join('\n');
      if (allTimeRefs.length > 10) msg += `\n  ... +${allTimeRefs.length - 10} more`;
    }

    return msg;
  }

  async function handleApprovePhone(args) {
    if (args.length < 1) return '❌ Format: approve [phone]  or  approve (no number = all)';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits.';
    const { found, approved, failed } = await groupManager.approveByPhone(phone);
    if (found === 0) return `❌ No pending request found for ${phone}. They may not have tried to join yet.`;
    return `✅ Approved ${phone} in ${approved}/${found} group(s)${failed > 0 ? ` (${failed} failed)` : ''}`;
  }

  async function handleRejectPhone(args) {
    if (args.length < 1) return '❌ Format: reject [phone]';
    const phone = normalizePhone(args[0]);
    if (phone.length !== 10) return '❌ Invalid number. Use 10 digits.';
    const { found, rejected, failed } = await groupManager.rejectByPhone(phone);
    if (found === 0) return `❌ No pending request found for ${phone}.`;
    return `✅ Rejected ${phone} in ${rejected}/${found} group(s)${failed > 0 ? ` (${failed} failed)` : ''}`;
  }

  return { handleAdd, handleSilentAdd, handleKick, handleRemove, handleSkip, handleUnskip, handleDelay, handleDelayAll, handleLinks, handleRefreshLinks, handleSetLink, handleGroupCheck, handleApproveAll, handleRejectAll, handleApprovePhone, handleRejectStrangers, handleRejectPhone, handleSendLinks, linksReply, handleRejoin, handleRef, handleRefs };
}
