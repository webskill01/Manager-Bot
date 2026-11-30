import { google } from 'googleapis';
import { formatDateTime, normalizePhone, normalizeDateCell } from './globalConfig.js';

const SHEET_NAME = 'MEMBERS';
// A..S. Columns P (callDate) and Q (callResult) belong to the tracker profile; both read
// as '' on every existing sheet, so full-profile bots are unaffected and need no migration.
const DATA_RANGE = `${SHEET_NAME}!A2:S`;
const COL_RANGE = 'A:S';

// The canonical column order, A→S. Rows are read and written POSITIONALLY — the header
// text in the sheet is cosmetic, only the position matters. Inserting or omitting a column
// mid-sheet silently shifts every field after it (a date landing in DELAY_UNTIL hides that
// member from reminders; "interested" landing in CALL_DATE parses to garbage), and nothing
// errors. `scripts/check-sheets.js` validates a real sheet against this list.
export const COLUMNS = [
  'NAME', 'PHONE', 'JOIN_DATE', 'BILLING_DATE', 'STATUS', 'RENEWALS', 'PAID_LAST',
  'REFERENCE', 'SKIP_REASON', 'ADDED_BY', 'LAST_UPDATED', 'LAST_RENEWED',
  'REF_CREDIT_DATE', 'REF_LOG', 'DELAY_UNTIL', 'CALL_DATE', 'CALL_RESULT',
  'CAR_NO', 'APP_PAID_UNTIL',
];

function rowToMember(row, rowIndex) {
  return {
    rowIndex,
    name: row[0] || '',
    // Canonicalise to 10 digits at the boundary: cells may be number-typed (returned
    // unformatted as 7009686540 or 917009686540) or text. Normalising here means every
    // consumer — findByPhone matching, `91${phone}` JID building, display — sees the
    // same clean 10-digit string, and updateRow writes it back clean.
    phone: normalizePhone(row[1] || ''),
    // Date columns: tolerate cells Sheets auto-converted to real dates (numeric serials)
    // after a manual edit — normalizeDateCell coerces them back to DD-MM-YYYY text.
    joinDate: normalizeDateCell(row[2]),
    billingDate: normalizeDateCell(row[3]),
    status: String(row[4] || 'ACTIVE').trim().toUpperCase(),
    renewals: parseInt(row[5] || '0', 10),
    paidLast: parseInt(row[6] || '0', 10),
    reference: normalizePhone(row[7] || ''),
    skipReason: row[8] || '',
    addedBy: row[9] || '',
    lastUpdated: normalizeDateCell(row[10]),
    lastRenewed: normalizeDateCell(row[11]),
    refCreditDate: normalizeDateCell(row[12]),
    refLog: row[13] || '',
    delayUntil: normalizeDateCell(row[14]),
    // Tracker profile only: the date the operator called this member to pitch the app.
    callDate: normalizeDateCell(row[15]),
    // Tracker profile only: 'interested' | 'not-interested' | '' (never asked).
    callResult: String(row[16] || '').trim().toLowerCase(),
    // R: operator-owned on some sheets (bot-aayush2 keeps car numbers here). Read only so
    // the positional write carries it back unchanged.
    carNo: row[17] || '',
    // S: the latest EaseCab app expiry seen for this phone ('' = never paid on the app).
    appPaidUntil: normalizeDateCell(row[18]),
  };
}

