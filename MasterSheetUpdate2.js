// MasterSheetUpdate.js — API-safe edition
// ✔ Global rate limiter
// ✔ Quota-aware retries
// ✔ Single-poll calculator read
// ✔ Stable batch writes
//
// Usage:
//   node MasterSheetUpdate.js        -> starts at row 2
//   node MasterSheetUpdate.js 500    -> starts at row 500

import { google } from 'googleapis';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config();

// ---------------- CONFIG ----------------
const SRC_SHEET_ID = process.env.SRC_SHEET_ID;
const DEST_SHEET_ID = process.env.DEST_SHEET_ID;
const SRC_SHEET_NAME = 'Sheet4';
const CALC_SHEET_NAME = 'Calculator - Team';

const cliRow = Number(process.argv[2]);
const START_ROW = Number.isFinite(cliRow) ? cliRow : 2;

const OUTPUT_COL = 'U';

const BATCH_SIZE = 100;
const MAX_RETRY = 1;              // SINGLE poll only
const CALC_WAIT_MS = 400;         // 800 = realistic Sheets recalculation wait

// ----------- RATE LIMITER ---------------
const MIN_DELAY_MS = 200;         // ~800 = 66 requests/min
let lastApiCall = 0;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function withRateLimit(fn) {
  const now = Date.now();
  const wait = Math.max(0, MIN_DELAY_MS - (now - lastApiCall));
  if (wait > 0) await sleep(wait);
  lastApiCall = Date.now();
  return fn();
}

async function retryQuotaSafe(fn, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      const code = err?.code || err?.response?.status;
      if ((code === 429 || code === 503) && i < attempts - 1) {
        const backoff = 1500 * (i + 1);
        console.warn(`⚠ Quota hit (${code}). Backing off ${backoff}ms…`);
        await sleep(backoff);
        continue;
      }
      throw err;
    }
  }
}

// ----------- AUTH -----------------------
const SERVICE_ACCOUNT_FILE =
  process.env.SERVICE_ACCOUNT_FILE || 'service-account.json';

const SA_KEY = JSON.parse(fs.readFileSync(SERVICE_ACCOUNT_FILE, 'utf8'));

// ----------- MAPPINGS -------------------
const baseMapping = [
  { fromCol: "C", to: "D56" },
  { fromCol: "D", to: "E56" },
  { fromCol: "E", to: "C48" },
  { fromCol: "F", to: "D48" },
  { fromCol: "G", to: "E48" },
  { fromCol: "H", to: "I48" },
  { fromCol: "I", to: "C49" },
  { fromCol: "J", to: "D49" },
  { fromCol: "K", to: "E49" },
  { fromCol: "L", to: "I49" },
  { fromCol: "M", to: "C50" },
  { fromCol: "N", to: "D50" },
  { fromCol: "O", to: "E50" },
  { fromCol: "P", to: "I50" },
  { fromCol: "Q", to: "C51" },
  { fromCol: "R", to: "D51" },
  { fromCol: "S", to: "E51" },
  { fromCol: "T", to: "I51" }
];

