import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { createForwarder } from '../core/forwarder/index.js';
import { createSender } from '../core/forwarder/sender.js';
import { mountAdmin } from '../core/adminApi.js';

const g = (n) => `1000000000000000${n}@g.us`;
const log = { info() {}, warn() {}, error() {} };
const cfg = {
  _comment: 'kept', enabled: true, mode: 'pipelines', sources: 'all', sourceGroupIds: [g(90)],
  pipelines: [{ name: 'ncr', cityScope: ['Delhi'], targetGroups: [g(1), g(2)] }, { name: 'mix', cityScope: ['*'], targetGroups: [g(2)] }],
};

function fwd(c = cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwdadm-'));
  fs.writeFileSync(path.join(dir, 'forwarder.json'), JSON.stringify(c));
  const f = createForwarder({ botDir: dir, log, watch: false, getSock: () => null, env: {}, sender: { send: async () => ({ sent: 0 }), usage: () => ({ day: 3 }) }, blocked: undefined });
  return { f, file: path.join(dir, 'forwarder.json') };
}

test('targets list every group with the pipelines that lead there; paths mode too', () => {
  assert.deepEqual(fwd().f.targets(), [{ jid: g(1), via: ['ncr'] }, { jid: g(2), via: ['ncr', 'mix'] }]);
  const p = fwd({ mode: 'paths', paidCommonGroupId: [g(5)], cityTargetGroups: { Delhi: g(6) }, freeCommonGroupId: g(7) }).f;
  assert.deepEqual(p.targets().map((t) => t.via[0]), ['paid', 'Delhi', 'free']);
});

test('update writes valid settings back (other keys kept) and applies them', () => {
  const { f, file } = fwd();
  const s = f.update({ paused: true, skipChance: 0.25, limits: { hourly: 50, daily: 600 }, disabledTargets: [g(2)] });
  assert.equal(s.paused, true);
  assert.equal(s.skipChance, 0.25);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk._comment, 'kept');
  assert.deepEqual(disk.disabledTargets, [g(2)]);
  assert.equal(f.stats().paused, true);
  assert.deepEqual(f.stats().usage, { day: 3 });
});

test('update refuses unknown keys, bad values and groups that are not targets — and writes nothing', () => {
  const { f, file } = fwd();
  const before = fs.readFileSync(file, 'utf8');
  for (const bad of [{ pipelines: [] }, { skipChance: 1 }, { limits: { hourly: 0, daily: 10 } }, { jitterMs: [5000, 10] }, { disabledTargets: [g(9)] }, { enabled: 'yes' }, { sources: 'some' }]) {
    assert.throws(() => f.update(bad), undefined, JSON.stringify(bad));
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('sender usage: rides in the last hour/day, 24 hourly buckets, per-group sends', async () => {
  let t = 10 * 3600e3;
  const s = createSender({ log, sleep: async () => {}, now: () => t, random: () => 0.5 });
  const sock = { user: { id: 'x' }, sendMessage: async () => {} };
  await s.send(() => sock, [g(1), g(2)], 'need cab', 'x');
  t += 2 * 3600e3;
  await s.send(() => sock, [g(1)], 'need taxi', 'x');
  const u = s.usage();
  assert.equal(u.hour, 1);
  assert.equal(u.day, 2);
  assert.equal(u.byHour[23], 1);
  assert.equal(u.byHour[21], 1);
  assert.deepEqual(u.perTarget, { [g(1)]: 2, [g(2)]: 1 });
});

async function serve(opts) {
  const app = express();
  mountAdmin(app, { log, getSock: () => ({ user: { id: 'x' }, groupFetchAllParticipating: async () => ({ [g(1)]: { id: g(1), subject: 'Delhi Taxi' } }) }), health: () => ({ connected: true }), ...opts });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, { token = 'secret-token', body } = {}) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'x-panel-token': token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { srv, call };
}

test('admin API: wrong token → 401, state has names, patch applies, bad patch → 400, restart exits', async () => {
  const { f } = fwd();
  let exited = 0;
  const { srv, call } = await serve({ token: 'secret-token', forwarder: f, exit: () => exited++ });
  try {
    assert.equal((await call('/admin/state', { token: 'nope' })).status, 401);
    const st = await (await call('/admin/state')).json();
    assert.equal(st.connected, true);
    assert.deepEqual(st.targets[0], { jid: g(1), via: ['ncr'], name: 'Delhi Taxi', member: true });
    assert.equal(st.targets[1].member, false, 'not in that group any more');
    assert.equal((await (await call('/admin/forwarder', { body: { paused: true } })).json()).settings.paused, true);
    assert.equal((await call('/admin/forwarder', { body: { pipelines: [] } })).status, 400);
    await call('/admin/restart', { body: {} });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(exited, 1);
  } finally { srv.close(); }
});

test('admin API is not mounted without PANEL_TOKEN', async () => {
  const { srv, call } = await serve({ token: undefined, forwarder: fwd().f });
  try { assert.equal((await call('/admin/state')).status, 404); } finally { srv.close(); }
});

test('admin API session actions: reconnect, reset, pair, QR, warm-up; errors come back as 409', async () => {
  const done = [];
  const session = {
    reconnect: () => { throw new Error('Logged out by WhatsApp'); },
    reset: () => { done.push('reset'); return 'baileys_auth.reset-x'; },
    endWarmup: () => done.push('warm'),
    pair: async (n) => `CODE-${n}`,
    qr: async () => (done.includes('reset') ? { image: 'data:image/png;base64,x', at: 1 } : null),
  };
  const { srv, call } = await serve({ token: 'secret-token', forwarder: fwd().f, session });
  try {
    const rc = await call('/admin/reconnect', { body: {} });
    assert.equal(rc.status, 409);
    assert.match((await rc.json()).error, /Logged out/);
    assert.equal((await call('/admin/qr')).status, 404);
    assert.equal((await (await call('/admin/reset', { body: {} })).json()).result, 'baileys_auth.reset-x');
    assert.equal((await (await call('/admin/qr')).json()).image.slice(0, 10), 'data:image');
    assert.equal((await (await call('/admin/pair', { body: { number: '9000000000' } })).json()).result, 'CODE-9000000000');
    await call('/admin/warmup/end', { body: {} });
    assert.deepEqual(done, ['reset', 'warm']);
    assert.equal((await call('/admin/reset', { token: 'bad', body: {} })).status, 401);
  } finally { srv.close(); }
});
