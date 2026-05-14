// MasterSheetUpdate.js — patched for quick wins:
//  - single batchGet for L and J ranges (replaces two GETs)
//  - reduced MAX_RETRY and tuned backoff
//  - increased BATCH_SIZE for source writes
//
// Writes:
//   - L56 -> W
//   - L54 -> X
//   - (L58 + L59) -> Y
//   - L61 -> Z
//   - L63 -> AA (also final price -> U)
//   - J56 -> AC (gold_weight)
//   - J54 -> AD (diamond_weight)
//
// Usage:
//  node MasterSheetUpdate.js        -> starts at row 2
//  node MasterSheetUpdate.js 500    -> starts at row 500

import { google } from 'googleapis';
import dotenv from 'dotenv';
import fs from 'fs';
dotenv.config();

const SRC_SHEET_ID = process.env.SRC_SHEET_ID;
const DEST_SHEET_ID = process.env.DEST_SHEET_ID;
const SRC_SHEET_NAME = 'Sheet4';
const CALC_SHEET_NAME = 'Calculator - Team';

// Allow: node MasterSheetUpdate.js 500  → starts from row 500
const cliRow = Number(process.argv[2]);
const START_ROW = Number.isFinite(cliRow) ? cliRow : 2;

const OUTPUT_COL = 'U';
// Quick-win tuning:
const MAX_RETRY = 4;    // fewer retries (tuned)
const BATCH_SIZE = 100; // larger batch writes to SRC

