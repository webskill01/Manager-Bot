import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueForRemoval, warnTimes } from '../core/dutyActivity.js';
import { isDutyPost } from '../core/forwarder/fallback.js';

const DAY = 86_400_000;
const now = 100 * DAY;

test('a duty post counts, chatter does not', () => {
  assert.ok(isDutyPost('Need sedan Ludhiana to Delhi airport 5pm 98765 43210'));
  assert.ok(!isDutyPost('hi'));
  assert.ok(!isDutyPost('ok bhai'));
});

test('7 days without a duty → due; posted, admin, exempt, bot and newcomers are kept', () => {
  const state = { last: { '911111111111': now - 2 * DAY, '22222': now - 8 * DAY }, seen: { '913333333333': now - 9 * DAY, '22222': now - 30 * DAY, '914444444444': now - 30 * DAY } };
  const parts = [
    { id: '911111111111@s.whatsapp.net' },                 // posted 2 days ago
    { id: '22222@lid' },                                     // last duty 8 days ago
    { id: '913333333333@s.whatsapp.net' },                 // never posted, seen 9 days ago
    { id: '914444444444@s.whatsapp.net', admin: 'admin' },  // admin
    { id: '915555555555@s.whatsapp.net' },                 // first seen now
    { id: '919000000001@s.whatsapp.net' },                 // allowedNumbers
    { id: '919999999999@s.whatsapp.net' },                 // the bot
    { id: '66666@lid', phoneNumber: '911111111111@s.whatsapp.net' }, // LID of someone who posted by phone id
  ];
  const due = dueForRemoval(parts, state, now, { days: 7, exempt: new Set(['9000000001']), self: ['919999999999'] });
  assert.deepEqual(due, ['22222@lid', '913333333333@s.whatsapp.net']);
  assert.equal(state.seen['915555555555'], now, 'newcomer clock starts now');
});

test('5 warnings a day: random, inside 9 AM-9 PM, at least an hour apart', () => {
  for (let k = 0; k < 50; k++) {
    const t = warnTimes(5);
    assert.equal(t.length, 5);
    assert.ok(t.every(x => x >= 540 && x < 1260));
    assert.ok(t.every((x, i) => i === 0 || x - t[i - 1] >= 60));
  }
});

test('withAllTag: adds @all once and sets mentionAll', async () => {
  const { withAllTag } = await import('../core/globalConfig.js');
  assert.deepEqual(withAllTag('Notice'), { text: '@all\nNotice', mentionAll: true });
  assert.deepEqual(withAllTag('Hi\n@all\nbye'), { text: 'Hi\n@all\nbye', mentionAll: true });
});
