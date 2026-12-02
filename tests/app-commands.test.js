import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemberHandlers, appPitch } from '../core/handlers/memberHandlers.js';
import { buildPeople, splitBlock, createAppHandlers } from '../core/handlers/appHandlers.js';
import { createFleetView, paidPing } from '../core/fleetView.js';
import { formatDate, daysFromToday } from '../core/globalConfig.js';
import { createGroupScan, fromTab, toTab } from '../core/groupScan.js';
import { buildAllNumbers } from '../core/allNumbers.js';

const log = { info() {}, warn() {}, error() {} };
const iso = (n) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(12, 0, 0, 0); return d.toISOString(); };
const ddmm = (n) => formatDate(new Date(iso(n)));
const PLAY = 'https://play.google.com/store/apps/details?id=com.easecab.app';
const config = () => ({
  botName: 'bot-abhi', profile: 'full', botDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mb-app-')),
  joining: { fee: 90 }, renewal: { fullAmount: 90, referralAmount: 45 },
  app: { playStoreUrl: PLAY }, messages: { appPitch: ['PITCH ONE 🙏🏻', 'PITCH TWO 🙏🏻', 'PITCH THREE 🙏🏻'] },
  groupTrack: false,
});

function memStore(rows = []) {
  rows = rows.map(r => ({ ...r }));
  return {
    rows,
    getAll: () => rows.map(r => ({ ...r })),
    getActive: () => rows.filter(r => r.status === 'ACTIVE'),
    findByPhone: (p) => rows.find(r => r.phone === p) || null,
    async refresh() {},
    async add(m) { rows.push({ status: 'ACTIVE', ...m }); return m; },
    async update(phone, u) { Object.assign(rows.find(r => r.phone === phone), u); },
  };
}
const groupManager = { async getInviteLinksForMissing() { return [{ groupName: 'G', link: 'https://chat.whatsapp.com/AAA' }]; } };
const fakeSync = (row) => ({ async lookup() { return row; }, snapshot: () => new Map(row ? [[row.phone, row]] : []) });

test('add on an app bot: PENDING_APP row, no join fee, the app pitch as tap link + plain text', async () => {
  const store = memStore();
  const h = createMemberHandlers(store, groupManager, config(), log, fakeSync(null));
  const reply = await h.handleAdd(['Ravi', '9000000001']);
  assert.strictEqual(store.rows[0].status, 'PENDING_APP');
  assert.strictEqual(store.rows[0].paidLast, 0);
  assert.match(reply, /waiting for their app payment/);
  assert.match(reply, /wa\.me\/919000000001\?text=/);
  assert.match(reply, /Or copy:\nPITCH (ONE|TWO|THREE) 🙏🏻\nhttps:\/\/play\.google\.com/);
  assert.doesNotMatch(reply, /chat\.whatsapp\.com/, 'no group links before they pay');
  const again = await h.handleAdd(['Ravi', '9000000001']);
  assert.match(again, /already waiting/);
  assert.strictEqual(store.rows.length, 1);
});

test('app pitch varies across phones', () => {
  const seen = new Set(['9000000001', '9000000002', '9000000003', '9000000004', '9000000005', '9000000006']
    .map(p => appPitch(config(), p).split('\n')[0]));
  assert.ok(seen.size > 1);
});

test('add without app sync keeps the old flow', async () => {
  const store = memStore();
  const reply = await createMemberHandlers(store, groupManager, config(), log).handleAdd(['Ravi', '9000000001']);
  assert.strictEqual(store.rows[0].status, 'ACTIVE');
  assert.strictEqual(store.rows[0].paidLast, 90);
  assert.match(reply, /added to sheet/);
});