// ----------- HELPERS --------------------
function parseCell(s) {
  if (s === null || s === undefined || s === '') return null;
  const cleaned = String(s).replace(/[₹,]/g, '').trim();
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// =============== MAIN ===================
async function main() {
  const auth = new google.auth.GoogleAuth({
    credentials: SA_KEY,
    scopes: ['https://www.googleapis.com/auth/spreadsheets']
  });

  const sheets = google.sheets({ version: 'v4', auth });

  const readRange = `${SRC_SHEET_NAME}!C${START_ROW}:T`;

  const res = await retryQuotaSafe(() =>
    withRateLimit(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: SRC_SHEET_ID,
        range: readRange
      })
    )
  );

  const rows = res.data.values || [];
  if (!rows.length) {
    console.log('No rows found.');
    return;
  }

  let pendingWrites = [];

  for (let i = 0; i < rows.length; i++) {
    const sheetRowIndex = START_ROW + i;
    const row = rows[i];

    if (!row[0]) {
      console.log(`Empty title at row ${sheetRowIndex} — stopping.`);
      break;
    }

    // ---- write calculator inputs ----
    const valueRanges = baseMapping.map(map => {
      const idx = map.fromCol.charCodeAt(0) - 'C'.charCodeAt(0);
      let v = row[idx] ?? '';
      if (typeof v === 'string') v = v.trim();
      if (v !== '' && !isNaN(v)) v = Number(v);
      return {
        range: `${CALC_SHEET_NAME}!${map.to}`,
        values: [[v]]
      };
    });

    await retryQuotaSafe(() =>
      withRateLimit(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: DEST_SHEET_ID,
          requestBody: { valueInputOption: 'RAW', data: valueRanges }
        })
      )
    );

    // ---- wait for calculation ----
    await sleep(CALC_WAIT_MS);

    // ---- read calculator outputs (single call) ----
    const getRes = await retryQuotaSafe(() =>
      withRateLimit(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: DEST_SHEET_ID,
          ranges: [
            `${CALC_SHEET_NAME}!L54:L63`,
            `${CALC_SHEET_NAME}!J54:J56`
          ]
        })
      )
    );

    const vr = getRes.data.valueRanges || [];
    const L = vr[0]?.values?.map(r => r?.[0] ?? '') || [];
    const J = vr[1]?.values?.map(r => r?.[0] ?? '') || [];

    const n = v => parseCell(v);

    const finalPrice = n(L[9]) !== null ? Math.ceil(n(L[9])) : L[9] || '';
    const extraW = n(L[2]) !== null ? Math.ceil(n(L[2])) : L[2] || '';
    const extraX = n(L[0]) !== null ? Math.ceil(n(L[0])) : L[0] || '';
    const extraZ = n(L[7]) !== null ? Math.ceil(n(L[7])) : L[7] || '';

    const sumY =
      n(L[4]) !== null || n(L[5]) !== null
        ? Math.ceil((n(L[4]) || 0) + (n(L[5]) || 0))
        : `${L[4] || ''}${L[5] || ''}`;

    const extraAC = n(J[2]) !== null ? n(J[2]) : J[2] || '';
    const extraAD = n(J[0]) !== null ? n(J[0]) : J[0] || '';

    console.log(`Row ${sheetRowIndex} → finalPrice ${finalPrice}`);

    pendingWrites.push(
      { range: `${SRC_SHEET_NAME}!U${sheetRowIndex}`, values: [[finalPrice]] },
      { range: `${SRC_SHEET_NAME}!W${sheetRowIndex}`, values: [[extraW]] },
      { range: `${SRC_SHEET_NAME}!X${sheetRowIndex}`, values: [[extraX]] },
      { range: `${SRC_SHEET_NAME}!Y${sheetRowIndex}`, values: [[sumY]] },
      { range: `${SRC_SHEET_NAME}!Z${sheetRowIndex}`, values: [[extraZ]] },
      { range: `${SRC_SHEET_NAME}!AA${sheetRowIndex}`, values: [[finalPrice]] },
      { range: `${SRC_SHEET_NAME}!AC${sheetRowIndex}`, values: [[extraAC]] },
      { range: `${SRC_SHEET_NAME}!AD${sheetRowIndex}`, values: [[extraAD]] }
    );

    if (pendingWrites.length >= BATCH_SIZE) {
      await retryQuotaSafe(() =>
        withRateLimit(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: SRC_SHEET_ID,
            requestBody: {
              valueInputOption: 'RAW',
              data: pendingWrites
            }
          })
        )
      );
      pendingWrites = [];
      await sleep(800);
    }
  }

  if (pendingWrites.length) {
    await retryQuotaSafe(() =>
      withRateLimit(() =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: SRC_SHEET_ID,
          requestBody: {
            valueInputOption: 'RAW',
            data: pendingWrites
          }
        })
      )
    );
  }

  console.log('✔ Completed Successfully');
}

main().catch(err => {
  console.error('❌ Script failed:', err.message);
  process.exit(1);
});
