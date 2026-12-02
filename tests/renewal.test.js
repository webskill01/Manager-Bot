import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRenewalHandlers } from '../core/handlers/renewalHandlers.js';
import { formatDate, formatDateTime, parseDate, daysFromToday } from '../core/globalConfig.js';

const log = { info() {}, warn() {}, error() {} };

function makeStore(initial) {
  let members = initial.map(m => ({ ...m }));
  return {
    findByPhone(phone) { return members.find(m => m.phone === phone) || null; },
    async update(phone, updates) {
      members = members.map(m => m.phone === phone ? { ...m, ...updates } : m);
      return members.find(m => m.phone === phone);
    },
    getAll() { return members.map(m => ({ ...m })); },
  };
}

function makeConfig() {
  return {
    renewal: { fullAmount: 90, referralAmount: 45 },
    botDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ren-')),
  };
}

test('same-day normal renewal pushes billing ~1 month forward', async () => {
  const config = makeConfig();
  const today = formatDate(new Date());
  const store = makeStore([{ name: 'A', phone: '9000000001', status: 'ACTIVE', billingDate: today, renewals: 1, paidLast: 90, lastRenewed: '' }]);
  const { handleRenewed } = createRenewalHandlers(store, config, log);

  const reply = await handleRenewed(['9000000001']);
  assert.match(reply, /renewed/i);
  const after = store.findByPhone('9000000001');
  assert.ok(daysFromToday(after.billingDate) >= 27, 'billing should move ~a month ahead');
  fs.rmSync(config.botDir, { recursive: true, force: true });
});

test('renewed force = advance: stacks +1 month on current future billing, preserves day', async () => {
  const config = makeConfig();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const future = new Date(today); future.setDate(future.getDate() + 20); // billing already in the future
  const billing = formatDate(future);
  // Already renewed earlier this month → guard would block a normal renew; force overrides.
  const lastRenewed = formatDateTime(new Date(today.getFullYear(), today.getMonth(), 1, 9, 0));
  const store = makeStore([{ name: 'A', phone: '9000000001', status: 'ACTIVE', billingDate: billing, renewals: 1, paidLast: 90, lastRenewed }]);
  const { handleRenewed } = createRenewalHandlers(store, config, log);

  const reply = await handleRenewed(['9000000001', 'force']);
  assert.match(reply, /advance/i, 'reply should label it an advance payment');

  const after = parseDate(store.findByPhone('9000000001').billingDate);
  const expected = new Date(future.getFullYear(), future.getMonth() + 1, future.getDate());
  assert.equal(after.getFullYear(), expected.getFullYear());
  assert.equal(after.getMonth(), expected.getMonth(), 'billing advanced exactly one month');
  assert.equal(after.getDate(), future.getDate(), 'billing day-of-month preserved');
  fs.rmSync(config.botDir, { recursive: true, force: true });
});

test('same-month renewal is blocked without force', async () => {
  const config = makeConfig();
  const today = formatDate(new Date());
  const store = makeStore([{ name: 'A', phone: '9000000001', status: 'ACTIVE', billingDate: today, renewals: 1, paidLast: 90, lastRenewed: formatDateTime(new Date()) }]);
  const { handleRenewed } = createRenewalHandlers(store, config, log);

  const reply = await handleRenewed(['9000000001']);
  assert.match(reply, /already renewed this month/i);
  fs.rmSync(config.botDir, { recursive: true, force: true });
});

test('renewed on an app-track member moves them to the group flow (APP_PAID_UNTIL cleared)', async () => {
  const store = makeStore([{ name: 'A', phone: '9000000001', status: 'ACTIVE', billingDate: formatDate(new Date()), renewals: 1, paidLast: 149, lastRenewed: '', appPaidUntil: formatDate(new Date()) }]);
  await createRenewalHandlers(store, makeConfig(), log).handleRenewed(['9000000001']);
  const m = store.findByPhone('9000000001');
  assert.equal(m.appPaidUntil, '');
  assert.equal(m.paidLast, 90);
});

test('renewed … app: ₹149 to us, stays on the app, counted as our renewal', async () => {
  const { groupView } = await import('../core/appFlow.js');
  const { dailyBreakdown } = await import('../core/handlers/reportHandlers.js');
  const today = formatDate(new Date());
  const store = makeStore([{ name: 'A', phone: '9000000001', status: 'ACTIVE', billingDate: today, renewals: 1, paidLast: 149, lastRenewed: '', appPaidUntil: today, refLog: 'direct app' }]);
  const config = { ...makeConfig(), app: { price: 149 } };
  const reply = await createRenewalHandlers(store, config, log).handleRenewed(['9000000001', 'app']);
  const m = store.findByPhone('9000000001');
  assert.match(reply, /renewed \(app\) — ₹149/);
  assert.equal(m.paidLast, 149);
  assert.equal(m.appPaidUntil, m.billingDate);
  assert.match(m.refLog, new RegExp(`^direct app · paid us ${today}$`));
  assert.equal(dailyBreakdown(groupView([m]), config, today).renewalRevenue, 149);
  // The same row renewed by the app itself (no "paid us" stamp for that day) is not our money.
  assert.equal(dailyBreakdown(groupView([{ ...m, refLog: 'direct app' }]), config, today).renewalRevenue, 0);
});

test('renewed: a row another process just wrote is found after one re-read', async () => {
  const config = makeConfig();
  const store = makeStore([]);
  let refreshed = 0;
  store.refresh = async () => { refreshed++; await store.update('x', {}); };
  const late = { name: 'G', phone: '9000000002', status: 'ACTIVE', billingDate: '01-01-2027', renewals: 0, paidLast: 149, lastRenewed: '' };
  const realFind = store.findByPhone;
  store.findByPhone = (p) => (refreshed ? late : realFind(p));
  const { handleRenewed } = createRenewalHandlers(store, config, log);
  const out = await handleRenewed(['9000000002', 'app']);
  assert.equal(refreshed, 1);
  assert.doesNotMatch(out, /No member found/);
});

test('renewed … app after the admin already gave the month: records ₹149, no extra month', async () => {
  const { groupView } = await import('../core/appFlow.js');
  const { dailyBreakdown } = await import('../core/handlers/reportHandlers.js');
  const today = formatDate(new Date());
  const until = formatDate(new Date(Date.now() + 30 * 86_400_000));
  // Synced from the admin grant: stale lastAmount on the row, no "paid us" stamp.
  const store = makeStore([{ name: 'G', phone: '9000000003', status: 'ACTIVE', joinDate: '01-08-2026', billingDate: until, renewals: 0, paidLast: 149, lastRenewed: formatDateTime(new Date()), appPaidUntil: until, refLog: '' }]);
  const config = { ...makeConfig(), app: { price: 149 } };
  const { handleRenewed } = createRenewalHandlers(store, config, log);
  assert.match(await handleRenewed(['9000000003', 'app']), /₹149 paid to us recorded/);
  const m = store.findByPhone('9000000003');
  assert.equal(m.appPaidUntil, until);
  assert.equal(dailyBreakdown(groupView([m]), config, today).renewalRevenue, 149);
  // Twice is not double money: the second one hits the same-month guard.
  assert.match(await handleRenewed(['9000000003', 'app']), /already renewed/);
});
