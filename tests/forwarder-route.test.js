import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptSource, routeRide } from '../core/forwarder/route.js';

// Fake ids only — this repo is public.
const g = (n) => `1000000000000000${n}@g.us`;
const ride = (o = {}) => ({ id: 'r1', rawText: 'need cab', pickupCity: null, dropCity: null, sourceGroupId: g(99), ...o });
const sorted = (a) => [...a].sort();

// ── pipelines (multibot core/router.js) ──────────────────────────────────────
const pipes = {
  mode: 'pipelines',
  pipelines: [
    { name: 'ncr', cityScope: ['Delhi', 'Gurugram'], targetGroups: [g(1)] },
    { name: 'pb', cityScope: ['Patiala'], targetGroups: [g(2), g(1)] },
    { name: 'mix', cityScope: ['*'], targetGroups: [g(3)] },
  ],
};

test('pipelines: wildcard matches a ride with no city at all', () => {
  assert.deepEqual(routeRide(ride(), pipes).targets, [g(3)]);
});

test('pipelines: pickup OR drop city matches, case-insensitive', () => {
  assert.deepEqual(sorted(routeRide(ride({ pickupCity: 'gurugram' }), pipes).targets), [g(1), g(3)]);
  assert.deepEqual(sorted(routeRide(ride({ dropCity: 'Patiala' }), pipes).targets), sorted([g(2), g(1), g(3)]));
});

test('pipelines: several pipelines match → each group once', () => {
  const t = routeRide(ride({ pickupCity: 'Delhi', dropCity: 'Patiala' }), pipes).targets;
  assert.deepEqual(sorted(t), sorted([g(1), g(2), g(3)]));
});

test('pipelines: no pipeline matches → no targets, reason noMatch', () => {
  const r = routeRide(ride({ pickupCity: 'Shimla' }), { mode: 'pipelines', pipelines: [pipes.pipelines[0]] });
  assert.deepEqual(r.targets, []);
  assert.equal(r.reason, 'noMatch');
});

// ── paths (oracle core/router.js) ────────────────────────────────────────────
const paths = {
  mode: 'paths',
  freeCommonGroupId: g(10),
  paidCommonGroupId: [g(11), g(12)],
  cityTargetGroups: { Delhi: g(20), 'Hamirpur (HP)': g(21) },
};

test('PathA: paid[] + city group + free (pickup city)', () => {
  assert.deepEqual(sorted(routeRide(ride({ pickupCity: 'delhi' }), paths).targets), sorted([g(11), g(12), g(20), g(10)]));
});

test('PathA: drop city is ignored', () => {
  assert.deepEqual(sorted(routeRide(ride({ dropCity: 'Delhi' }), paths).targets), sorted([g(11), g(12), g(10)]));
});

test('PathA: no city → paid[] + free', () => {
  assert.deepEqual(sorted(routeRide(ride(), paths).targets), sorted([g(11), g(12), g(10)]));
});

test('PathB (from free common): city group only, paid excluded, never back to free', () => {
  const r = routeRide(ride({ sourceGroupId: g(10), pickupCity: 'Hamirpur (HP)' }), paths);
  assert.deepEqual(r.targets, [g(21)]);
  assert.equal(r.label.startsWith('PathB'), true);
});

test('PathB: no city and no alwaysOn → dropped (noCity)', () => {
  const r = routeRide(ride({ sourceGroupId: g(10), pickupCity: 'Shimla' }), paths);
  assert.deepEqual(r.targets, []);
  assert.equal(r.reason, 'noCity');
});

test('PathB: no city but alwaysOn → alwaysOn groups get it', () => {
  const r = routeRide(ride({ sourceGroupId: g(10) }), { ...paths, alwaysOn: [g(30)] });
  assert.deepEqual(r.targets, [g(30)]);
});

// ── runtime controls + self-target ───────────────────────────────────────────
test('disabledTargets are skipped', () => {
  assert.deepEqual(sorted(routeRide(ride(), { ...paths, disabledTargets: [g(11)] }).targets), sorted([g(12), g(10)]));
});

test('paused → only alwaysOn targets', () => {
  const r = routeRide(ride({ pickupCity: 'Delhi' }), { ...paths, paused: true, alwaysOn: [g(20)] });
  assert.deepEqual(r.targets, [g(20)]);
  const none = routeRide(ride(), { ...pipes, paused: true });
  assert.deepEqual(none.targets, []);
  assert.equal(none.reason, 'paused');
});

test('never sends a ride back to the group it came from', () => {
  // A ride posted in paid group 11 is PathA; 11 is also a PathA target.
  assert.deepEqual(sorted(routeRide(ride({ sourceGroupId: g(11) }), paths).targets), sorted([g(12), g(10)]));
});

// ── sources ──────────────────────────────────────────────────────────────────
test('sources "own" (default): only old source groups, plus freeCommon', () => {
  const cfg = { ...paths, sourceGroupIds: [g(50)] };
  assert.equal(acceptSource(ride({ sourceGroupId: g(50) }), cfg), true);
  assert.equal(acceptSource(ride({ sourceGroupId: g(10) }), cfg), true);
  assert.equal(acceptSource(ride({ sourceGroupId: g(51) }), cfg), false);
  assert.equal(acceptSource(ride({ sourceGroupId: g(51) }), { ...cfg, sources: 'own' }), false);
});

test('sources "all": every streamed ride', () => {
  assert.equal(acceptSource(ride({ sourceGroupId: g(51) }), { ...pipes, sources: 'all' }), true);
});
