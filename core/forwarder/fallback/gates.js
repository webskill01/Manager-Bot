// EaseCab's ingest gates, copied so the WhatsApp fallback filters exactly like the app.
// Sources (EaseCab repo): packages/shared/parsing/extractCities.js normalizeText,
// packages/bot/features/ingest/isRideMessage.js and blocklist.js. Re-copy when those change.

function normalizeText(text) {
  if (!text) return '';

  return text
    // Fold "fancy" Unicode fonts (mathematical bold/italic, etc.) to ASCII so
    // labels like "𝐏𝐈𝐂𝐊𝐔𝐏"/"𝐃𝐑𝐎𝐏" are recognized by the patterns below.
    .normalize('NFKD')
    // Brackets are never routing-significant ("Bhuntar (Kullu)") and break the
    // [a-z\s] directional patterns — turn them into separators.
    .replace(/[()[\]{}]/g, ' ')
    .replace(/\uFE0F|\uFE0E|\u200D|\u20E3/g, '') // emoji variation / joiner / keycap glue
    // Emoji, arrows, dashes, #, WhatsApp markers (* _ ~ `) and every other symbol become
    // a space, never '': "Amritsar➡️Delhi" / "#Amritsar*" must stay separate words.
    .replace(/[^\p{L}\p{M}\p{N}\s:\-,./+]/gu, ' ')
    .replace(/(?<!\d)[.,]|[.,](?!\d)/g, ' ') // "Amritsar.Delhi", "Delhi," but keep "5.30", "3,000"
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Route shapes that mark a message as a ride even without an explicit keyword.
// Ported verbatim from multibot core/filter.js ROUTE_PATTERNS.
const ROUTE_PATTERNS = [
  /\bfrom\b.+\bto\b/i,
  /\bto\b.+\bfrom\b/i,
  /\b\w+\s+to\s+\w+/i,
  /\b\w+\s+drop\s+\w+/i,
  /\bcurrent\s+\w+/i,
  /pickup/i,
  /drop/i,
];

// "Don't forward" in any spelling: the poster wants the duty kept inside their group.
// Built in (not only an ignore_keyword row) because the variants are endless:
// don’t / dont / do not / no / not for + forward / fwd / frwd / farward / forwarding,
// and Hinglish "forward mat / na / nahi karo".
const DO_NOT_FORWARD =
  /\b(?:don'?t|dont|do\s*not|no|not(?:\s+for)?)\s+(?:to\s+)?(?:forward(?:ing|ed)?|fwd|frwd|farward|forword|froward)\b|\b(?:forward|fwd|frwd)\s+(?:mat|na|nahi|nhi|nahin)\b/i;

// Service ads that slip through the route patterns ("travel ads to attract more clients").
// Words no real duty uses; generic ones like "dm me" are left out on purpose.
const PROMO_AD =
  /\b(?:promotional|reels?|digital\s+marketing|social\s+media|attract\s+(?:more\s+)?(?:clients|customers)|advertis(?:e|ing|ement)s?|graphic\s+design(?:er|ing)?|website\s+(?:design|development)|followers)\b/i;

/**
 * Ride-message gate — ports multibot `isTaxiRequest`. Rejects if any ignore
 * keyword is present (Unicode-aware word boundary for non-ASCII ignore words);
 * otherwise accepts if a ride keyword or a route pattern is present.
 * @param {string} text - raw message text
 * @param {{ rideKeywords: string[], ignoreKeywords: string[] }} cfg
 * @returns {boolean}
 */
function isRideMessage(text, cfg) {
  if (!text) return false;
  const rideKeywords = (cfg && cfg.rideKeywords) || [];
  const ignoreKeywords = (cfg && cfg.ignoreKeywords) || [];

  const normalized = normalizeText(text);
  // NFKD folds fancy fonts ("𝘿𝙊𝙉'𝙏 𝙁𝙊𝙍𝙒𝘼𝙍𝘿") to plain letters, same as normalizeText.
  const originalLower = text.normalize('NFKD').toLowerCase();

  // Strip WhatsApp formatting (* ` ~ _) → space (not empty) to preserve word
  // boundaries. _ is a regex word char, so _free_ would bypass \b without this.
  const cleanedText = originalLower.replace(/[*`~]/g, ' ').replace(/_/g, ' ');

  // Curly apostrophes + markers/extra spaces folded so "*Don’t*  forward" still matches.
  if (DO_NOT_FORWARD.test(cleanedText.replace(/[‘’`´]/g, "'").replace(/\s+/g, ' '))) return false;

  if (PROMO_AD.test(cleanedText)) return false;

  for (const ignoreWord of ignoreKeywords) {
    const ignoreWordLower = ignoreWord.normalize('NFKD').toLowerCase();

    if (ignoreWordLower.includes(' ')) {
      if (cleanedText.includes(ignoreWordLower)) {
        return false;
      }
    } else {
      const escaped = ignoreWordLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const hasNonAscii = [...ignoreWordLower].some((ch) => ch.codePointAt(0) > 127);

      if (hasNonAscii) {
        // \b is ASCII-only; use Unicode letter/number boundaries (needs `u`).
        const unicodeBoundary = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u');
        if (unicodeBoundary.test(cleanedText)) {
          return false;
        }
      } else {
        const wordBoundary = new RegExp(`\\b${escaped}\\b`, 'i');
        if (wordBoundary.test(cleanedText)) {
          return false;
        }
      }
    }
  }

  // Raw text too: normalizeText now blanks symbols, so a keyword holding one still counts.
  const hasKeyword = rideKeywords.some((k) => normalized.includes(k.toLowerCase()) || originalLower.includes(k.toLowerCase()));
  const hasRoute = ROUTE_PATTERNS.some((p) => p.test(normalized));

  return hasKeyword || hasRoute;
}

