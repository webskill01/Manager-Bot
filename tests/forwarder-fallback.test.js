import test from 'node:test';
import assert from 'node:assert/strict';
import { messageToRide } from '../core/forwarder/fallback.js';

const g = (n) => `1000000000000000${n}@g.us`;
const NOW = Date.parse('2026-12-01T10:00:00Z');
const blocked = { rideKeywords: ['need', 'cab', 'taxi'], ignoreKeywords: ['job vacancy'], blockedPhoneNumbers: ['9000000001'], blockedSenders: ['9000000002'], mutedPickups: ['pune'] };
const cfg = {
  mode: 'pipelines', sources: 'all', sourceGroupIds: [g(90)], brandingSuffixes: ['- 🚗 Forwarded Duty 🚗'],
  pipelines: [{ name: 'ncr', cityScope: ['Delhi', 'Gurugram'], targetGroups: [g(1)] }],
};
const msg = (text, o = {}) => ({
  key: { id: 'ABC', remoteJid: g(90), fromMe: false, participant: '919000000099@s.whatsapp.net', ...o.key },
  messageTimestamp: NOW / 1000,
  message: { conversation: text },
});
const opts = { blocked, ownNumber: '9000000098' };

test('a taxi message from an own source becomes a ride, cities in EaseCab names', () => {
  const r = messageToRide(msg('Need cab Gurgaon to Delhi 9876543210\n\n- 🚕 Forwarded Duty 🚕'), cfg, opts);
  assert.equal(r.ride.pickupCity, 'Gurugram');
  assert.equal(r.ride.dropCity, 'Delhi');
  assert.equal(r.ride.sourceGroupId, g(90));
  assert.equal(r.ride.receivedAt, new Date(NOW).toISOString());
  assert.equal(r.ride.fallback, true);
  assert.ok(!r.ride.rawText.includes('Forwarded'), 'incoming stamp stripped');
});

test('non-source group, DMs and own messages are ignored silently — even with sources "all"', () => {
  assert.equal(messageToRide(msg('Need cab Delhi 9876543210', { key: { remoteJid: g(91) } }), cfg, opts), null);
  assert.equal(messageToRide(msg('Need cab Delhi 9876543210', { key: { remoteJid: '919000000099@s.whatsapp.net' } }), cfg, opts), null);
  assert.equal(messageToRide(msg('Need cab Delhi 9876543210', { key: { fromMe: true } }), cfg, opts), null);
  assert.equal(messageToRide(msg('Need cab Delhi 9876543210', { key: { participant: '919000000098@s.whatsapp.net' } }), cfg, opts), null);
});

test('EaseCab gates: not a ride, do-not-forward, ignore phrase, no phone, no route, muted pickup, blocked', () => {
  const why = (text, o) => messageToRide(msg(text, o), cfg, opts)?.skip;
  assert.equal(why('hello everyone good morning'), 'notRide');
  assert.equal(why('Need cab Delhi to Gurgaon 9876543210 dont forward'), 'notRide');
  assert.equal(why('Need cab job vacancy Delhi 9876543210'), 'notRide');
  assert.equal(why('Need cab Delhi to Gurgaon now'), 'noPhone');
  assert.equal(why('Need cab urgent 9876543210'), 'noRoute');
  assert.equal(why('Need cab Pune to Delhi 9876543210'), 'mutedPickup');
  assert.equal(why('Need cab Amritsar to Jalandhar 9876543210'), undefined, 'a city outside the config still counts as a route');
  assert.equal(why('Need cab Delhi 9000000001'), 'blockedNumber');
  assert.equal(why('Need cab Delhi 9876543210', { key: { participant: '919000000002@s.whatsapp.net' } }), 'blockedSender');
});

test('paths mode: the free common group is a source too (PathB)', () => {
  const paths = { mode: 'paths', sourceGroupIds: [g(90)], freeCommonGroupId: g(10), cityTargetGroups: { 'Hamirpur (HP)': g(20) } };
  const r = messageToRide(msg('Need taxi from Hamirpur 9876543210', { key: { remoteJid: g(10) } }), paths, opts);
  assert.equal(r.ride.pickupCity, 'Hamirpur (HP)');
  assert.equal(r.ride.sourceGroupId, g(10));
});

test('image caption is read; empty bodies (stickers, reactions) are ignored', () => {
  const m = msg('');
  m.message = { imageMessage: { caption: 'Need cab Delhi 9876543210' } };
  assert.ok(messageToRide(m, cfg, opts).ride);
  assert.equal(messageToRide(msg(''), cfg, opts), null);
});
