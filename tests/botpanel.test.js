import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createBotPanel } from '../botpanel/server.js';

const PW = 'correct horse battery';
const calls = [];
const fakeFetch = async (url, o) => {
  calls.push({ url, o });
  if (url.startsWith('http://down')) throw Object.assign(new Error('x'), { name: 'TimeoutError' });
  if (o.headers['x-panel-token'] !== 'tok') return new Response('{"error":"unauthorized"}', { status: 401 });
  if (url.endsWith('/admin/reconnect')) return new Response('{"error":"Logged out"}', { status: 409 });
  if (url.endsWith('/admin/qr')) return Response.json({ image: 'data:x', at: 1 });
  if (url.endsWith('/admin/reset')) return Response.json({ ok: true, result: 'baileys_auth.reset-x' });
  if (url.endsWith('/admin/pair')) return Response.json({ ok: true, result: 'PAIR-' + JSON.parse(o.body).number });
  if (url.endsWith('/admin/forwarder') && JSON.parse(o.body).bad) return new Response('{"error":"invalid bad"}', { status: 400 });
  return Response.json(url.endsWith('/admin/state') ? { connected: true } : { settings: JSON.parse(o.body) });
};

async function start() {
  const auditFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-')), 'audit.log');
  const app = createBotPanel({ password: PW, token: 'tok', bots: { 'bot-a': 'http://a', 'bot-b': 'http://down' }, auditFile, secure: false, fetchImpl: fakeFetch });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let cookie = '';
  const call = async (p, body, type = 'application/json') => {
    const res = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { cookie, ...(body && { 'content-type': type }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  return { srv, call, auditFile };
}

test('login: wrong password refused, right one gets a session; everything else needs it', async () => {
  const { srv, call } = await start();
  try {
    assert.equal((await call('/api/bots')).status, 401);
    assert.equal((await call('/api/login', { password: 'nope' })).status, 401);
    assert.equal((await call('/api/login', { password: PW })).status, 200);
    assert.deepEqual((await call('/api/me')).data.bots, ['bot-a', 'bot-b']);
    await call('/api/logout', {});
    assert.equal((await call('/api/me')).status, 401);
  } finally { srv.close(); }
});

test('bots: each bot answered or marked down; controls proxy with the token; audit kept', async () => {
  const { srv, call, auditFile } = await start();
  try {
    await call('/api/login', { password: PW });
    const { data } = await call('/api/bots');
    assert.deepEqual(data.bots[0], { name: 'bot-a', ok: true, state: { connected: true } });
    assert.equal(data.bots[1].ok, false);
    assert.match(data.bots[1].error, /timeout/);
    assert.equal((await call('/api/bots/bot-a/forwarder', { paused: true })).data.settings.paused, true);
    assert.equal((await call('/api/bots/bot-a/forwarder', { bad: 1 })).status, 400);
    assert.equal((await call('/api/bots/constructor/restart', {})).status, 404, 'only configured bots');
    assert.equal((await call('/api/bots/bot-a/restart', {})).status, 200);
    assert.equal((await call('/api/bots/bot-a/restart', {}, 'text/plain')).status, 415, 'JSON only (CSRF)');
    await new Promise((r) => setTimeout(r, 50));
    assert.match(fs.readFileSync(auditFile, 'utf8'), /settings \| bot-a \| \{"paused":true\}[\s\S]*restart \| bot-a/);
    assert.equal((await call('/api/audit')).data.lines[0].action, 'restart');
  } finally { srv.close(); }
});

test('login is rate limited per IP', async () => {
  const { srv, call } = await start();
  try {
    for (let i = 0; i < 5; i++) await call('/api/login', { password: 'nope' });
    assert.equal((await call('/api/login', { password: PW })).status, 429);
  } finally { srv.close(); }
});

test('session actions proxy to the bot: reset (audited with the backup name), QR, pair, reconnect error passes through', async () => {
  const { srv, call, auditFile } = await start();
  try {
    await call('/api/login', { password: PW });
    assert.equal((await call('/api/bots/bot-a/session/reset', {})).data.result, 'baileys_auth.reset-x');
    assert.equal((await call('/api/bots/bot-a/qr')).data.image, 'data:x');
    assert.equal((await call('/api/bots/bot-a/session/pair', { number: '9000000000', extra: 1 })).data.result, 'PAIR-9000000000');
    const rc = await call('/api/bots/bot-a/session/reconnect', {});
    assert.equal(rc.status, 409);
    assert.match(rc.data.error, /Logged out/);
    assert.equal((await call('/api/bots/bot-a/session/wipe', {})).status, 404);
    await new Promise((r) => setTimeout(r, 50));
    assert.match(fs.readFileSync(auditFile, 'utf8'), /reset | bot-a | keys kept as baileys_auth.reset-x/);
  } finally { srv.close(); }
});