// Unicode digit forms common on Indian WhatsApp. `\d` is ASCII-only without the
// `u` flag, so these would otherwise be stripped — letting a blocked number
// written in Devanagari/Arabic numerals bypass the blocklist. Each block is a
// contiguous 0..9 run, so the digit value is codePoint minus the block's base.
const UNICODE_DIGIT_BASES = [
  0x0660, // Arabic-Indic ٠-٩
  0x06f0, // Extended Arabic-Indic (Persian) ۰-۹
  0x0966, // Devanagari ०-९
  0xff10, // Fullwidth ０-９
];
const UNICODE_DIGITS = /[٠-٩۰-۹०-९０-９]/g;

/**
 * Fold one Unicode digit char to its ASCII equivalent.
 * @param {string} ch
 * @returns {string}
 */
function foldDigit(ch) {
  const cp = ch.codePointAt(0);
  for (const base of UNICODE_DIGIT_BASES) {
    if (cp >= base && cp <= base + 9) return String(cp - base);
  }
  return ch;
}

/**
 * Reduce any phone-ish string to its ASCII digits, folding Unicode digit forms
 * to ASCII first so they cannot evade matching.
 * @param {string} value
 * @returns {string}
 */
function digitsOnly(value) {
  return (value || '').replace(UNICODE_DIGITS, foldDigit).replace(/\D/g, '');
}

/**
 * True if the message text contains any blocked number — ported from multibot
 * `containsBlockedNumber`. Matches the bare number and its "91"-prefixed form.
 * @param {string} text - raw message text
 * @param {string[]} blockedNumbers - bare numbers (any format)
 * @returns {boolean}
 */
function containsBlockedNumber(text, blockedNumbers) {
  if (!text || !blockedNumbers || blockedNumbers.length === 0) return false;
  const textDigits = digitsOnly(text);

  for (const blocked of blockedNumbers) {
    const norm = digitsOnly(blocked);
    if (!norm) continue;
    if (textDigits.includes(norm)) return true;
    if (textDigits.includes('91' + norm)) return true;
  }
  return false;
}

/**
 * True if the sender JID belongs to a blocked number. Strips the JID to digits
 * and compares its last 10 against the blocklist (normalized to last 10).
 * @param {string} jid - e.g. "919876543210@s.whatsapp.net"
 * @param {string[]} blockedSenders - bare numbers (any format)
 * @returns {boolean}
 */
function isBlockedSender(jid, blockedSenders) {
  if (!jid || !blockedSenders || blockedSenders.length === 0) return false;
  const senderLast10 = digitsOnly(jid).slice(-10);
  if (senderLast10.length < 10) return false;

  return blockedSenders.some((b) => digitsOnly(b).slice(-10) === senderLast10);
}

/**
 * True when a ride's pickup is a muted location. Matches the resolved city's
 * canonical name exactly (so an alias like "Bombay" hits a muted "Mumbai"), or
 * the muted word as a whole word inside the raw pickup ("Pune Station" hits "pune").
 * @param {{ raw: ?string, name: ?string }} pickup
 * @param {string[]} mutedPickups
 * @returns {boolean}
 */
function isMutedPickup({ raw, name }, mutedPickups) {
  if (!mutedPickups || mutedPickups.length === 0) return false;
  const canon = (name || '').toLowerCase();
  const rawLower = (raw || '').toLowerCase();
  return mutedPickups.some((m) => {
    const word = m.trim().toLowerCase();
    if (!word) return false;
    if (word === canon) return true;
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(rawLower);
  });
}

export { normalizeText, isRideMessage, containsBlockedNumber, isBlockedSender, isMutedPickup };
