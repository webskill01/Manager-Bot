import fs from 'fs';
import path from 'path';
import { daysFromToday, formatDate, parseDate, todayStr, isDelayActive } from './globalConfig.js';

// Two billing flows live side by side for the transition month.
//
// OLD flow: QR payment, day-0 reminder, day-5 nudge, day-6 final, removal list at
// consolidatedListDays overdue. Unchanged.
// APP flow: the EaseCab app is the source of truth. Reminded on the expiry day and the day
// after; removed (from the paid groups and config.appGroupId) the day after that.
//
// A member is on the app flow once they have paid on the app at least once (APP_PAID_UNTIL
// is set) — or, after the bot's `app.cutover` date, everyone is.

export const APP_STATUS_PENDING = 'PENDING_APP';

// Member right now = an active plan running on the app. Paid on the app, or given by hand
// (paid the operator directly, paidCount 0): both are members, same reminders, same groups
// (operator, 17-11-2026). Pre-launch beta plans still running count too.
// `add … app`: paid the app price straight to us (REF_LOG "direct app"). Group-flow money,
// though the member sits on the app track. `renewed` clears S, after which it is a group row.
export const isDirectApp = (m) => !!m?.appPaidUntil && /\bdirect app\b/i.test(m?.refLog || '');

// Rows the group-flow money reports see: group rows + direct-app rows. A direct-app row's
// renewal is ours only when `renewed … app` stamped that day ("paid us DD-MM-YYYY" in REF_LOG);
// one the app granted on its own is hidden (lastRenewed blanked) so it never reads as our cash.
export const groupView = (members) => members
  .filter(m => !m.appPaidUntil || isDirectApp(m))
  .map(m => isDirectApp(m) && m.lastRenewed && !String(m.refLog || '').includes(`paid us ${m.lastRenewed.slice(0, 10)}`)
    ? { ...m, lastRenewed: '' } : m);

export function liveOnApp(row, nowIso = new Date().toISOString()) {
  return !!row && row.status === 'active' && !!row.expiresAt && row.expiresAt > nowIso;
}

// A lapsed app plan with no ACTIVE row on this bot (ACTIVE rows go through removalDue):
// MOVED (the bot they moved to clears only its own groups), REMOVED, PENDING_APP, tracker
// rows, or no row at all. Out of this bot's groups two days after the plan ended, like the
// app track. Kept: delayed rows, and a SKIPPED row whose skip runs past the plan's end (the
// operator's call). member may be null. No app row → never paid there, not ours to judge.
export function strayRemovalDue(member, appRow, today = todayStr()) {
  if (member?.status === 'ACTIVE' || !appRow?.expiresAt || liveOnApp(appRow)) return false;
  if (member && isDelayActive(member)) return false;
  const end = formatDate(appRow.expiresAt);
  const d = daysFromToday(end, today);
  if (d === null || d > -2) return false;
  if (member?.status === 'SKIPPED') {
    const skip = parseDate(member.billingDate), e = parseDate(end);
    return !!(skip && e && skip < e);
  }
  return true;
}

export function isAppFlow(member, config, today = todayStr()) {
  if (member?.appPaidUntil) return true;
  const cutover = parseDate(config?.app?.cutover || '');
  const now = parseDate(today);
  return !!(cutover && now && now >= cutover);
}

// Which reminder (if any) an app-flow member gets today: the expiry day, and the day after.
// Exact days only, so each fires once per cycle — the drip rebuilds the list many times a
// day. (pre5/pre2 were dropped 14-11-2026: the app itself warns before expiry.)
export function appCohort(member, asOf = null) {
  const d = daysFromToday(member?.billingDate, asOf);
  if (d === 0) return 'due';
  if (d === -1) return 'after';
  return null;
}

const stopAtOf = (config) =>
  config?.overdue?.consolidatedListDays ?? ((config?.overdue?.finalReminderDays ?? 6) + 1);

// The drip's contact log (qr-sent.json): { phone: { cycle, qr, at, start } }.
export function loadContactLog(botDir) {
  try { return JSON.parse(fs.readFileSync(path.join(botDir, 'qr-sent.json'), 'utf8')); }
  catch { return {}; }
}

// Fresh start (config.freshStart = { from, perDay }). Group-track members already at or past
// the removal day on `from` are the backlog: their ladder restarts on the day the drip first
// reaches them (contact log `start` = their new day 0, then day 5/6, removal day 7). Until
// reached they are only in the capped 'fresh' cohort and never on the removal list.
export function isBacklog(member, config) {
  const from = config?.freshStart?.from;
  if (!from || isAppFlow(member, config)) return false;
  const d = daysFromToday(member?.billingDate, from);
  return d !== null && -d >= stopAtOf(config);
}

// The date a member's ladder counts from: their billing date, or for a backlog member the
// day they were restarted — null while they have not been reached yet.
export function ladderDate(member, config, contactLog = {}) {
  if (!isBacklog(member, config)) return member.billingDate;
  const c = contactLog[String(member.phone)];
  return c?.cycle === member.billingDate && c.start ? c.start : null;
}

// Whether an ACTIVE member should be removed now.
export function removalDue(member, config, today = todayStr(), contactLog = {}) {
  if (member?.status !== 'ACTIVE') return false;
  const lad = ladderDate(member, config, contactLog);
  const d = lad === null ? null : daysFromToday(lad);
  if (d === null) return false;
  // App: reminded on the day and the day after, removed the day after that.
  if (isAppFlow(member, config, today)) return d <= -2;
  return -d >= stopAtOf(config);
}