test('sendlinks: refused unless paid on the app; force overrides; payment activates a pending row', async () => {
  const pending = { name: 'Ravi', phone: '9000000001', status: 'PENDING_APP', renewals: 0 };
  let store = memStore([pending]);
  let h = createMemberHandlers(store, groupManager, config(), log, fakeSync(null));
  assert.match(await h.handleSendLinks(['9000000001']), /has not paid on the app[\s\S]*force/);
  assert.match(await h.handleSendLinks(['9000000001', 'force']), /chat\.whatsapp\.com/);
  assert.strictEqual(store.rows[0].status, 'PENDING_APP', 'force sends links but does not mark paid');

  store = memStore([pending]);
  h = createMemberHandlers(store, groupManager, config(), log,
    fakeSync({ phone: '9000000001', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(30), lastAmount: 149 }));
  assert.match(await h.handleSendLinks(['9000000001']), /chat\.whatsapp\.com/);
  assert.strictEqual(store.rows[0].status, 'ACTIVE');
  assert.strictEqual(store.rows[0].billingDate, ddmm(30));
  assert.strictEqual(store.rows[0].appPaidUntil, ddmm(30));
});

test('group-track bot with app sync (nitin): unpaid add = ACTIVE + links; paid add = app track; sendlinks for anyone', async () => {
  const cfg = { ...config(), botName: 'bot-nitin', groupTrack: undefined };
  let store = memStore();
  let h = createMemberHandlers(store, groupManager, cfg, log, fakeSync(null));
  const reply = await h.handleAdd(['Gurmeet', '9855740040']);
  assert.strictEqual(store.rows[0].status, 'ACTIVE');
  assert.strictEqual(store.rows[0].paidLast, 90);
  assert.ok(!store.rows[0].appPaidUntil);
  assert.match(reply, /added to sheet/);
  assert.match(reply, /chat\.whatsapp\.com/);
  assert.match(await h.handleAdd(['Gurmeet', '9855740040']), /Use 'renewed'/);
  assert.match(await h.handleSendLinks(['9000000002']), /chat\.whatsapp\.com/);

  store = memStore();
  h = createMemberHandlers(store, groupManager, cfg, log,
    fakeSync({ phone: '9000000001', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(30), lastAmount: 149 }));
  assert.match(await h.handleAdd(['Ravi', '9000000001']), /already paid on the app/);
  assert.strictEqual(store.rows[0].appPaidUntil, ddmm(30));
});

test('buildPeople splits app only / groups only / both across sheets', () => {
  const sheets = [
    { bot: 'bot-nitin', members: [{ phone: '1', name: 'A', status: 'ACTIVE' }, { phone: '2', name: 'B', status: 'ACTIVE' }] },
    { bot: 'bot-abhi', members: [{ phone: '1', name: 'A', status: 'ACTIVE' }, { phone: '4', name: 'D', status: 'REMOVED' }] },
  ];
  const app = [{ phone: '1', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(10) }, { phone: '3', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(10) },
    { phone: '4', status: 'expired', expiresAt: iso(-3) }];
  const p = buildPeople(sheets, app);
  assert.deepStrictEqual(['1', '2', '3', '4'].map(x => p.get(x).kind), ['both', 'groups', 'app', null]);
  assert.deepStrictEqual(p.get('1').bots, ['nitin', 'abhi']);
  const block = splitBlock([...p.values()].filter(x => x.kind));
  assert.match(block, /App \+ groups \(1\)\n    • A · 1 · nitin\+abhi/);
  assert.match(block, /App only \(1\)\n    • \(app user\) · 3/);
});

test('summary: paid only, split; money only on the pooled (fleet) bot', async () => {
  const store = memStore([{ phone: '9000000001', name: 'A', status: 'ACTIVE' }]);
  const row = { phone: '9000000001', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(30) };
  const client = { async payments() { return { payments: [{ phone: '9000000001', amount: 149, first: true }, { phone: '9000000009', amount: 149, first: false }] }; } };
  const fleet = (isFleet) => ({ isFleet, sheets: async () => [{ bot: 'bot-nitin', members: store.getAll() }] });
  const out = await createAppHandlers({ config: config(), appSync: fakeSync(row), client, fleet: fleet(true), log }).handleSummary();
  assert.match(out, /2 person\(s\)/);
  assert.match(out, /App total: ₹298/);
  assert.match(out, /A · 9000000001 · nitin · 🆕 first/);
  const plain = await createAppHandlers({ config: config(), appSync: fakeSync(row), client, fleet: fleet(false), log }).handleSummary();
  assert.doesNotMatch(plain, /₹/);
  assert.match(plain, /1 person\(s\)/, 'other bots count only phones on their own sheet');
  assert.doesNotMatch(plain, /9000000009|App only/);
  const none = await createAppHandlers({ config: config(), appSync: fakeSync(row), client, fleet: { isFleet: false, sheets: async () => [{ bot: 'bot-abhi', members: [] }] }, log }).handleSummary();
  assert.match(none, /0 person\(s\)/);
  assert.match(await createAppHandlers({ config: config(), appSync: fakeSync(row), client, fleet: fleet(false), log }).handleRevenue(), /bot-nitin only/);
});

