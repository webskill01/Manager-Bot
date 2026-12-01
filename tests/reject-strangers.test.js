import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGroupManager } from '../core/groupManager.js';
import { joinFees } from '../core/handlers/reportHandlers.js';

const log = { info() {}, warn() {}, error() {} };

test('rejectstrangers keeps members and hidden numbers, rejects the rest', async () => {
  const calls = [];
  const sock = {
    groupRequestParticipantsList: async () => [
      { jid: '919855112233@s.whatsapp.net' },                                   // member
      { jid: '111@lid', phone_number: '919811122233@s.whatsapp.net' },          // stranger behind a LID
      { jid: '222@lid' },                                                       // hidden — left alone
    ],
    groupMetadata: async () => ({ subject: 'G1' }),
    groupRequestParticipantsUpdate: async (gid, jids, action) => calls.push({ jids, action }),
  };
  const gm = createGroupManager(sock, { paidGroups: ['g1'], rateLimits: { groupOpGapMinMs: 1, groupOpGapMaxMs: 2 } }, log);
  assert.equal(gm.requestPhone({ jid: '111@lid', phoneNumber: '919811122233@s.whatsapp.net' }), '9811122233');
  assert.equal(gm.requestPhone({ jid: '222@lid' }), null);

  const res = await gm.rejectAllPendingRequests(ph => !ph || ph === '9855112233');
  assert.equal(res.totalRejected, 1);
  assert.deepEqual(calls, [{ jids: ['111@lid'], action: 'reject' }]);
});

test('direct app joins count the app price, others the joining fee', () => {
  const config = { joining: { fee: 90 }, app: { price: 149 } };
  const ms = [{ appPaidUntil: '01-01-2027', refLog: 'direct app' }, {}, { appPaidUntil: '01-01-2027' }];
  assert.equal(joinFees(ms, config), 149 + 90 + 90);
});
