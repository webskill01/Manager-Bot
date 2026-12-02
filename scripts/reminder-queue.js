#!/usr/bin/env node
// Spread a long-unpaid group sheet over the drip, N members a day, by giving each one a
// billing date from `--from` onward. The normal ladder then does the rest: msg1 + QR on that
// day, the nudge and final notice after it, and the removal list (kickall) at the end.
//
//   node scripts/reminder-queue.js bot-sachin2                       # dry run
//   node scripts/reminder-queue.js bot-sachin2 --from=02-12-2026 --per=10 --apply
//
// Who, in this order (each must be in the paid groups per bots/<bot>/group-scan.json):
//   1. ACTIVE, unless they really paid: billing still ahead AND renewed in the last 60 days
//      or joined in the last 30. Those keep their own date. App-track members are skipped.
//   2. REMOVED on the sheet but still in the groups: back to ACTIVE, so the ladder ends
//      in kickall for them like for anyone else.
//   3. SKIPPED (a skip lasts one month): back to ACTIVE.
// Everyone else is left alone. A backup of the touched rows goes to backups/.
//
// The running bot caches the sheet and writes whole rows from that cache, so restart it
// right after --apply, or a stale write can undo a member's new date.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseDate, formatDate, formatDateTime, daysFromToday } from '../core/globalConfig.js';

const DAY = 864e5;
// LAST_RENEWED carries a time ("07-11-2026 11:47"); the date is the first 10 chars.
const within = (s, today, n) => { const d = daysFromToday(String(s || '').slice(0, 10), today); return d !== null && d <= 0 && d > -n; };

// Pure: rows + set of in-group phones → [{ member, billingDate, status, was }] in send order.
// contacted: phone → cycle (billing date) the drip already messaged them for (qr-sent.json).
export function planQueue(rows, inGroups, { from, per = 10, today, contacted = {} }) {
  const latest = new Map();
  for (const r of rows) if (!latest.has(r.phone) || r.rowIndex > latest.get(r.phone).rowIndex) latest.set(r.phone, r);
  const tiers = [[], [], []];
  for (const m of latest.values()) {
    // App-track members (APP_PAID_UNTIL set) are reminded by the app flow; their date is the plan's.
    if (!inGroups.has(m.phone) || m.appPaidUntil) continue;
    if (m.status === 'ACTIVE') {
      const ahead = (daysFromToday(m.billingDate, today) ?? -1) > 0;
      // Rows this queue added itself (ADDED_BY "queue …") never paid — their join date is just the day they were queued.
      const queued = /^queue\b/.test(m.addedBy || '');
      if (ahead && !queued && (within(m.lastRenewed, today, 60) || within(m.joinDate, today, 30))) continue;
      // Already messaged for the date they are on: the drip keys its cycle on the billing date,
      // so a new date means msg1 + QR all over again. Leave them on their ladder.
      if (contacted[m.phone] && contacted[m.phone] === m.billingDate) continue;
      tiers[0].push(m);
    } else if (m.status === 'REMOVED') tiers[1].push(m);
    else if (m.status === 'SKIPPED') tiers[2].push(m);
  }
  const byDate = (a, b) => (parseDate(a.billingDate) || 0) - (parseDate(b.billingDate) || 0);
  const start = parseDate(from).getTime();
  return tiers.flatMap(t => t.sort(byDate)).map((m, i) => ({
    member: m, was: m.status, status: 'ACTIVE',
    billingDate: formatDate(new Date(start + Math.floor(i / per) * DAY)),
  }));
}

async function main() {
  const argv = process.argv.slice(2);
  const bot = argv.find(a => !a.startsWith('--'));
  const opt = (k, d) => (argv.find(a => a.startsWith(`--${k}=`)) || '').split('=')[1] || d;
  const apply = argv.includes('--apply');
  if (!bot) { console.error('usage: node scripts/reminder-queue.js <bot> [--from=DD-MM-YYYY] [--per=10] [--apply]'); process.exit(2); }
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = path.join(ROOT, 'bots', bot);
  const today = formatDate(new Date());
  const from = opt('from', formatDate(new Date(Date.now() + DAY)));
  const per = Number(opt('per', 10));
  if (!parseDate(from) || !(per > 0)) { console.error('bad --from or --per'); process.exit(2); }

  const scan = JSON.parse(fs.readFileSync(opt('scan', path.join(dir, 'group-scan.json')), 'utf8'));
  const sheetId = /^SHEET_ID=(.+)$/m.exec(fs.readFileSync(path.join(dir, '.env'), 'utf8'))[1].trim();
  const { createSheetClient } = await import('../core/sheetClient.js');
  const sheet = await createSheetClient(path.join(dir, 'service-account.json'), sheetId);
  const rows = await sheet.getAll();
  let contacted = {};
  try { contacted = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(dir, 'qr-sent.json'), 'utf8'))).map(([p, v]) => [p, v?.cycle])); } catch { /* none yet */ }
  const plan = planQueue(rows, new Set(Object.keys(scan.phones)), { from, per, today, contacted });

  const count = (w) => plan.filter(p => p.was === w).length;
  console.log(`${bot}: ${plan.length} queued from ${from}, ${per}/day → last day ${plan.at(-1)?.billingDate || '-'}`);
  console.log(`  ACTIVE ${count('ACTIVE')} · REMOVED-still-in-groups ${count('REMOVED')} · SKIPPED ${count('SKIPPED')}  (group scan ${scan.at})`);
  for (const p of plan) console.log(`  ${p.billingDate}  ${p.member.phone}  ${p.was.padEnd(7)} was ${p.member.billingDate || '-'}  ${p.member.name}`);
  if (!apply) { console.log('\nDry run. Add --apply to write.'); return; }

  fs.mkdirSync(path.join(ROOT, 'backups'), { recursive: true });
  const backup = path.join(ROOT, 'backups', `${bot}-queue-${Date.now()}.json`);
  fs.writeFileSync(backup, JSON.stringify(plan.map(p => p.member), null, 1));
  const now = formatDateTime(new Date());
  await sheet.batchUpdateRows(plan.map(p => ({
    ...p.member, status: 'ACTIVE', billingDate: p.billingDate, delayUntil: '', lastUpdated: now,
  })));
  console.log(`\n✅ ${plan.length} rows written. Backup: ${backup}\n   Now: pm2 restart ${bot}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e); process.exit(1); });
