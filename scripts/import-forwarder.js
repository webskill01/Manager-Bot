#!/usr/bin/env node
// Old forwarder config → bots/<bot>/forwarder.json (gitignored: it holds group ids).
//
//   node scripts/import-forwarder.js <old-config.json> <bot> [old-runtime.json] [--force]
//
// Accepts a multibot config (pipelines) or an oracle-v2 config (cityTargetGroups). Writes
// sources:"all" (every app ride, routed by city) and keeps the old sourceGroupIds for the
// WhatsApp fallback; carries the runtime.json controls over, renames cities to EaseCab
// canonical names, and always writes enabled:false.
// Cutover flips that by hand, one number at a time.
// Get the live configs read-only via ssh: the old panels edit them, so local copies go stale.

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { CITY_RENAMES } from '../core/forwarder/fallback.js';

const rename = (c) => CITY_RENAMES[String(c).trim().toLowerCase()] || c;

export function toForwarderConfig(old, runtime = {}) {
  const base = {
    enabled: false,
    sources: 'all',
    paused: runtime.paused === true,
    disabledTargets: runtime.disabledTargets || [],
    alwaysOn: runtime.alwaysOn || [],
    brandingSuffixes: old.brandingSuffixes || [],
    sourceGroupIds: old.sourceGroupIds || [],
  };
  if (Array.isArray(old.pipelines)) {
    return { ...base, mode: 'pipelines', pipelines: old.pipelines.map((p) => ({
      name: p.name, cityScope: p.cityScope.map(rename), targetGroups: p.targetGroups,
    })) };
  }
  if (old.cityTargetGroups) {
    return { ...base, mode: 'paths',
      freeCommonGroupId: old.freeCommonGroupId,
      paidCommonGroupId: [].concat(old.paidCommonGroupId || []),
      cityTargetGroups: Object.fromEntries(Object.entries(old.cityTargetGroups).map(([c, g]) => [rename(c), g])),
    };
  }
  throw new Error('not a forwarder config: needs pipelines (multibot) or cityTargetGroups (oracle)');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2).filter((a) => a !== '--force');
  const [oldPath, bot, runtimePath] = args;
  if (!oldPath || !bot) {
    console.error('usage: node scripts/import-forwarder.js <old-config.json> <bot> [old-runtime.json] [--force]');
    process.exit(1);
  }
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const out = path.join(root, 'bots', bot, 'forwarder.json');
  if (!fs.existsSync(path.dirname(out))) { console.error(`no such bot dir: bots/${bot}`); process.exit(1); }
  if (fs.existsSync(out) && !process.argv.includes('--force')) { console.error(`${out} exists — pass --force to overwrite`); process.exit(1); }
  const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  const cfg = toForwarderConfig(read(oldPath), runtimePath ? read(runtimePath) : {});
  fs.writeFileSync(out, JSON.stringify(cfg, null, 2) + '\n');
  const groups = cfg.mode === 'paths' ? Object.keys(cfg.cityTargetGroups).length : cfg.pipelines.length;
  console.log(`wrote ${out}: mode=${cfg.mode}, ${cfg.sourceGroupIds.length} sources, ${groups} ${cfg.mode === 'paths' ? 'city groups' : 'pipelines'}, enabled=false`);
}
