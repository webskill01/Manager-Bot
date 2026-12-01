import { randomBetween } from './globalConfig.js';

// WhatsApp contact names the bots save, so the operator sees at a glance who is what:
//   group member  → "Name - DD"     (DD = billing day)
//   app payer     → "Name - DD EC"  (DD = app plan end day; EC only for app payers)
export function contactLabel(name, billingDate, app = false, tag = '') {
  const day = String(billingDate || '').slice(0, 2);
  return `${String(name || '').trim()} - ${day}${app ? ' EC' : ''}${app && tag ? ` ${tag}` : ''}`;
}

// WhatsApp-only contact: never written to the phone's own address book (operator's choice).
export async function saveContact(sock, phone, fullName) {
  if (!sock?.user) throw new Error('WhatsApp not connected');
  await sock.addOrEditContact(`91${phone}@s.whatsapp.net`, { fullName, firstName: fullName, saveOnPrimaryAddressbook: false });
}

// One member's contact from their sheet row → the Telegram line to append to a reply.
export async function saveMemberContact(sock, member, log) {
  if (!member?.phone || !member.billingDate) return '';
  const label = contactLabel(member.name, member.billingDate, !!member.appPaidUntil);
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
