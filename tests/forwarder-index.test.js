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
    botDir: dir, log, env, watch: false,
    getSock: () => opts.sock === undefined ? { user: { id: 'x' } } : opts.sock,
    warmingUp: () => !!opts.warm,
    intakeFactory: (o) => { const it = { o, stopped: false, start: async () => {}, stop() { this.stopped = true; }, status: () => ({}) }; intakes.push(it); return it; },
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
  await s.fwd.handle(ride({ receivedAt: new Date(Date.now() - 6 * 60e3).toISOString() }));
  assert.equal(s.fwd.stats().skipped.stale, 1);
  assert.equal(s.sends.length, 0);
});

test('per-bot limits from forwarder.json reach the sender (default 200/2000)', async () => {
  const seen = [];
  const s = setup({ ...baseCfg, limits: { hourly: 100, daily: 2400 } }, { send: async (...a) => { seen.push(a[5]); return { sent: 1, total: 1 }; } });
  s.fwd.start();
  await s.fwd.handle(ride({ rawText: 'x1' }));
  s.write(baseCfg);
  await s.fwd.handle(ride({ rawText: 'x2' }));
  assert.deepEqual(seen, [{ hourly: 100, daily: 2400 }, { hourly: 200, daily: 2000 }]);
});
