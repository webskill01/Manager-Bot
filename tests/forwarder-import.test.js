import test from 'node:test';
import assert from 'node:assert/strict';
import { toForwarderConfig } from '../scripts/import-forwarder.js';

const g = (n) => `1000000000000000${n}@g.us`;

test('multibot config → pipelines, cities renamed, sources all, starts disabled', () => {
  const old = {
    brandingSuffixes: ['- 🚗 Forwarded Duty 🚗'],
    sourceGroupIds: [g(90)],
    pipelines: [{ name: 'p', cityScope: ['Delhi', 'gurgaon', 'Hamirpur', 'Bilaspur', '*'], targetGroups: [g(1)] }],
  };
  const c = toForwarderConfig(old, { paused: true, disabledTargets: [g(1)], alwaysOn: [] });
  assert.equal(c.mode, 'pipelines');
  assert.equal(c.enabled, false);
  assert.equal(c.sources, 'all');
  assert.deepEqual(c.sourceGroupIds, [g(90)]);
  assert.deepEqual(c.pipelines[0].cityScope, ['Delhi', 'Gurugram', 'Hamirpur (HP)', 'Bilaspur (HP)', '*']);
  assert.equal(c.paused, true);
  assert.deepEqual(c.disabledTargets, [g(1)]);
});

test('oracle config → paths, cityTargetGroups keys renamed, no runtime → defaults', () => {
  const old = {
    botPhone: '910000000000', brandingSuffixes: [], sourceGroupIds: [g(90)],
    freeCommonGroupId: g(10), paidCommonGroupId: [g(11)],
    cityTargetGroups: { Gurgaon: g(20), Delhi: g(21) },
  };
  const c = toForwarderConfig(old);
  assert.equal(c.mode, 'paths');
  assert.deepEqual(c.cityTargetGroups, { Gurugram: g(20), Delhi: g(21) });
  assert.equal(c.freeCommonGroupId, g(10));
  assert.deepEqual(c.paidCommonGroupId, [g(11)]);
  assert.equal(c.paused, false);
  assert.equal(c.botPhone, undefined, 'only routing fields are carried over');
});

test('unknown shape is refused', () => {
  assert.throws(() => toForwarderConfig({ sourceGroupIds: [] }), /pipelines|cityTargetGroups/);
});

test('no per-format limits: every bot gets the 100/h, 1200/day default', () => {
  assert.equal(toForwarderConfig({ freeCommonGroupId: g(10), paidCommonGroupId: [], cityTargetGroups: {} }).limits, undefined);
  assert.equal(toForwarderConfig({ pipelines: [] }).limits, undefined);
});
