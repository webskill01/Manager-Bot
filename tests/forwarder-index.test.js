import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createForwarder } from '../core/forwarder/index.js';

const g = (n) => `1000000000000000${n}@g.us`;
const quiet = () => {
  const lines = [];
  const rec = (lvl) => (m) => lines.push(`${lvl} ${m}`);
  return { lines, info: rec('info'), warn: rec('warn'), error: rec('error') };
};
const env = { FORWARDER_URL: 'https://api.example', FORWARDER_TOKEN: 'tok' };
const baseCfg = {
  enabled: true, mode: 'pipelines', sources: 'own', sourceGroupIds: [g(90)],
  brandingSuffixes: ['- 🚗 Forwarded Duty 🚗'],
  pipelines: [{ name: 'ncr', cityScope: ['Delhi'], targetGroups: [g(1)] }],
};
const ride = (o = {}) => ({ id: Math.random().toString(36), rawText: 'need cab delhi', pickupCity: 'Delhi', sourceGroupId: g(90), ...o });

function setup(cfg = baseCfg, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwd-'));
  if (cfg) fs.writeFileSync(path.join(dir, 'forwarder.json'), JSON.stringify(cfg));
  const log = quiet();
  const intakes = [];
  const sends = [];
  const fwd = createForwarder({
    botDir: dir, log, env: opts.env || env, watch: false,
    getSock: () => opts.sock === undefined ? { user: { id: 'x' } } : opts.sock,
    warmingUp: () => !!opts.warm,
    intakeFactory: (o) => { const it = { o, stopped: false, start: async () => {}, stop() { this.stopped = true; }, status: () => opts.status || { connected: true } }; intakes.push(it); return it; },
    now: opts.now || Date.now, random: opts.random || (() => 0.99), schedule: opts.schedule || ((fn) => fn()),
    blocked: { rideKeywords: ['need', 'cab'], ignoreKeywords: [], blockedPhoneNumbers: [], blockedSenders: [], mutedPickups: [] },
    sender: { send: opts.send || (async (_gs, targets, text) => { sends.push({ targets, text }); return { sent: targets.length, total: targets.length }; }) },
  });
  const write = (c) => { fs.writeFileSync(path.join(dir, 'forwarder.json'), JSON.stringify(c)); fwd.reload(); };
  return { fwd, log, intakes, sends, write };
}

test('missing forwarder.json or enabled:false → no intake at all', () => {
  const a = setup(null); a.fwd.start();
  assert.equal(a.intakes.length, 0);
  const b = setup({ ...baseCfg, enabled: false }); b.fwd.start();
  assert.equal(b.intakes.length, 0);
});

test('enabled → one intake, opened only after start(); hot-reload switches it off and on', () => {
  const s = setup();
  assert.equal(s.intakes.length, 0, 'not before the socket is open');
  s.fwd.start(); s.fwd.start();
  assert.equal(s.intakes.length, 1);
  s.write({ ...baseCfg, enabled: false });
  assert.equal(s.intakes[0].stopped, true);
  s.write(baseCfg);
  assert.equal(s.intakes.length, 2);
});

test('routes a ride to its targets', async () => {
  const s = setup(); s.fwd.start();
  await s.fwd.handle(ride());
  assert.deepEqual(s.sends[0].targets, [g(1)]);
  assert.equal(s.fwd.stats().sent, 1);
});

test('sources own: rides from other groups are skipped; "all" lets them through', async () => {
  const s = setup(); s.fwd.start();
  await s.fwd.handle(ride({ sourceGroupId: g(91) }));
  assert.equal(s.sends.length, 0);
  assert.equal(s.fwd.stats().skipped.source, 1);
  s.write({ ...baseCfg, sources: 'all' });
  await s.fwd.handle(ride({ sourceGroupId: g(91) }));
  assert.equal(s.sends.length, 1);
});

test('hot-reloaded paused / disabledTargets apply to the next ride', async () => {
  const s = setup(); s.fwd.start();
  s.write({ ...baseCfg, paused: true });
  await s.fwd.handle(ride());
  assert.equal(s.fwd.stats().skipped.paused, 1);
  s.write({ ...baseCfg, disabledTargets: [g(1)] });
  await s.fwd.handle(ride({ rawText: 'other' }));
  assert.equal(s.fwd.stats().skipped.noTargets, 1);
  assert.equal(s.sends.length, 0);
});