test('fleet view reads other sheets read-only and names them in the payment ping', async () => {
  const store = memStore([{ phone: '9000000001', name: 'A', status: 'ACTIVE' }]);
  const fleet = createFleetView({
    config: { botName: 'bot-nitin', fleetSheets: { 'bot-nitin': 'x', 'bot-abhi': 'y' } }, store, log,
    makeClient: async () => ({ getAll: async () => [{ phone: '9000000001', name: 'A2', status: 'PENDING_APP' }] }),
  });
  assert.strictEqual(fleet.isFleet, true);
  const where = await fleet.whereIs('9000000001');
  assert.deepStrictEqual(where.map(w => w.bot), ['bot-nitin', 'bot-abhi']);
  const ping = paidPing({ phone: '9000000001', lastAmount: 149, expiresAt: iso(30) }, where);
  assert.match(ping, /App payment — A \(9000000001\) · ₹149 till/);
  assert.match(ping, /Sheets: nitin \(ACTIVE\), abhi \(PENDING_APP\)/);
  assert.match(paidPing({ phone: '9000000009' }, []), /app only, not in any group sheet/);
});

test('group scan: reads each group once, skips hidden LIDs, writes cache + GROUPS tab; a failed group keeps the old scan', async () => {
  const cfg = { ...config(), paidGroups: ['g1@g.us'] };
  let tab = null;
  const sheet = { async writeTab(name, rows) { tab = { name, rows }; } };
  let fail = false;
  const sock = { user: { id: '1' }, async groupMetadata() {
    if (fail) throw new Error('rate-overlimit');
    return { participants: [{ id: '919000000001@s.whatsapp.net' }, { id: '12345@lid', phoneNumber: '919000000002@s.whatsapp.net' }, { id: '999@lid' }] };
  } };
  const gs = createGroupScan({ config: cfg, log, getSock: () => sock, sheet });
  const r = await gs.scan();
  assert.deepStrictEqual([...r.phones.keys()], ['9000000001', '9000000002']);
  assert.strictEqual(r.hidden, 1);
  assert.strictEqual(tab.name, 'GROUPS');
  assert.deepStrictEqual([...fromTab(tab.rows).phones.keys()], ['9000000001', '9000000002']);
  fail = true;
  assert.strictEqual(await gs.scan(), null);
  assert.strictEqual(gs.phones().size, 2, 'previous scan kept');
  assert.strictEqual(createGroupScan({ config: cfg, log, getSock: () => sock, sheet }).phones().size, 2, 'cache survives a restart');
  assert.strictEqual(await createGroupScan({ config: cfg, log, getSock: () => null, sheet }).scan(), null, 'no socket → no scan');
});

test('in groups but not on the sheet shows in platform, applist nosheet and appstats', async () => {
  const store = memStore([{ phone: '9000000001', name: 'A', status: 'REMOVED' }]);
  const groupScan = { phones: () => new Map([['9000000001', 1], ['9000000003', 2]]), at: () => '17-10-2026 22:00', atMs: () => Date.now() };
  const fleet = createFleetView({ config: { botName: 'bot-sachin2' }, store, log, groupScan });
  const h = createAppHandlers({ config: config(), appSync: fakeSync(null), client: { async payments() { return { payments: [] }; } }, fleet, log, groupScan });
  const plat = await h.handlePlatform(['9000000001']);
  assert.match(plat, /In WhatsApp groups: sachin2 \(scan 17-10-2026 22:00\)/);
  assert.match(plat, /In sachin2 groups but not ACTIVE on that sheet/);
  const list = (await h.handleAppList(['nosheet'])).join('\n');
  assert.match(list, /In groups, not in sheet — 2/);
  assert.match(list, /\(unknown\) · 9000000003 · in sachin2 groups · not on app/);
  assert.match(await h.handleAppStats(), /In groups, not in sheet: 2/);
  assert.match(await h.handleGroupScan(), /next one allowed in/, '30-min floor');
});