function memberToRow(member) {
  return [
    member.name,
    member.phone,
    member.joinDate,
    member.billingDate,
    member.status,
    String(member.renewals),
    String(member.paidLast),
    member.reference || '',
    member.skipReason || '',
    member.addedBy || '',
    formatDateTime(new Date()),
    member.lastRenewed || '',
    member.refCreditDate || '',
    member.refLog || '',
    member.delayUntil || '',
    member.callDate || '',
    member.callResult || '',
    member.carNo || '',
    member.appPaidUntil || '',
  ];
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Sheets rate limits are per-minute (60 reads and 60 writes per user), so a burst — a
// bulk op, or a pm2 restart loop re-reading the sheet — gets 429s that clear on their own
// within a minute. Retrying with backoff turns a crash into a pause. Non-transient errors
// (bad credentials, wrong sheet id, malformed range) are thrown immediately: retrying
// those just delays the real error.
function isTransient(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  if (status === 429 || (Number(status) >= 500 && Number(status) < 600)) return true;
  if (['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(err?.code)) return true;
  return /quota|rate limit|backend error|timeout|socket hang up/i.test(err?.message || '');
}

// Exported for tests only — the retry policy is the thing worth pinning down.
export { isTransient as __isTransientForTests };

export async function createSheetClient(serviceAccountPath, spreadsheetId, log = null) {
  const auth = new google.auth.GoogleAuth({
    keyFile: serviceAccountPath,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const authClient = await auth.getClient();
  const sheets = google.sheets({ version: 'v4', auth: authClient });

  const RETRY_DELAYS = [2000, 5000, 15000, 40000, 60000];

  async function withRetry(label, fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!isTransient(err) || attempt >= RETRY_DELAYS.length) throw err;
        const wait = RETRY_DELAYS[attempt];
        log?.warn?.(`⚠️  Sheets ${label} failed (${err.message.split('\n')[0]}) — retry ${attempt + 1}/${RETRY_DELAYS.length} in ${wait / 1000}s`);
        await sleep(wait);
      }
    }
  }

  async function getAll() {
    const res = await withRetry('read', () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: DATA_RANGE,
      // UNFORMATTED_VALUE: return the raw cell value, not the display string.
      // A phone stored as a NUMBER (e.g. 917009686540) is otherwise returned by the
      // default FORMATTED_VALUE in scientific notation ("9.17009686540E+11") when the
      // column is too narrow to show every digit. normalizePhone() then strips the
      // ./E/+ and slices the wrong 10 digits, so the member can never be matched even
      // though the cell looks like a clean number. Reading unformatted keeps the full
      // numeric value intact; phone/date columns the bot writes are RAW text and pass
      // through unchanged.
      valueRenderOption: 'UNFORMATTED_VALUE',
    }));
    const rows = res.data.values || [];
    return rows.map((row, i) => rowToMember(row, i + 2));
  }

  // New rows are written to an explicit range after the last used row, never via
  // values.append. append re-detects "the table" on each call; on bot-nitin's sheet it
  // decided the table started at column S (17-10-2026) and put 145 rows 18 columns to
  // the right, where getAll (A:S) never saw them. Last row is read over A:AZ so stray
  // cells past S are never overwritten. Serialised so two adds can't pick the same row.
  // ponytail: one read + one meta call per add; adds are a few a day.
  let tail = Promise.resolve();
  function writeAtEnd(values) {
    const run = async () => {
      const used = await withRetry('tail', () => sheets.spreadsheets.values.get({ spreadsheetId, range: `${SHEET_NAME}!A:AZ` }));
      const start = (used.data.values?.length || 1) + 1;
      const end = start + values.length - 1;
      const meta = await withRetry('meta', () => sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' }));
      const p = meta.data.sheets?.find(sh => sh.properties?.title === SHEET_NAME)?.properties;
      const more = p ? end - p.gridProperties.rowCount : 0;
      if (more > 0) await withRetry('grow', () => sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ appendDimension: { sheetId: p.sheetId, dimension: 'ROWS', length: more } }] } }));
      await withRetry('append', () => sheets.spreadsheets.values.update({
        spreadsheetId, range: `${SHEET_NAME}!A${start}:S${end}`, valueInputOption: 'RAW', requestBody: { values },
      }));
    };
    const done = tail.then(run, run);
    tail = done.catch(() => {});
    return done;
  }

  async function appendRow(member) {
    await writeAtEnd([memberToRow(member)]);
  }

  async function updateRow(rowIndex, member) {
    const range = `${SHEET_NAME}!A${rowIndex}:S${rowIndex}`;
    await withRetry('update', () => sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'RAW',
      requestBody: { values: [memberToRow(member)] },
    }));
  }

  async function clearData() {
    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: DATA_RANGE,
    });
  }

  async function batchAppend(members) {
    if (members.length === 0) return;
    await writeAtEnd(members.map(memberToRow));
  }

  // Update many rows in ONE API call. Sheets allows 60 write requests per minute per
  // user; a bulk op looping updateRow blows through that at ~60 members and the rest
  // silently fail (delayall/catchup hit exactly this with 98). batchUpdate collapses the
  // whole set into a single request regardless of size.
  async function batchUpdateRows(members) {
    if (members.length === 0) return;
    // Chunked only to keep any single request payload sane, not for quota.
    const CHUNK = 200;
    for (let i = 0; i < members.length; i += CHUNK) {
      const slice = members.slice(i, i + CHUNK);
      await withRetry('batchUpdate', () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: 'RAW',
          data: slice.map(m => ({
            range: `${SHEET_NAME}!A${m.rowIndex}:S${m.rowIndex}`,
            values: [memberToRow(m)],
          })),
        },
      }));
    }
  }

  // A side tab (e.g. GROUPS, the WhatsApp group scan): whole-tab read, and a whole-tab
  // replace in two calls — created on first write. Never touches MEMBERS.
  async function readTab(tab, cols = 'A:C') {
    try {
      const res = await withRetry('readTab', () => sheets.spreadsheets.values.get({
        spreadsheetId, range: `${tab}!${cols}`, valueRenderOption: 'UNFORMATTED_VALUE',
      }));
      return res.data.values || [];
    } catch (err) {
      if (/Unable to parse range/i.test(err.message)) return [];   // tab not made yet
      throw err;
    }
  }

  async function writeTab(tab, rows) {
    const meta = await withRetry('meta', () => sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' }));
    if (!meta.data.sheets?.some(sh => sh.properties?.title === tab)) {
      await withRetry('addTab', () => sheets.spreadsheets.batchUpdate({
        spreadsheetId, requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] },
      }));
    }
    await withRetry('clearTab', () => sheets.spreadsheets.values.clear({ spreadsheetId, range: `${tab}!A:C` }));
    await withRetry('writeTab', () => sheets.spreadsheets.values.update({
      spreadsheetId, range: `${tab}!A1`, valueInputOption: 'RAW', requestBody: { values: rows },
    }));
  }

  // Write a block into an existing side tab (e.g. ALL_NUMBERS's app columns), widening the
  // grid first when the block reaches past its last column — values.update will not.
  async function writeRange(tab, startCol, rows) {
    const meta = await withRetry('meta', () => sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' }));
    const p = meta.data.sheets?.find(sh => sh.properties?.title === tab)?.properties;
    if (!p) throw new Error(`no ${tab} tab`);
    const need = startCol.charCodeAt(0) - 64 + Math.max(...rows.map(r => r.length)) - p.gridProperties.columnCount;
    const moreRows = rows.length - p.gridProperties.rowCount;
    const grow = [
      ...(need > 0 ? [{ appendDimension: { sheetId: p.sheetId, dimension: 'COLUMNS', length: need } }] : []),
      ...(moreRows > 0 ? [{ appendDimension: { sheetId: p.sheetId, dimension: 'ROWS', length: moreRows } }] : []),
    ];
    if (grow.length) await withRetry('grow', () => sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: grow } }));
    await withRetry('writeRange', () => sheets.spreadsheets.values.update({
      spreadsheetId, range: `${tab}!${startCol}1`, valueInputOption: 'RAW', requestBody: { values: rows },
    }));
  }

  return { getAll, appendRow, updateRow, clearData, batchAppend, batchUpdateRows, readTab, writeTab, writeRange };
}