test('same text within 2h is skipped (backstop), whitespace/case/branding ignored', async () => {
  const s = setup(); s.fwd.start();
  await s.fwd.handle(ride({ rawText: 'Need  cab delhi' }));
  await s.fwd.handle(ride({ rawText: 'need cab DELHI\n\n- 🚕 Forwarded Duty 🚕' }));
  assert.equal(s.sends.length, 1);
  assert.equal(s.fwd.stats().skipped.duplicate, 1);
});

test('a ride that sent nothing does not block a later copy', async () => {
  let n = 0;
  const s = setup(baseCfg, { send: async () => ({ sent: n++ ? 1 : 0, total: 1 }) }); s.fwd.start();
  await s.fwd.handle(ride());
  await s.fwd.handle(ride());
  assert.equal(n, 2);
});

test('offline socket or warm-up → skipped, never sent', async () => {
  const off = setup(baseCfg, { sock: null }); off.fwd.start();
  await off.fwd.handle(ride());
  assert.equal(off.fwd.stats().skipped.offline, 1);
  const warm = setup(baseCfg, { warm: true }); warm.fwd.start();
  await warm.fwd.handle(ride());
  assert.equal(warm.fwd.stats().skipped.warmup, 1);
  assert.equal(off.sends.length + warm.sends.length, 0);
});

test('error guard: a throwing sender never rejects out of handle()', async () => {
  const s = setup(baseCfg, { send: async () => { throw new Error('boom'); } }); s.fwd.start();
  await s.fwd.handle(ride());
  assert.equal(s.fwd.stats().errors, 1);
});

test('warns when a branding suffix is not in the fleet list', () => {
  const s = setup({ ...baseCfg, brandingSuffixes: ['- 🦄 New Stamp 🦄'] });
  assert.ok(s.log.lines.some((l) => l.startsWith('warn') && l.includes('🦄')));
});

test('city report names config cities no streamed ride has matched', async () => {
  const s = setup({ ...baseCfg, pipelines: [{ name: 'p', cityScope: ['Delhi', 'Kotakpur', '*'], targetGroups: [g(1)] }] });
  s.fwd.start();
  await s.fwd.handle(ride({ pickupCity: 'delhi' }));
  assert.deepEqual(s.fwd.unmatchedCities(), ['Kotakpur']);
});

test('rides from the stream are handled one at a time — two never send in overlap', async () => {
  let active = 0, maxActive = 0;
  const order = [];
  const s = setup(baseCfg, { send: async (_g, _t, text) => {
    active++; maxActive = Math.max(maxActive, active); order.push(`start ${text}`);
    await new Promise((r) => setTimeout(r, 15));
    order.push(`end ${text}`); active--;
    return { sent: 1, total: 1 };
  } });
  s.fwd.start();
  const onRide = s.intakes[0].o.onRide;
  onRide(ride({ rawText: 'one' }));
  onRide(ride({ rawText: 'two' }));
  await s.fwd.idle();
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ['start one', 'end one', 'start two', 'end two']);
});

test('a ride that went stale while queued is skipped before sending', async () => {
  const s = setup(); s.fwd.start();
  await s.fwd.handle(ride({ receivedAt: new Date(Date.now() - 2.5 * 60e3).toISOString() }));
  assert.equal(s.fwd.stats().skipped.stale, 1);
  assert.equal(s.sends.length, 0);
});

test('per-bot limits from forwarder.json reach the sender (default 100/1200)', async () => {
  const seen = [];
  const s = setup({ ...baseCfg, limits: { hourly: 100, daily: 2400 } }, { send: async (...a) => { seen.push(a[5]); return { sent: 1, total: 1 }; } });
  s.fwd.start();
  await s.fwd.handle(ride({ rawText: 'x1' }));
  s.write(baseCfg);
  await s.fwd.handle(ride({ rawText: 'x2' }));
  assert.deepEqual(seen, [{ hourly: 100, daily: 2400 }, { hourly: 100, daily: 1200 }]);
});

