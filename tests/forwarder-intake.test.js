import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntake } from '../core/forwarder/intake.js';

const log = { info: () => {}, warn: () => {}, error: () => {} };
const T0 = Date.parse('2026-12-01T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString().replace('Z', '123Z'); // µs, like the API
const item = (id, at = T0 + 3000) => ({ id, rawText: 'need cab', receivedAt: iso(at) });
const sse = (r) => `event: ride\ndata: ${JSON.stringify(r)}\n\n`;
const enc = (s) => new TextEncoder().encode(s);

// fetch fake: each call to the stream URL consumes the next scripted body.
function harness({ streams = [], pages = [], status = 200, now = T0 + 2000, watchdogMs, catchUpStatus } = {}) {
  const calls = [];
  const got = [];
  const sleeps = [];
  let intake;
  const fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (status !== 200) return { ok: false, status };
    if (url.includes('/rides/stream')) {
      const chunks = streams.shift();
      if (!chunks) { intake.stop(); return { ok: false, status: 503 }; }
      return { ok: true, status: 200, body: typeof chunks === 'function' ? chunks(opts.signal) : chunks.map(enc) };
    }
    if (catchUpStatus) return { ok: false, status: catchUpStatus };
    return { ok: true, status: 200, json: async () => ({ success: true, data: pages.shift() || { items: [], nextCursor: null } }) };
  };
  intake = createIntake({
    url: 'https://api.example', token: 'tok', fetch, log, now: () => now,
    onRide: (r) => got.push(r.id),
    sleep: async (ms) => { sleeps.push(ms); if (sleeps.length > 5) intake.stop(); },
    limit: 2, watchdogMs,
  });
  return { intake, calls, got, sleeps };
}

test('parses SSE split across chunks, ignores pings, sends the token', async () => {
  const whole = `: connected\n\n${sse(item('a'))}: ping\n\n${sse(item('b'))}`;
  const h = harness({ streams: [[whole.slice(0, 17), whole.slice(17, 40), whole.slice(40)]] });
  await h.intake.start();
  assert.deepEqual(h.got, ['a', 'b']);
  assert.equal(h.calls[0].headers['x-forwarder-token'], 'tok');
});

test('dedups by id across catch-up and stream', async () => {
  const h = harness({
    pages: [{ items: [item('a')], nextCursor: 'c1' }],
    streams: [[sse(item('a')) + sse(item('b'))]],
  });
  await h.intake.start();
  assert.deepEqual(h.got, ['a', 'b']);
});

test('drops rides received before start and rides older than 5 minutes', async () => {
  const start = T0 + 10 * 60e3;
  const h = harness({
    now: start,
    streams: [[sse(item('old', start - 6 * 60e3)) + sse(item('pre', start - 1000)) + sse(item('ok', start + 1))]],
  });
  await h.intake.start();
  assert.deepEqual(h.got, ['ok']);
});

test('catch-up pages while full, then reuses the cursor on the next reconnect', async () => {
  const h = harness({
    pages: [
      { items: [item('a'), item('b')], nextCursor: 'c1' },
      { items: [item('c')], nextCursor: 'c2' },
      { items: [], nextCursor: 'c2' },
    ],
    streams: [[''], ['']],
  });
  await h.intake.start();
  const catchUps = h.calls.filter((c) => !c.url.includes('/stream')).map((c) => new URL(c.url).searchParams.get('after'));
  // connect 1: null (full page) → c1 (short); connect 2: from c2. Connect 3's stream fails,
  // so it never catches up.
  assert.deepEqual(catchUps, [null, 'c1', 'c2']);
  assert.deepEqual(h.got, ['a', 'b', 'c']);
});

test('401 backs off 10 minutes (bad tokens lock the IP out)', async () => {
  const h = harness({ status: 401 });
  await h.intake.start();
  assert.equal(h.sleeps[0], 10 * 60e3);
});

test('a silent stream is aborted by the watchdog and reconnects', async () => {
  const silent = (signal) => ({
    async *[Symbol.asyncIterator]() {
      await new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
    },
  });
  const h = harness({ streams: [silent], watchdogMs: 20 });
  await h.intake.start();
  assert.ok(h.calls.filter((c) => c.url.includes('/stream')).length >= 2, 'reconnected');
});

test('stream opens BEFORE catch-up, so a ride published in between is not lost', async () => {
  // 'gap' was published after the old stream died; only catch-up has it.
  const h = harness({ pages: [{ items: [item('gap')], nextCursor: 'c1' }], streams: [[sse(item('live'))]] });
  await h.intake.start();
  assert.ok(h.calls[0].url.includes('/rides/stream'), 'first call is the stream');
  assert.ok(!h.calls[1].url.includes('/stream'), 'catch-up follows the open stream');
  assert.deepEqual(h.got.sort(), ['gap', 'live']);
});

test('a failing catch-up does not take the live stream down', async () => {
  const h = harness({ catchUpStatus: 500, streams: [[sse(item('live'))]] });
  await h.intake.start();
  assert.deepEqual(h.got, ['live']);
  assert.ok(h.calls.some((c) => !c.url.includes('/stream')), 'catch-up was attempted');
});