const SERVICE_ACCOUNT_FILE = process.env.SERVICE_ACCOUNT_FILE || 'service-account.json';
const SA_KEY = JSON.parse(fs.readFileSync(SERVICE_ACCOUNT_FILE, 'utf8'));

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

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function parseCell(s) {
  if (s === null || s === undefined || s === '') return null;
  const cleaned = String(s).replace(/[₹,]/g, '').trim();
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

async function main() {
  const auth = new google.auth.GoogleAuth({
    credentials: SA_KEY,
    scopes: ['https://www.googleapis.com/auth/spreadsheets']
  });
  const sheets = google.sheets({ version: 'v4', auth });

  const readRange = `${SRC_SHEET_NAME}!C${START_ROW}:T`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SRC_SHEET_ID,
    range: readRange
  });

  const rows = res.data.values || [];
  if (rows.length === 0) {
    console.log('No rows found.');
    return;
  }

  let pendingWrites = [];

  for (let i = 0; i < rows.length; i++) {
    const sheetRowIndex = START_ROW + i;
    const row = rows[i];

    const title = row[0];
    if (!title) {
      console.log(`Empty title at row ${sheetRowIndex} — stopping.`);
      break;
    }

    // build mapping inputs
    const valueRanges = baseMapping.map(map => {
      const index = map.fromCol.charCodeAt(0) - 'C'.charCodeAt(0);
      let v = (index >= 0 && index < row.length) ? row[index] : "";
      if (typeof v === "string") v = v.trim();
      if (v !== "" && !isNaN(v)) v = Number(v);
      return {
        range: `${CALC_SHEET_NAME}!${map.to}`,
        values: [[v]]
      };
    });

    // write mapped inputs to calculator sheet (single batchUpdate)
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: DEST_SHEET_ID,
      requestBody: { valueInputOption: "RAW", data: valueRanges }
    });

    // ----------------------------
    // Poll the calculator for results (single batchGet for L and J ranges)
    // Read:
    //   L54:L63 → prices breakdown + grand total
    //   J54:J56 → diamond_weight (J54), gold_weight (J56)
    // ----------------------------
    let finalPrice = null;
    let extraW = '';  // L56
    let extraX = '';  // L54
    let extraY = '';  // L58 + L59
    let extraZ = '';  // L61
    let extraAA = ''; // L63
    let extraAC = ''; // J56 gold_weight
    let extraAD = ''; // J54 diamond_weight

    for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
      // smaller base delay + mild exponential ramp
      const waitMs = 150 * Math.pow(1.4, attempt);
      await sleep(Math.round(waitMs));

      try {
        // batchGet both ranges in a single network call
        const getRes = await sheets.spreadsheets.values.batchGet({
          spreadsheetId: DEST_SHEET_ID,
          ranges: [
            `${CALC_SHEET_NAME}!L54:L63`,
            `${CALC_SHEET_NAME}!J54:J56`
          ]
        });

        const vr = getRes.data.valueRanges || [];

        const valsL = (vr[0] && vr[0].values) ? vr[0].values.map(r => (r && r[0] != null) ? String(r[0]).trim() : '') : [];
        const valsJ = (vr[1] && vr[1].values) ? vr[1].values.map(r => (r && r[0] != null) ? String(r[0]).trim() : '') : [];

        const vL54 = valsL[0] ?? '';
        const vL56 = valsL[2] ?? '';
        const vL58 = valsL[4] ?? '';
        const vL59 = valsL[5] ?? '';
        const vL61 = valsL[7] ?? '';
        const vL63 = valsL[9] ?? '';

        const nL58 = parseCell(vL58);
        const nL59 = parseCell(vL59);
        let sumL58L59 = '';
        if (nL58 !== null || nL59 !== null) {
          sumL58L59 = Math.ceil((nL58 || 0) + (nL59 || 0));
        } else {
          const s58 = vL58 ?? '';
          const s59 = vL59 ?? '';
          const concat = (s58 === '' && s59 === '') ? '' : `${s58}${s59}`;
          sumL58L59 = concat;
        }

        const nL63 = parseCell(vL63);
        if (nL63 !== null) {
          finalPrice = Math.ceil(nL63);
        } else if (vL63 !== '') {
          finalPrice = vL63;
        }

        const nL56 = parseCell(vL56);
        extraW = (nL56 !== null) ? Math.ceil(nL56) : (vL56 ?? '');

        const nL54 = parseCell(vL54);
        extraX = (nL54 !== null) ? Math.ceil(nL54) : (vL54 ?? '');

        const nL61 = parseCell(vL61);
        extraZ = (nL61 !== null) ? Math.ceil(nL61) : (vL61 ?? '');

        extraY = sumL58L59;
        extraAA = (nL63 !== null) ? Math.ceil(nL63) : (vL63 ?? '');

        // J values
        const vJ54 = valsJ[0] ?? ''; // diamond_weight
        const vJ56 = valsJ[2] ?? ''; // gold_weight

        const nJ54 = parseCell(vJ54);
        const nJ56 = parseCell(vJ56);

        extraAD = (nJ54 !== null) ? nJ54 : (vJ54 ?? '');
        extraAC = (nJ56 !== null) ? nJ56 : (vJ56 ?? '');

        // stop retrying if L63 is present
        if ((vL63 !== null && vL63 !== '') || attempt === MAX_RETRY - 1) {
          break;
        }

      } catch (err) {
        // swallow and retry; warn on final attempt
        if (attempt === MAX_RETRY - 1) {
          console.warn(`Polling failed after ${MAX_RETRY} attempts for row ${sheetRowIndex}:`, err && err.message);
        }
      }
    }

    if (finalPrice === null) finalPrice = '';
    if (!isNaN(finalPrice)) finalPrice = Number(finalPrice);

    console.log(`Row ${sheetRowIndex} -> finalPrice: ${finalPrice}`);
    console.log(
      `Row ${sheetRowIndex} -> extras: ` +
      `W=${extraW}, X=${extraX}, Y=${extraY}, Z=${extraZ}, AA=${extraAA}, ` +
      `AC(gold_wt)=${extraAC}, AD(diamond_wt)=${extraAD}`
    );

    // final price → U
    pendingWrites.push({
      range: `${SRC_SHEET_NAME}!${OUTPUT_COL}${sheetRowIndex}`,
      values: [[finalPrice]]
    });

    // price breakdown extras
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!W${sheetRowIndex}`,  values: [[extraW]] });
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!X${sheetRowIndex}`,  values: [[extraX]] });
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!Y${sheetRowIndex}`,  values: [[extraY]] });
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!Z${sheetRowIndex}`,  values: [[extraZ]] });
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!AA${sheetRowIndex}`, values: [[extraAA]] });

    // new weights
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!AC${sheetRowIndex}`, values: [[extraAC]] });
    pendingWrites.push({ range: `${SRC_SHEET_NAME}!AD${sheetRowIndex}`, values: [[extraAD]] });

    // flush in batches
    if (pendingWrites.length >= BATCH_SIZE) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: SRC_SHEET_ID,
        requestBody: {
          valueInputOption: "RAW",
          data: pendingWrites
        }
      });
      pendingWrites = [];
      await sleep(300); // small cooldown between batches
    }
  }

  if (pendingWrites.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SRC_SHEET_ID,
      requestBody: {
        valueInputOption: "RAW",
        data: pendingWrites
      }
    });
  }

  console.log('✔ Completed Successfully');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
