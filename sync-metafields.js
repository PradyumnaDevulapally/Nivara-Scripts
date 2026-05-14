// sync-metafields-paise.js
import { google } from 'googleapis';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
dotenv.config();

// ==================== CONFIGURATION ====================
const SHOPIFY_STORE = process.env.SHOPIFY_STORE; 
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID;
const GOOGLE_SHEET_NAME = process.env.GOOGLE_SHEET_NAME || 'Sheet1';
const DRY_RUN = (process.env.DRY_RUN || 'false').toLowerCase() === 'true';

// Metafield configuration (sheet header -> metafield key)
const NAMESPACE = 'custom';
const METAFIELD_DEFINITIONS = {
  'Gold Rate': 'gold_price',
  'Diamond Rate': 'diamond_price',
  'Making Charges': 'making_charges',
  'Tax': 'tax',
  'Grand Total': 'grand_total'
};

// ==================== GOOGLE SHEETS SETUP ====================
async function getGoogleSheetsClient() {
  const auth = new google.auth.GoogleAuth({
    keyFile: process.env.GOOGLE_SERVICE_ACCOUNT_PATH,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });

  const authClient = await auth.getClient();
  return google.sheets({ version: 'v4', auth: authClient });
}

async function fetchSheetData() {
  console.log('📊 Fetching data from Google Sheets...');
  const sheets = await getGoogleSheetsClient();

  // Read through AA so we capture columns A and W..AA (and everything between).
  // This lets headers live in A, W, X, Y, Z, AA while keeping their original column indexes.
  const range = `${GOOGLE_SHEET_NAME}!A:AA`;
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range,
  });

  const rows = response.data.values;
  if (!rows || rows.length === 0) {
    throw new Error('No data found in sheet');
  }

  // First row is header — keep it as-is (including empty strings for blank cells between A and W).
  const headers = rows[0];

  // Data rows (everything after the header)
  const rawData = rows.slice(1);

  // Ensure each data row has same number of columns as headers by padding with empty strings.
  // This preserves column alignment so header index === column index.
  const data = rawData.map(row => {
    const padded = row.slice(); // copy
    while (padded.length < headers.length) padded.push('');
    return padded;
  });

  console.log(`✅ Found ${data.length} variants in sheet (range ${range})`);
  return { headers, data };
}

// ==================== SHOPIFY GRAPHQL HELPER ====================
async function shopifyGraphQL(query, variables = {}, opts = {}) {
  const url = `https://${SHOPIFY_STORE}/admin/api/2024-01/graphql.json`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
    },
    body: JSON.stringify({ query, variables }),
    timeout: opts.timeout || 120000,
  });

  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON response (${response.status}): ${text}`);
  }

  if (!response.ok) {
    const msg = `HTTP ${response.status} - ${response.statusText}`;
    throw new Error(`${msg} | GraphQL: ${JSON.stringify(parsed.errors || parsed, null, 2)}`);
  }
  if (parsed.errors && parsed.errors.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors, null, 2)}`);
  }

  return parsed.data;
}

// ==================== METAFIELD UPDATE (metafieldsSet) WITH PAISA MODE ====================
async function updateVariantMetafieldsWithRetry(variantId, metafields) {
  // Build MetafieldSetInput objects
  const ownerGid = `gid://shopify/ProductVariant/${variantId}`;
  const inputs = metafields.map(m => ({
    ownerId: ownerGid,
    namespace: m.namespace,
    key: m.key,
    value: String(m.value),
    type: m.type,
  }));

  // If dry-run, just print and skip network call
  if (DRY_RUN) {
    console.log('DRY_RUN enabled — would send to Shopify:', JSON.stringify(inputs, null, 2));
    return { success: true, dryRun: true };
  }

  const mutation = `
    mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id key namespace value type owner { __typename } }
        userErrors { field message }
      }
    }
  `;
  const variables = { metafields: inputs };

  const maxAttempts = 4;
  let attempt = 0;
  let delayMs = 500;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      const data = await shopifyGraphQL(mutation, variables);
      const result = data.metafieldsSet;
      if (!result) {
        throw new Error('Unexpected response shape from metafieldsSet');
      }
      if (result.userErrors && result.userErrors.length > 0) {
        // Permanent validation errors — don't retry
        return { success: false, userErrors: result.userErrors };
      }
      return { success: true, returned: result.metafields };
    } catch (err) {
      const msg = err.message || '';
      const isTransient = /429|503|504|ECONNRESET|ETIMEDOUT/.test(msg) || /rate limit|Too Many Requests/i.test(msg);
      if (!isTransient || attempt === maxAttempts) {
        return { success: false, error: msg };
      }
      await new Promise(res => setTimeout(res, delayMs));
      delayMs *= 2;
    }
  }

  return { success: false, error: 'max attempts exceeded' };
}

