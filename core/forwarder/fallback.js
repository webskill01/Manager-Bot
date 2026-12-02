// Fallback intake: while the EaseCab stream is down, the bot reads its OWN WhatsApp source
// groups again. Gates are EaseCab's own (./fallback/gates.js, same order as the app's
// processMessage) with the app's filter lists, so a ride passes here iff it would pass
// there. City matching is the old multibot matcher (./fallback/filter.js + cityAliases.js,
// copied unchanged). The result has the API's ride shape, so routing, limits, variety and
// the 2h duplicate check are shared with the API path.

import fs from 'fs';
import { extractCities, hasPhoneNumber } from './fallback/filter.js';
import { CITY_ALIASES } from './fallback/cityAliases.js';
import { isRideMessage, containsBlockedNumber, isBlockedSender, isMutedPickup } from './fallback/gates.js';
import { stripBranding, KNOWN_BRANDINGS } from './sender.js';

// Old names (the alias table's canonical names) ↔ EaseCab names used in forwarder.json.
export const CITY_RENAMES = { gurgaon: 'Gurugram', hamirpur: 'Hamirpur (HP)', bilaspur: 'Bilaspur (HP)' };
const BACK = Object.fromEntries(Object.entries(CITY_RENAMES).map(([o, n]) => [n.toLowerCase(), o[0].toUpperCase() + o.slice(1)]));
const toNew = (c) => (c ? CITY_RENAMES[c.toLowerCase()] || c : null);

// EaseCab ride_keyword seeds (= multibot/oracle requestKeywords); forwarder-blocked.json overrides.
const KEYWORDS = ['need', 'tu', 'pickup', 'pik', 'pick', 'urgent', 'carrier', 'time', 'drop', 'cab', 'car',
  'taxi', 'ride', 'sedan', 'sadan', 'crysta', 'dezire', 'honda', 'crunt', 'small', 'aura', 'suv', 'innova',
  'ertiga', 'dzire', 'etios', 'current', 'tempo', 'parcel', 'airport', 'outstation'];
// Every known city, so "no route" means what it means in the app, not "none of my cities".
const ALL_CITIES = [...new Set(Object.values(CITY_ALIASES))];

const EMPTY = { rideKeywords: KEYWORDS, ignoreKeywords: [], blockedPhoneNumbers: [], blockedSenders: [], mutedPickups: [] };
// A member's post that reads as a duty: ride words + a phone number (bot-myduty activity rule).
export const isDutyPost = (text) => !!text?.trim() && isRideMessage(text, EMPTY) && hasPhoneNumber(text);
const last10 = (s) => String(s || '').split('@')[0].split(':')[0].replace(/\D/g, '').slice(-10);

// forwarder-blocked.json (repo root, gitignored: phone numbers) = a copy of EaseCab's
// bot_filter_entries lists. Missing → keywords only, no blocking.
export function loadBlocked(file, log) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...EMPTY, ...Object.fromEntries(Object.keys(EMPTY).filter((k) => Array.isArray(d[k])).map((k) => [k, d[k]])) };
  } catch {
    log?.warn(`[fwd] ${file} missing — fallback runs without blocked numbers/phrases`);
    return EMPTY;
  }
}

function configCities(cfg) {
  const list = cfg.mode === 'paths' ? Object.keys(cfg.cityTargetGroups || {}) : (cfg.pipelines || []).flatMap((p) => p.cityScope);
  return [...new Set(list)].filter((c) => c !== '*').map((c) => BACK[c.toLowerCase()] || c);
}

// → null (not ours: other group, own message, empty), { skip: reason }, or { ride }.
export function messageToRide(msg, cfg, { blocked = EMPTY, ownNumber = '' } = {}) {
  const key = msg?.key || {};
  const jid = key.remoteJid;
  if (!jid?.endsWith('@g.us') || key.fromMe) return null;
  // Own sources only, even with sources:"all" — "all" means the app's feed.
  if (!(cfg.sourceGroupIds || []).includes(jid) && jid !== cfg.freeCommonGroupId) return null;

  const m = msg.message || {};
  const raw = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
  const text = stripBranding(raw, [...new Set([...(cfg.brandingSuffixes || []), ...KNOWN_BRANDINGS])]);
  if (!text.trim()) return null;

  // Baileys 7 may give a LID as participant; the phone form is in participantAlt/participantPn.
  const senderJid = [key.participantPn, key.participantAlt, key.participant].find((p) => p?.endsWith('@s.whatsapp.net')) || '';
  if (senderJid && last10(senderJid) === last10(ownNumber)) return null;
  // Same order as EaseCab processMessage.
  if (isBlockedSender(senderJid, blocked.blockedSenders)) return { skip: 'blockedSender' };
  if (containsBlockedNumber(text, blocked.blockedPhoneNumbers)) return { skip: 'blockedNumber' };
  if (!isRideMessage(text, blocked)) return { skip: 'notRide' };
  if (!hasPhoneNumber(text)) return { skip: 'noPhone' };
  // Muted cities join the vocabulary: the old alias table lacks most of them (Pune, Surat…).
  const vocab = [...new Set([...configCities(cfg), ...ALL_CITIES, ...blocked.mutedPickups])];
  const { pickup, drop } = extractCities(text, vocab);
  if (!pickup && !drop) return { skip: 'noRoute' };
  if (isMutedPickup({ raw: pickup, name: pickup }, blocked.mutedPickups)) return { skip: 'mutedPickup' };

  return { ride: {
    id: `wa:${key.id}`, rawText: text, pickupCity: toNew(pickup), dropCity: toNew(drop),
    sourceGroupId: jid, receivedAt: new Date(Number(msg.messageTimestamp) * 1000).toISOString(), fallback: true,
  } };
}
