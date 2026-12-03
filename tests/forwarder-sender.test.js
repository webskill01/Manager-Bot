import test from 'node:test';
import assert from 'node:assert/strict';
import { createSender, applyBranding, KNOWN_BRANDINGS } from '../core/forwarder/sender.js';

const log = { info: () => {}, warn: () => {}, error: () => {} };
const g = (n) => `1000000000000000${n}@g.us`;

function fakeSock(behaviour = () => {}) {
  const sent = [], presence = [];
  return {
    sent, presence, user: { id: 'x' },
    sendPresenceUpdate: async (type, jid) => { presence.push([type, jid]); },
    sendMessage: async (jid, msg) => { await behaviour(jid, sent.length); sent.push([jid, msg.text]); },
  };
}

function make(opts = {}) {
  const sleeps = [];
  let t = 1_000_000;
  const sender = createSender({
    log, random: () => 0, now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    ...opts,
  });
  return { sender, sleeps, advance: (ms) => { t += ms; } };
}

test('branding: strips any fleet stamp, appends exactly one of ours', () => {
  const own = ['- 🚗 Forwarded Duty 🚗'];
  const text = `need cab\n\n${KNOWN_BRANDINGS[0]}\n\n${KNOWN_BRANDINGS[1]}`;
  assert.equal(applyBranding(text, own, () => 0), 'need cab\n\n- 🚗 Forwarded Duty 🚗');
  assert.equal(applyBranding('need cab', [], () => 0), 'need cab');
});

test('sends to every target with processing delay, typing, gaps; branded text', async () => {
  const { sender, sleeps } = make();
  const sock = fakeSock();
  const r = await sender.send(() => sock, [g(1), g(2), g(3)], 'need cab', 'L', ['- X -']);
  assert.equal(r.sent, 3);
  assert.deepEqual(sock.sent.map((s) => s[0]).sort(), [g(1), g(2), g(3)]);
  assert.ok(sock.sent.every(([, t]) => t === 'need cab\n\n- X -'));
  assert.equal(sock.presence[0][0], 'composing');
  assert.equal(sleeps[0], 2000, 'processing delay first, 2–7s');
  assert.ok(sleeps[1] >= 1000 && sleeps[1] <= 1800, 'typing delay 1.0–1.8s');
  assert.equal(sleeps.length, 4, 'processing + typing + 2 gaps');
});

test('per-group cooldown is waited out, not dropped', async () => {
  const { sender, sleeps } = make();
  const sock = fakeSock();
  await sender.send(() => sock, [g(1)], 'a', 'L', []);
  sleeps.length = 0;
  // random()=0 → the 2s processing delay already passes the 1s cooldown, so make it 0.
  const s2 = make({ processingDelay: [0, 0] });
  await s2.sender.send(() => sock, [g(1)], 'a', 'L', []);
  await s2.sender.send(() => sock, [g(1)], 'b', 'L', []);
  assert.ok(s2.sleeps.includes(1000), 'waited the 1s cooldown');
  assert.equal(sock.sent.length, 3);
});

test('timeout → one retry', async () => {
  const { sender } = make({ timeoutMs: 5 });
  let calls = 0;
  const sock = fakeSock(async () => { if (calls++ === 0) await new Promise((r) => setTimeout(r, 50)); });
  const r = await sender.send(() => sock, [g(1)], 'a', 'L', []);
  assert.equal(r.sent, 1);
});

test('circuit breaker opens after 10 failures and blocks sends', async () => {
  const { sender } = make({ processingDelay: [0, 0] });
  const bad = fakeSock(async () => { throw new Error('boom'); });
  const targets = Array.from({ length: 10 }, (_, i) => g(i + 10));
  await sender.send(() => bad, targets, 'a', 'L', []);
  const good = fakeSock();
  const r = await sender.send(() => good, [g(1)], 'a', 'L', []);
  assert.equal(r.reason, 'breaker');
  assert.equal(good.sent.length, 0);
});

test('no live socket counts as a failure, not a throw', async () => {
  const { sender } = make();
  const r = await sender.send(() => null, [g(1)], 'a', 'L', []);
  assert.equal(r.sent, 0);
});

test('rate limit (per ride) refuses past the hourly cap', async () => {
  const { sender } = make({ limits: { hourly: 2, daily: 10 } });
  const sock = fakeSock();
  await sender.send(() => sock, [g(1)], 'a', 'L', []);
  await sender.send(() => sock, [g(2)], 'b', 'L', []);
  const r = await sender.send(() => sock, [g(3)], 'c', 'L', []);
  assert.equal(r.reason, 'rateLimit');
  assert.equal(sock.sent.length, 2);
});

test('per-call limits override the default cap', async () => {
  const { sender } = make();
  const sock = fakeSock();
  await sender.send(() => sock, [g(1)], 'a', 'L', [], { hourly: 1, daily: 10 });
  const r = await sender.send(() => sock, [g(2)], 'b', 'L', [], { hourly: 1, daily: 10 });
  assert.equal(r.reason, 'rateLimit');
});

test('one ride to many groups counts as 1 toward the cap, not one per group', async () => {
  const { sender } = make();
  const sock = fakeSock();
  const limits = { hourly: 2, daily: 10 };
  await sender.send(() => sock, [g(1), g(2), g(3), g(4)], 'a', 'L', [], limits);
  const second = await sender.send(() => sock, [g(1), g(2), g(3)], 'b', 'L', [], limits);
  assert.equal(second.sent, 3, '7 messages sent, still only 2 rides');
  const third = await sender.send(() => sock, [g(1)], 'c', 'L', [], limits);
  assert.equal(third.reason, 'rateLimit');
});

test('pacing: busy feed stays within the daily cap and never goes silent for an hour', async () => {
  const { sender, advance } = make();
  const sock = fakeSock();
  const limits = { hourly: 100, daily: 1200 };
  const hourly = [];
  for (let h = 0; h < 48; h++) {            // 2 rides a minute, all day: far past 1200/day
    let n = 0;
    for (let m = 0; m < 120; m++) { if ((await sender.send(() => sock, [g(1)], `r${h}-${m}`, 'L', [], limits)).sent) n++; advance(30_000); }
    hourly.push(n);
  }
  const usage = sender.usage();
  assert.ok(usage.day <= 1200 && usage.day >= 1100, `last 24h ${usage.day}`);
  assert.ok(hourly.slice(1).every((n) => n >= 20), `never silent for an hour: ${hourly}`);
});

test('pacing: a quiet night is saved up, so a busy day can use most of the daily cap', async () => {
  const { sender, advance } = make();
  const sock = fakeSock();
  const limits = { hourly: 100, daily: 1200 };
  let total = 0;
  for (let h = 0; h < 48; h++) {
    const perHour = h % 24 < 8 ? 2 : 120;   // night: 2 rides/h, day: 2 a minute
    for (let m = 0; m < perHour; m++) {
      if ((await sender.send(() => sock, [g(1)], `r${h}-${m}`, 'L', [], limits)).sent && h >= 24) total++;
      advance(3_600_000 / perHour);
    }
  }
  assert.ok(total > 1000 && sender.usage().day <= 1200, `second day ${total}, last 24h ${sender.usage().day}`);
});