test('fleet view reads the other bots\' GROUPS tab', async () => {
  const fleet = createFleetView({
    config: { botName: 'bot-nitin', fleetSheets: { 'bot-abhi': 'y' } }, store: memStore(), log,
    makeClient: async () => ({ getAll: async () => [], readTab: async () => toTab(new Map([['9000000005', 1]]), 'x') }),
  });
  const [, abhi] = await fleet.sheets();
  assert.deepStrictEqual([...abhi.inGroups], ['9000000005']);
});

test('add after they already paid on the app: ACTIVE, billing = app end date, links in the reply', async () => {
  const store = memStore();
  const h = createMemberHandlers(store, groupManager, config(), log,
    fakeSync({ phone: '9000000001', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(30), lastAmount: 149 }));
  const reply = await h.handleAdd(['Ravi', '9000000001']);
  assert.strictEqual(store.rows[0].status, 'ACTIVE');
  assert.strictEqual(store.rows[0].billingDate, ddmm(30));
  assert.strictEqual(store.rows[0].appPaidUntil, ddmm(30));
  assert.strictEqual(store.rows[0].paidLast, 149);
  assert.match(reply, /already paid on the app/);
  assert.match(reply, /chat\.whatsapp\.com/);
  assert.doesNotMatch(reply, /waiting for their app payment/);
});