test('skipChance: a skipped ride is not sent and its other copies stay skipped', async () => {
  const s = setup({ ...baseCfg, skipChance: 0.3 }, { random: () => 0.2 }); s.fwd.start();
  await s.fwd.handle(ride());
  await s.fwd.handle(ride());
  assert.equal(s.sends.length, 0);
  assert.equal(s.fwd.stats().skipped.variety, 1);
  assert.equal(s.fwd.stats().skipped.duplicate, 1);
  const k = setup({ ...baseCfg, skipChance: 0.3 }, { random: () => 0.5 }); k.fwd.start();
  await k.fwd.handle(ride());
  assert.equal(k.sends.length, 1);
});

test('jitter: each ride waits a random hold from jitterMs (default 0–10s) before queueing', () => {
  const waits = [];
  const s = setup(baseCfg, { random: () => 0.5, schedule: (_fn, ms) => waits.push(ms) }); s.fwd.start();
  s.intakes[0].o.onRide(ride());
  s.write({ ...baseCfg, jitterMs: [1000, 3000] });
  s.intakes.at(-1).o.onRide(ride());
  assert.deepEqual(waits, [5000, 2000]);
});

const waMsg = (text, jid = g(90), at = Date.now()) => ({ key: { id: Math.random().toString(36), remoteJid: jid, fromMe: false, participant: '919000000099@s.whatsapp.net' },
  messageTimestamp: Math.floor(at / 1000), message: { conversation: text } });

test('fallback: WhatsApp sources are read only after the stream has been down 60s', async () => {
  let t = Date.now();
  const status = { connected: true };
  const s = setup({ ...baseCfg, sources: 'all' }, { now: () => t, status }); s.fwd.start();
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi 9876543210')] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 0, 'stream up → WhatsApp messages ignored');
  status.connected = false; t += 30e3;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi 9876543211')] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 0, 'within grace');
  t += 31e3;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi 9876543212'), waMsg('Need cab Delhi 9876543213', g(91))] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 1, 'own source only, even with sources "all"');
  assert.equal(s.fwd.stats().fallback, true);
  status.connected = true;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi 9876543214')] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 1, 'back to the stream');
});

test('fallback: no FORWARDER_URL → WhatsApp sources from the start; disabled → nothing', async () => {
  const s = setup(baseCfg, { env: {} }); s.fwd.start();
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi 9876543210')] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 1);
  assert.equal(s.intakes.length, 0);
  const none = setup({ ...baseCfg, enabled: false }); none.fwd.start();
  none.fwd.onUpsert({ messages: [waMsg('Need cab Delhi 9876543210')] });
  await none.fwd.idle();
  assert.equal(none.sends.length, 0);
});

test('fallback: a connected but silent feed (10 min, daytime IST) also switches to WhatsApp; a ride switches back', async () => {
  let t = Date.parse('2026-12-01T06:30:00Z');   // 12:00 IST
  const s = setup(baseCfg, { now: () => t, status: { connected: true } }); s.fwd.start();
  t += 9 * 60e3;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi to Agra 9876543210', g(90), t)] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 0, '9 min quiet is fine');
  t += 2 * 60e3;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi to Agra 9876543211', g(90), t)] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 1, '11 min quiet → fallback');
  s.intakes[0].o.onRide(ride({ rawText: 'from the app' }));
  await s.fwd.idle();
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi to Agra 9876543212', g(90), t)] });
  await s.fwd.idle();
  assert.deepEqual(s.sends.map((x) => x.text), ['Need cab Delhi to Agra 9876543211', 'from the app']);
});

test('fallback: at night (23:00–07:00 IST) the feed may be silent 30 min before switching', async () => {
  let t = Date.parse('2026-12-01T20:30:00Z');   // 02:00 IST
  const s = setup(baseCfg, { now: () => t, status: { connected: true } }); s.fwd.start();
  t += 25 * 60e3;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi to Agra 9876543210', g(90), t)] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 0, '25 min quiet at night is normal');
  t += 6 * 60e3;
  s.fwd.onUpsert({ messages: [waMsg('Need cab Delhi to Agra 9876543211', g(90), t)] });
  await s.fwd.idle();
  assert.equal(s.sends.length, 1, '31 min quiet → fallback');
});
