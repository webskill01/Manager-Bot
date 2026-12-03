import test from 'node:test';
import assert from 'node:assert/strict';
import { isDirect, deafCheck } from '../core/dmSocket.js';

const H = 3_600_000;
test('deaf watchdog: daytime silence alerts once; nights, groups and alerted stay quiet', () => {
  assert.equal(isDirect('919000000001@s.whatsapp.net'), true);
  assert.equal(isDirect('12345@lid'), true);
  assert.equal(isDirect('1203630000@g.us'), false);
  assert.equal(isDirect('status@broadcast'), false);
  const now = 10 * H;
  assert.equal(deafCheck({ lastDirect: now - 3 * H, alerted: false, now, hour: 13 }), true);
  assert.equal(deafCheck({ lastDirect: now - 2 * H, alerted: false, now, hour: 13 }), false);
  assert.equal(deafCheck({ lastDirect: now - 5 * H, alerted: true, now, hour: 13 }), false);
  assert.equal(deafCheck({ lastDirect: now - 5 * H, alerted: false, now, hour: 3 }), false);
  assert.equal(deafCheck({ lastDirect: now - 5 * H, alerted: false, now, hour: 13, deafHours: 6 }), false);
});