// ==================== DATA PROCESSING (PAISE conversion) ====================
// store rupees as decimal strings (e.g. "123.45")
// ==================== DATA PROCESSING (PAISE / integer mode) ====================
// Convert rupees => paise integer strings and set type to number_integer
// ---------------- Helper: sanitize variant id ----------------
function sanitizeVariantId(raw) {
  // Accept numbers or strings. Remove commas, spaces. Use only integer part.
  if (raw === undefined || raw === null) return null;
  // If Google Sheets returned a number, String(...) will produce "42911360254003" or "4.2911360254003e+13"
  let s = String(raw);

  // If scientific notation (e.g. "4.2911360254003e+13"), convert via Number -> fixed integer.
  if (/[eE]/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    // round defensively and to string
    s = Math.round(n).toString();
  }

  // Remove commas, spaces, currency symbols
  s = s.replace(/[, ]/g, '').replace(/[^\d.]/g, '');

  // If it has a decimal part like "42911360254003.00", drop fractional part
  if (s.indexOf('.') !== -1) {
    s = s.split('.')[0];
  }

  // Strip any leading zeros (but keep single zero if necessary)
  s = s.replace(/^0+(?=\d)/, '');

  // Validate: must be digits only and not empty
  if (!/^\d+$/.test(s)) return null;

  // As a final safety: Shopify IDs should fit into JS safe integer for typical stores.
  // If you expect extremely large IDs, consider using BigInt here.
  return s;
}

// ---------------- Updated parseSheetRow (sanitized variant id, paise conversion) ----------------
function parseSheetRow(headers, row) {
  const rawVariant = row[0];
  const variantId = sanitizeVariantId(rawVariant);
  if (!variantId) {
    console.warn(`⚠️ Skipping row with invalid Variant ID: "${rawVariant}"`);
    return null;
  }

  const metafields = [];
  headers.forEach((header, idx) => {
    if (idx === 0) return;
    const key = METAFIELD_DEFINITIONS[header];
    if (!key) return;
    const raw = row[idx];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      // Accept values like 1234.56 (sheet formatted as Number). Remove commas defensively.
      const num = Number(String(raw).replace(/,/g, '').trim());
      if (!Number.isFinite(num)) {
        console.warn(`⚠️ Skipping invalid numeric value at column "${header}": "${raw}"`);
        return;
      }
      // Convert rupees -> paise integer
      const paise = num//Math.round(num * 100);;
      metafields.push({
        namespace: NAMESPACE,
        key,
        value: String(paise),
        type: 'number_integer',
      });
    }
  });

  return { variantId, metafields };
}




// ==================== MAIN EXECUTION ====================
async function main() {
  console.log('🚀 Starting Shopify Metafield Sync (paise mode)...\n');

  if (!SHOPIFY_STORE || !SHOPIFY_ACCESS_TOKEN || !GOOGLE_SHEET_ID) {
    console.error('Missing required env variables (SHOPIFY_STORE, SHOPIFY_ACCESS_TOKEN, GOOGLE_SHEET_ID)');
    process.exit(1);
  }

  try {
    const { headers, data } = await fetchSheetData();
    console.log(`📋 Headers: ${headers.join(', ')}\n`);

    let successCount = 0;
    let errorCount = 0;

    for (let i = 0; i < data.length; i++) {
      const rowNumber = i + 2;
      const parsed = parseSheetRow(headers, data[i]);
      if (!parsed) {
        console.log(`⏭️ Row ${rowNumber}: skipping (no variant id)`);
        continue;
      }

      console.log(`\n🔄 Row ${rowNumber} — Variant ${parsed.variantId} — updating ${parsed.metafields.length} metafields`);
      if (parsed.metafields.length === 0) {
        console.log('   nothing to update for this variant');
        continue;
      }

      try {
        const res = await updateVariantMetafieldsWithRetry(parsed.variantId, parsed.metafields);
        if (res.success) {
          if (res.dryRun) {
            console.log(`✅ DRY_RUN success for variant ${parsed.variantId}`);
          } else {
            console.log(`✅ Updated variant ${parsed.variantId}`);
          }
          successCount++;
        } else {
          console.error(`❌ Failed variant ${parsed.variantId}:`, res.userErrors || res.error);
          errorCount++;
        }
      } catch (err) {
        console.error(`❌ Fatal for variant ${parsed.variantId}:`, err.message || err);
        errorCount++;
      }

      // polite pause
      await new Promise(r => setTimeout(r, 300));
    }

    console.log('\n' + '='.repeat(50));
    console.log('📊 SYNC SUMMARY');
    console.log('='.repeat(50));
    console.log(`✅ Successful updates: ${successCount}`);
    console.log(`❌ Failed updates: ${errorCount}`);
    console.log(`📝 Total processed: ${successCount + errorCount}`);
    console.log('='.repeat(50));

  } catch (err) {
    console.error('❌ Fatal Error:', err.message || err);
    process.exit(1);
  }
}

main();
