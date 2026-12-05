import { randomBetween, properName } from './globalConfig.js';

// WhatsApp contact names the bots save, so the operator sees at a glance who is what:
//   group member  → "Name - DD"     (DD = billing day)
//   app payer     → "Name - DD EC"  (DD = app plan end day; EC only for app payers)
//   dayTag (config.contactDayTag, bot-nitin "D") → group member "Name - 2 D", the operator's own style
export function contactLabel(name, billingDate, app = false, tag = '', dayTag = '') {
  const day = String(billingDate || '').slice(0, 2);
  name = properName(name);   // old sheet rows can still be ALL CAPS / all small
  if (!app && dayTag) return `${name} - ${Number(day)} ${dayTag}`;
  return `${name} - ${day}${app ? ' EC' : ''}${app && tag ? ` ${tag}` : ''}`;
}

// WhatsApp-only contact: never written to the phone's own address book (operator's choice).
export async function saveContact(sock, phone, fullName) {
  if (!sock?.user) throw new Error('WhatsApp not connected');
  await writeContact(sock, phone, fullName);
}

export async function writeContact(sock, phone, fullName) {
  const pnJid = `91${phone}@s.whatsapp.net`;
  // A chat they opened can be on their LID (hidden number): without lidJid the name lands on
  // the number only and that chat stays unnamed (Anush, 02-12-2026).
  const lid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(pnJid).catch(() => null);
  const lidJid = lid ? `${lid.split('@')[0].split(':')[0]}@lid` : undefined;
  await sock.addOrEditContact(pnJid, { fullName, firstName: fullName, saveOnPrimaryAddressbook: false, pnJid, ...(lidJid && { lidJid }) });
}

// One member's contact from their sheet row → the Telegram line to append to a reply.
export async function saveMemberContact(sock, member, log, dayTag = '') {
  if (!member?.phone || !member.billingDate || !String(member.name || '').trim()) return ''; // blank name would save "- DD"
  const label = contactLabel(member.name, member.billingDate, !!member.appPaidUntil, '', dayTag);
  try {
    await saveContact(sock, member.phone, label);
    log?.info?.(`📇 Contact ${member.phone} → "${label}"`);
    return `\n📇 Contact saved: ${label}`;
  } catch (err) {
    log?.warn?.(`⚠️  Contact ${member.phone} not saved: ${err.message}`);
    return `\n⚠️ Contact not saved (${err.message})`;
  }
}

export const contactGap = () => new Promise(r => setTimeout(r, randomBetween(3000, 8000)));
