// bot-myduty: members who post no duty in the group for `days` are removed (operator, 02-12-2026).
// A post counts only if it reads as a duty (ride keywords + a phone number), the same gate the
// forwarder uses, so "hi"/"ok" keep nobody in. A warning goes to the group `warningsPerDay`
// times a day at random times 9 AM-9 PM, tagged @all; no DMs, no Telegram.
// Clock starts the first time the bot sees someone (deploy day for everyone already in), so
// nobody is removed for silence the bot never saw.
// ponytail: one group, one JSON file. Per-group state if a second group ever needs it.
import fs from 'node:fs';
import path from 'node:path';
import { isDutyPost } from './forwarder/fallback.js';
import { withAllTag } from './globalConfig.js';

const DAY = 86_400_000;
const idsOf = (...jids) => jids.filter(Boolean).map(j => String(j).split('@')[0].split(':')[0]);

export const DEFAULT_WARNING = [
  '🚨🚨⚠️ *ZAROORI SUCHNA* ⚠️🚨🚨',
  '',
  'Sabhi members dhyan dein 🙏',
  '',
  'Is group mein har member ko apni *duty / ride post* karni zaroori hai 🚖',
  '',
  '❌ Jo member *7 din* tak koi bhi duty post nahi karega, use group se *automatically remove* kar diya jayega ❌',
  '',
  '✅ Group mein bane rehne ke liye apni duties yahan share karte rahein ✅',
  '',
  '🚨🚨 Dhanyavaad 🚨🚨',
].join('\n');

// `n` random times between 09:00 and 21:00 (minutes since midnight), sorted, ≥ 60 min apart.
export function warnTimes(n, random = Math.random) {
  const out = [];
  for (let tries = 0; out.length < n && tries < 1000; tries++) {
    const t = 9 * 60 + Math.floor(random() * 12 * 60);
    if (out.every(x => Math.abs(x - t) >= 60)) out.push(t);
  }
  return out.sort((a, b) => a - b);
}

// Pure: who is due. participants = Baileys group metadata participants.
// Marks first sight in state.seen (mutates) so a newcomer gets the full grace period.
export function dueForRemoval(participants, state, now, { days = 7, exempt = new Set(), self = [] } = {}) {
  const due = [];
  for (const p of participants) {
    const ids = idsOf(p.id, p.phoneNumber, p.lid);
    if (p.admin || ids.some(i => exempt.has(i.slice(-10)) || self.includes(i))) continue;
    for (const i of ids) state.seen[i] ??= now;
    const last = Math.max(...ids.map(i => Math.max(state.last[i] || 0, state.seen[i] || 0)));
    if (now - last >= days * DAY) due.push(p.id);
  }
  return due;
}

export function createDutyActivity({ botDir, settings = {}, getSock, log, warmingUp = () => false, exempt = [] }) {
  const groupId = settings.groupId;
  const days = settings.days ?? 7;
  const warningsPerDay = settings.warningsPerDay ?? 5;
  const maxPerDay = settings.maxRemovalsPerDay ?? 25;
  const file = path.join(botDir, 'duty-activity.json');
  let state = { last: {}, seen: {}, warnDay: '', warnAt: [], removedOn: '', removedToday: 0 };
  let lastScan = 0;
  try { state = { ...state, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* first run */ }
  let dirty = false, timer = null, busy = false;
  const save = () => { if (dirty) { fs.writeFileSync(file, JSON.stringify(state)); dirty = false; } };

  function onUpsert({ messages } = {}) {
    for (const msg of messages || []) {
      const k = msg?.key || {};
      if (k.remoteJid !== groupId || k.fromMe) continue;
      const m = msg.message || {};
      const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
      if (!isDutyPost(text)) continue;
      const at = Number(msg.messageTimestamp) * 1000 || Date.now();
      for (const i of idsOf(k.participant, k.participantAlt, k.participantPn)) state.last[i] = Math.max(state.last[i] || 0, at);
      dirty = true;
    }
  }

  async function tick() {
    const sock = getSock();
    if (busy || !sock?.user || warmingUp()) return;
    busy = true;
    try {
      const now = Date.now();
      const d = new Date();   // TZ=Asia/Kolkata (ecosystem)
      const hour = d.getHours();
      const today = d.toDateString();
      const minute = hour * 60 + d.getMinutes();
      if (state.warnDay !== today) {   // today's random warning times; ones already past are dropped
        state.warnDay = today;
        state.warnAt = warnTimes(warningsPerDay).filter(t => t > minute);
        dirty = true;
      }
      if (state.warnAt.length && state.warnAt[0] <= minute) {
        while (state.warnAt.length && state.warnAt[0] <= minute) state.warnAt.shift();   // one send even if several passed
        await sock.sendMessage(groupId, withAllTag(settings.warningText || DEFAULT_WARNING));
        dirty = true;
        log.info(`📢 Duty-activity warning sent (${state.warnAt.length} more today)`);
      }
      if (now - lastScan < 30 * 60_000) return;
      lastScan = now;
      const meta = await sock.groupMetadata(groupId);
      const self = idsOf(sock.user.id, sock.user.lid);
      const due = dueForRemoval(meta.participants, state, now, { days, exempt: new Set(exempt), self });
      dirty = true;
      const meAdmin = meta.participants.some(p => p.admin && idsOf(p.id, p.phoneNumber, p.lid).some(i => self.includes(i)));
      if (state.removedOn !== today) { state.removedOn = today; state.removedToday = 0; }
      if (!due.length || hour < 10 || hour >= 20) return;
      if (!meAdmin) { log.warn(`⚠️  Duty-activity: ${due.length} inactive, but the bot is not admin in the group`); return; }
      // ponytail: daily cap + gaps keep mass removals from looking like a bot; raise maxRemovalsPerDay if the backlog grows.
      for (const jid of due.slice(0, Math.max(0, maxPerDay - state.removedToday))) {
        await sock.groupParticipantsUpdate(groupId, [jid], 'remove');
        state.removedToday++;
        log.info(`🚪 Duty-activity: removed ${jid.split('@')[0]} — no duty in ${days} days`);
        await new Promise(r => setTimeout(r, 20_000 + Math.random() * 40_000));
      }
    } catch (err) { log.warn(`⚠️  Duty-activity: ${err.message}`); }
    finally { busy = false; save(); }
  }

  return {
    onUpsert,
    start() {
      if (!groupId || timer) return;
      timer = setInterval(tick, 5 * 60_000);
      setTimeout(tick, 60_000);
      setInterval(save, 60_000).unref?.();
      log.info(`👀 Duty-activity on: ${days} days without a duty → removed, ${warningsPerDay} warnings a day`);
    },
    stop() { clearInterval(timer); timer = null; save(); },
  };
}
