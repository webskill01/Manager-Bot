import test from 'node:test';
import assert from 'node:assert/strict';
import { planQueue } from '../scripts/reminder-queue.js';

const m = (rowIndex, phone, status, billingDate, extra = {}) =>
  ({ rowIndex, phone, status, billingDate, name: phone, lastRenewed: '', joinDate: '01-01-2026', ...extra });

test('reminder queue: order, per-day dates, who is left alone', () => {
  const rows = [
    m(2, 'a', 'ACTIVE', '20-12-2026'),                                  // stale future date → queued
    m(3, 'b', 'ACTIVE', '20-12-2026', { lastRenewed: '20-11-2026 11:47' }), // really paid → kept
    m(10, 'h', 'ACTIVE', '20-12-2026', { appPaidUntil: '20-12-2026' }), // app track → left
    m(4, 'c', 'SKIPPED', '01-11-2026'),
    m(5, 'd', 'REMOVED', '01-10-2026'),
    m(6, 'e', 'REMOVED', '01-10-2026'), m(7, 'e', 'ACTIVE', '25-11-2026'), // latest row wins
    m(8, 'f', 'ACTIVE', '25-11-2026'),                                  // not in groups → left
    m(9, 'g', 'ACTIVE', '10-11-2026'),
  ];
  const inG = new Set(['a', 'b', 'c', 'd', 'e', 'g', 'h']);
  const plan = planQueue(rows, inG, { from: '02-12-2026', per: 2, today: '01-12-2026' });
  assert.deepEqual(plan.map(p => p.member.phone), ['g', 'e', 'a', 'd', 'c']);
  assert.deepEqual(plan.map(p => p.billingDate), ['02-12-2026', '02-12-2026', '03-12-2026', '03-12-2026', '04-12-2026']);
  assert.ok(plan.every(p => p.status === 'ACTIVE'));
  assert.equal(plan.find(p => p.member.phone === 'd').was, 'REMOVED');
});

test('reminder queue: members already messaged for their date keep it', () => {
  const rows = [m(2, 'a', 'ACTIVE', '02-12-2026'), m(3, 'b', 'ACTIVE', '02-12-2026')];
  const plan = planQueue(rows, new Set(['a', 'b']), { from: '03-12-2026', per: 4, today: '02-12-2026', contacted: { a: '02-12-2026', b: '20-11-2026' } });
  assert.deepEqual(plan.map(p => p.member.phone), ['b']);
});

test('reminder queue: CALLED/NEW after ACTIVE, MOVED left, unknown group members become new rows last', () => {
  const rows = [m(2, 'a', 'ACTIVE', '01-11-2026'), m(3, 'c', 'CALLED', ''), m(4, 'n', 'NEW', ''),
    m(5, 'mv', 'MOVED', ''), m(6, 'r', 'REMOVED', '01-10-2026')];
  const inG = new Set(['a', 'c', 'n', 'mv', 'r', 'x', 'adm']);
  const plan = planQueue(rows, inG, { from: '04-12-2026', per: 10, today: '03-12-2026', exclude: new Set(['adm']) });
  assert.deepEqual(plan.map(p => p.member.phone), ['a', 'c', 'n', 'r', 'x']);
  const x = plan.at(-1);
  assert.equal(x.was, 'NEW_ROW');
  assert.equal(x.member.addedBy, 'queue 03-12-2026');
  assert.equal(x.status, 'ACTIVE');
});