test('payment ping says what to do: add if on no sheet, nothing if another bot\'s member', () => {
  assert.match(paidPing({ phone: '9000000009' }, [], 'bot-nitin'), /➕ Yours\? add \[Name\] 9000000009/);
  const abhi = [{ bot: 'bot-abhi', member: { name: 'A', status: 'ACTIVE' } }];
  assert.match(paidPing({ phone: '9000000001' }, abhi, 'bot-nitin'), /ℹ️ abhi's member — their bot handles it/);
  const own = [{ bot: 'bot-nitin', member: { name: 'A', status: 'ACTIVE' } }];
  assert.doesNotMatch(paidPing({ phone: '9000000001' }, own, 'bot-nitin'), /➕|ℹ️/);
});

test('payment ping: renewal says so; removed earlier → add by hand to the app group', () => {
  const own = [{ bot: 'bot-nitin', member: { name: 'Manish', status: 'ACTIVE' } }];
  assert.match(paidPing({ phone: '9988617826', paidCount: 1 }, own, 'bot-nitin'), /^💳 App payment — Manish/);
  const renew = paidPing({ phone: '9988617826', paidCount: 3 }, own, 'bot-nitin');
  assert.match(renew, /^🔁 App renewal — Manish/);
  assert.doesNotMatch(renew, /removed/);
  assert.match(paidPing({ phone: '9988617826', paidCount: 3 }, own, 'bot-nitin', true), /removed earlier[\s\S]*Add 9988617826 to the app group directly/);
  const abhiGone = [{ bot: 'bot-abhi', member: { name: 'A', status: 'REMOVED' } }];
  assert.match(paidPing({ phone: '9000000001', paidCount: 2 }, abhiGone, 'bot-nitin'), /Add 9000000001 to the app group directly/);
});

test('appstats <bot> lists one sheet by name: on the app, not yet, waiting, in groups without a row', async () => {
  const store = memStore([
    { phone: '9000000001', name: 'OnApp', status: 'ACTIVE' },
    { phone: '9000000002', name: 'NotYet', status: 'ACTIVE', billingDate: '11-10-2026' },
    { phone: '9000000003', name: 'Waiting', status: 'PENDING_APP', joinDate: '17-10-2026' },
  ]);
  const groupScan = { phones: () => new Map([['9000000001', 1], ['9000000004', 1]]), at: () => 'x', atMs: () => 0 };
  const fleet = createFleetView({ config: { botName: 'bot-abhi' }, store, log, groupScan });
  const sync = { snapshot: () => new Map([['9000000001', { phone: '9000000001', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(30) }]]) };
  const out = (await createAppHandlers({ config: config(), appSync: sync, client: null, fleet, log, groupScan }).handleAppStats(['abhi'])).join('\n');
  assert.match(out, /ACTIVE members: 2/);
  assert.match(out, /On the app \(1\)\n {2}1\. OnApp · 9000000001 · till/);
  assert.match(out, /Not on the app yet \(1\)\n {2}1\. NotYet · 9000000002 · billing 11-10-2026/);
  assert.match(out, /Waiting to pay \(1\)/);
  assert.match(out, /not ACTIVE on the sheet \(1\)\n {2}1\. 9000000004 · no row/);
  assert.match(await createAppHandlers({ config: config(), appSync: sync, client: null, fleet, log }).handleAppStats(['sachin2']), /No sheet "sachin2"/);
});

test('ALL_NUMBERS: keeps A-F, adds the app columns, appends phones it lacks', () => {
  const tab = [['PHONE', 'NAME', 'SRC', 'N', 'INT', 'STATUS'], [919000000001, 'A', 'bot-nitin (ACTIVE)', 1, 'yes', 'ACTIVE'], ['9000000009', 'Old', 'x', 1, '', 'REMOVED']];
  const people = buildPeople(
    [{ bot: 'bot-abhi', members: [{ phone: '9000000002', name: 'B', status: 'ACTIVE' }], inGroups: new Set(['9000000001', '9000000003']) }],
    [{ phone: '9000000001', status: 'active', paidCount: 1, lastPaidAt: new Date().toISOString(), expiresAt: iso(30) }]);
  const { rows, added } = buildAllNumbers(tab, people);
  assert.deepStrictEqual(rows[0].slice(6), ['ON APP', 'APP TILL', 'IN GROUPS']);
  assert.deepStrictEqual(rows[1], [919000000001, 'A', 'bot-nitin (ACTIVE)', 1, 'yes', 'ACTIVE', 'YES', ddmm(30), 'abhi']);
  assert.deepStrictEqual(rows[2].slice(6), ['NO', '', '']);
  assert.strictEqual(added, 2);
  assert.deepStrictEqual(rows.slice(3).map(r => [r[0], r[2], r[5], r[6]]).sort(),
    [['9000000002', 'bot-abhi (ACTIVE)', 'ACTIVE', 'NO'], ['9000000003', 'not in any sheet', 'IN GROUPS', 'NO']]);
});

test('add … app on bot-nitin: paid us 149 → app track a month out, links in the reply', async () => {
  const store = memStore();
  const cfg = { ...config(), botName: 'bot-nitin', groupTrack: undefined, app: { price: 149 } };
  const reply = await createMemberHandlers(store, groupManager, cfg, log, fakeSync(null)).handleAdd(['Ravi', '9000000001'], { app: true });
  const r = store.rows[0];
  assert.strictEqual(r.status, 'ACTIVE');
  assert.strictEqual(r.paidLast, 149);
  assert.strictEqual(r.appPaidUntil, r.billingDate);
  assert.ok(daysFromToday(r.billingDate) >= 28);
  assert.match(reply, /Give them the month on the app/);
  assert.match(reply, /chat\.whatsapp\.com/);
});

test('add … app after the admin gave the month (free members): ₹149 ours, app end date kept', async () => {
  const store = memStore();
  const h = createMemberHandlers(store, groupManager, config(), log,
    fakeSync({ phone: '9000000001', status: 'active', paidCount: 0, lastPaidAt: null, expiresAt: iso(30), lastAmount: null }));
  const reply = await h.handleAdd(['Ravi', '9000000001'], { app: true });
  assert.strictEqual(store.rows[0].paidLast, 149);
  assert.match(store.rows[0].refLog, /direct app/);
  assert.strictEqual(store.rows[0].appPaidUntil, ddmm(30));
  assert.match(reply, /added \(app\) — ₹149 paid to us/);
});
