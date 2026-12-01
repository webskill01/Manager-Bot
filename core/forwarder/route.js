// Ride → target groups. Pure: no I/O, no clock, no randomness.
//
// Ported as-is from the two old forwarders, except that cities now come from the
// EaseCab API (canonical names) instead of being re-extracted from the text:
//   "pipelines" = whatsapp-taxi-bot-multibot core/router.js (pickup OR drop, "*" wildcard)
//   "paths"     = whatsapp-taxi-bot-oracle-v2 core/router.js (pickup only, PathA/PathB)
// The old text gates (keywords, phone, blocked numbers) are gone on purpose: the app
// applies them once at ingest.

const lc = (s) => String(s || '').trim().toLowerCase();

// "own" (default) keeps today's volume: only the bot's old source groups, plus the free
// common group, which is oracle's PathB source. "all" must be set explicitly.
export function acceptSource(ride, cfg) {
  if (cfg.sources === 'all') return true;
  const id = ride.sourceGroupId;
  return (cfg.sourceGroupIds || []).includes(id) || (!!id && id === cfg.freeCommonGroupId);
}

function pipelineTargets(ride, cfg) {
  const cities = [lc(ride.pickupCity), lc(ride.dropCity)].filter(Boolean);
  const hit = (cfg.pipelines || []).filter((p) =>
    p.cityScope.includes('*') || p.cityScope.some((c) => cities.includes(lc(c))));
  if (!hit.length) return { label: 'none', targets: [], reason: 'noMatch' };
  return { label: hit.map((p) => p.name).join('+'), targets: hit.flatMap((p) => p.targetGroups) };
}

function pathTargets(ride, cfg) {
  const groups = cfg.cityTargetGroups || {};
  const city = Object.keys(groups).find((c) => lc(c) === lc(ride.pickupCity)) || null;
  const cityGroup = city ? [groups[city]] : [];
  const tag = city || 'noCity';
  // PathB: rides posted in the free common group → city group (+ always-on) only.
  // Paid is excluded and free never gets its own ride back (oracle processPathB).
  if (ride.sourceGroupId && ride.sourceGroupId === cfg.freeCommonGroupId) {
    const alwaysOn = cfg.alwaysOn || [];
    if (!cityGroup.length && !alwaysOn.length) return { label: `PathB-${tag}`, targets: [], reason: 'noCity' };
    return { label: `PathB-${tag}`, targets: [...cityGroup, ...alwaysOn] };
  }
  // PathA: any other source → paid[] + city group + free (oracle processPathA).
  return { label: `PathA-${tag}`, targets: [...(cfg.paidCommonGroupId || []), ...cityGroup, cfg.freeCommonGroupId].filter(Boolean) };
}

// Returns { label, targets, reason? }. Empty targets always carry a reason.
export function routeRide(ride, cfg) {
  const r = cfg.mode === 'paths' ? pathTargets(ride, cfg) : pipelineTargets(ride, cfg);
  if (!r.targets.length) return r;

  let targets = [...new Set(r.targets)];
  // Paused: only the pinned always-on groups still get rides (oracle filterDisabledTargets).
  if (cfg.paused) targets = targets.filter((t) => (cfg.alwaysOn || []).includes(t));
  const disabled = cfg.disabledTargets || [];
  // Never echo a ride into the group it was posted in.
  targets = targets.filter((t) => !disabled.includes(t) && t !== ride.sourceGroupId);

  if (!targets.length) return { ...r, targets, reason: cfg.paused ? 'paused' : 'noTargets' };
  return { ...r, targets };
}
