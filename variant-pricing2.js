// variant-pricing2.js
import fs from "fs-extra";
import axios from "axios";
import { google } from "googleapis";
import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: ".env.vp2" });

// ----------------- CLI / ENV -----------------
const DRY_RUN = process.argv.includes("--dry");
if (DRY_RUN) console.log("🔵 DRY RUN ENABLED — No Shopify updates will be made.\n");

// positional numeric arg => start row (sheet row number)
const POS_ARG = process.argv.find(a => /^\d+$/.test(a));
const START_SHEET_ROW = POS_ARG ? Math.max(2, Number(POS_ARG)) : 2;
if (POS_ARG) console.log(`⏭ Starting from sheet row ${START_SHEET_ROW}`);

const LIMIT_ARG = process.argv.find(a => a.startsWith("--limit="));
const ROW_LIMIT = LIMIT_ARG ? Number(LIMIT_ARG.split("=")[1]) : Infinity;
if (LIMIT_ARG && (!Number.isFinite(ROW_LIMIT) || ROW_LIMIT <= 0)) {
  console.error("Invalid --limit value. Use: --limit=20");
  process.exit(1);
}
if (Number.isFinite(ROW_LIMIT) && ROW_LIMIT !== Infinity) {
  console.log(`🟡 Canary enabled — processing up to ${ROW_LIMIT} rows this run.`);
}

// ----------------- ENV config -----------------
const SHEET_ID = process.env.SHEET_ID || process.env.GOOGLE_SHEET_ID;
const SHEET_NAME = process.env.SHEET_NAME || process.env.GOOGLE_SHEET_NAME || "Sheet4";
const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN || process.env.SHOPIFY_ACCESS_TOKEN;

const API_VERSION = process.env.API_VERSION || "2024-10";
const BATCH_DELAY_MS = parseInt(process.env.BATCH_DELAY_MS || "600", 10);
const MAX_RETRIES = parseInt(process.env.MAX_RETRIES || "4", 10);

// ----------------- service account -----------------
const keyPath = path.join(process.cwd(), "service-account.json");
if (!fs.existsSync(keyPath)) {
  console.error("service-account.json not found in project root!");
  process.exit(1);
}

const credentials = JSON.parse(fs.readFileSync(keyPath, "utf8"));
const googleAuth = new google.auth.GoogleAuth({
  credentials,
  scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
});

// ----------------- column mapping (NEW SHEET) -----------------
const VARIANT_ID_INDEX = 0;     // A
const PRICE_INDEX = 36;         // AK (Grand Total)

const COL_GOLD_WEIGHT = 3;      // D
const COL_GOLD_RATE = 30;       // AE
const COL_DIAMOND_RATE = 31;    // AF
const COL_MAKING = 32;          // AG (DECIMAL)
const COL_TAX = 33;             // AH
const COL_DIAMOND_WEIGHT = 38;  // AM

const NAMESPACE = "custom";

// NOTE: grand_total intentionally uses PRICE_INDEX (same column as price)
// Define both the key name AND the type to match Shopify's existing definitions
const METAFIELD_DEFINITIONS = {
  [COL_GOLD_RATE]: { key: "gold_price", type: "number_integer" },
  [COL_DIAMOND_RATE]: { key: "diamond_price", type: "number_integer" },
  [COL_MAKING]: { key: "making_charges", type: "number_integer" },
  [COL_TAX]: { key: "tax", type: "number_integer" },
  [PRICE_INDEX]: { key: "grand_total", type: "number_integer" },
  [COL_GOLD_WEIGHT]: { key: "gold_weight", type: "number_decimal" },
  [COL_DIAMOND_WEIGHT]: { key: "diamond_weight", type: "number_decimal" },
};

// ----------------- helpers -----------------
function sleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

function sanitizeVariantId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean") return null;

  let s = String(raw).trim();
  if (!s) return null;

  s = s.replace(/^gid:\/\/shopify\/ProductVariant\//i, "");

  if (/[eE]/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    s = Math.round(n).toString();
  }

  s = s.replace(/[, ]/g, "").replace(/[^\d]/g, "");
  s = s.replace(/^0+(?=\d)/, "");

  return /^\d+$/.test(s) ? s : null;
}

// ----------------- read sheet -----------------
async function getSheetRows() {
  const client = await googleAuth.getClient();
  const sheets = google.sheets({ version: "v4", auth: client });

  const range = `${SHEET_NAME}!A4:AM`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });

  return res.data.values || [];
}

// ----------------- Shopify REST price update -----------------
async function shopifyUpdateVariantPrice(variantId, price) {
  const url = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/variants/${variantId}.json`;

  const payload = {
    variant: {
      id: Number(variantId),
      price: String(price),
    },
  };

  const headers = {
    "X-Shopify-Access-Token": SHOPIFY_TOKEN,
    "Content-Type": "application/json",
  };

  let attempt = 0;

  while (attempt < MAX_RETRIES) {
    attempt++;
    try {
      const resp = await axios.put(url, payload, { headers, timeout: 15000 });
      return { success: true, status: resp.status, data: resp.data };
    } catch (err) {
      const status = err?.response?.status;
      const msg = err?.response?.data || err.message;

      if (status === 429) {
        const retryAfter = parseInt(err.response.headers["retry-after"] || "2");
        const wait = (retryAfter + 1) * 1000;
        console.warn(`429 rate limit for price update. Waiting ${wait}ms...`);
        await sleep(wait);
      } else {
        const backoff = Math.pow(2, attempt) * 300;
        console.warn(`Price update attempt ${attempt} failed: ${msg}. Retrying after ${backoff}ms`);
        await sleep(backoff);
      }

      if (attempt >= MAX_RETRIES) {
        return { success: false, status, error: msg };
      }
    }
  }
}

// ----------------- Shopify GraphQL metafields update -----------------
async function shopifySetMetafields(variantId, metafieldsInputs) {
  if (!metafieldsInputs || metafieldsInputs.length === 0) {
    return { success: true, skipped: true };
  }

  const url = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`;

  const headers = {
    "X-Shopify-Access-Token": SHOPIFY_TOKEN,
    "Content-Type": "application/json",
  };

  const ownerGid = `gid://shopify/ProductVariant/${variantId}`;

  const inputs = metafieldsInputs.map(m => ({
    ownerId: ownerGid,
    namespace: m.namespace,
    key: m.key,
    value: String(m.value),
    type: m.type,
  }));

  const mutation = `
    mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id key namespace value type }
        userErrors { field message }
      }
    }
  `;

  let attempt = 0;
  let delayMs = 400;

  while (attempt < MAX_RETRIES) {
    attempt++;
    try {
      if (DRY_RUN) {
        console.log("DRY RUN → Would update metafields:", JSON.stringify(inputs, null, 2));
        return { success: true, dryRun: true };
      }

      const resp = await axios.post(
        url,
        { query: mutation, variables: { metafields: inputs } },
        { headers, timeout: 120000 }
      );

      const data = resp.data;

      // Check for GraphQL errors
      if (data.errors) {
        throw new Error(JSON.stringify(data.errors));
      }

      const result = data.data.metafieldsSet;

      // Check for user errors
      if (result.userErrors?.length) {
        return { success: false, userErrors: result.userErrors };
      }

      return { success: true, metafields: result.metafields };
    } catch (err) {
      const msg = err?.response?.data || err.message;

      const transient =
        /429|503|504|ECONNRESET|ETIMEDOUT/i.test(String(msg)) ||
        /rate limit/i.test(String(msg));

      if (!transient || attempt >= MAX_RETRIES) {
        return { success: false, error: msg };
      }

      console.warn(`Metafields update attempt ${attempt} failed. Retrying after ${delayMs}ms...`);
      await sleep(delayMs);
      delayMs *= 2;
    }
  }
}

// ----------------- Build metafields from sheet row -----------------
function buildMetafieldsFromRow(row) {
  const fields = [];

  for (const [colIndex, definition] of Object.entries(METAFIELD_DEFINITIONS)) {
    const idx = Number(colIndex);
    const raw = row[idx];

    if (raw === undefined || raw === null || String(raw).trim() === "") continue;

    const cleaned = String(raw).replace(/,/g, "").trim();
    const num = Number(cleaned);
    if (!Number.isFinite(num)) {
      console.warn(`Invalid meta value at col ${idx} (${definition.key}): ${raw}`);
      continue;
    }

    // Use the type specified in the definition
    const value = definition.type === "number_integer" 
      ? String(Math.round(num))
      : String(num);

    fields.push({
      namespace: NAMESPACE,
      key: definition.key,
      value: value,
      type: definition.type,
    });
  }

  return fields;
}

// ----------------- main -----------------
async function main() {
  console.log("🚀 Starting Variant Price + Metafield Sync...");

  const rows = await getSheetRows();
  console.log(`Total rows fetched: ${rows.length}`);

  const startIndex = Math.max(0, START_SHEET_ROW - 2);
  if (startIndex >= rows.length) {
    console.error(`Start row ${START_SHEET_ROW} is beyond available data (last sheet row: ${rows.length + 1}). Exiting.`);
    process.exit(1);
  }

  const failures = [];
  const successes = [];
  let processed = 0;

  for (let i = startIndex; i < rows.length; i++) {
    if (processed >= ROW_LIMIT) break;

    const sheetRowIndex = i + 4; // actual sheet row number (data starts at row 4)
    const row = rows[i];

    while (row.length < COL_DIAMOND_WEIGHT + 1) row.push("");

    const variantId = sanitizeVariantId(row[VARIANT_ID_INDEX]);
    if (!variantId) {
      console.warn(`Row ${sheetRowIndex}: invalid variant id — skipping`);
      processed++;
      continue;
    }

    const rawPrice = row[PRICE_INDEX];
    const cleanedPrice = String(rawPrice).replace(/,/g, "").trim();
    const priceNum = Number(cleanedPrice);

    if (!Number.isFinite(priceNum)) {
      console.warn(`Row ${sheetRowIndex}: invalid price "${rawPrice}" — skipping`);
      processed++;
      continue;
    }

    const finalPrice = priceNum.toFixed(2);
    const metafields = buildMetafieldsFromRow(row);

    console.log(
      `\nRow ${sheetRowIndex} — Variant ${variantId} → Price: ${finalPrice}, Metafields: ${metafields.length}`
    );

    if (DRY_RUN) {
      console.log(`DRY RUN → Would update price: ${finalPrice}`);
      if (metafields.length) console.log(`DRY RUN → Would update metafields:`, metafields);
      processed++;
      continue;
    }

    // ----------------- Update Price (REST) -----------------
    const priceRes = await shopifyUpdateVariantPrice(variantId, finalPrice);

    if (!priceRes.success) {
      console.error(`❌ Price update FAILED for ${variantId}`, priceRes);
      failures.push({ row: sheetRowIndex, variantId, step: "price", error: priceRes });
    } else {
      console.log(`✅ Price updated for ${variantId}`);
    }

    await sleep(200);

    // ----------------- Update Metafields (GraphQL) -----------------
    if (metafields.length > 0) {
      const metaRes = await shopifySetMetafields(variantId, metafields);

      if (!metaRes.success) {
        console.error(`❌ Metafields update FAILED for ${variantId}`, metaRes);
        failures.push({ row: sheetRowIndex, variantId, step: "metafields", error: metaRes });
      } else {
        console.log(`✅ Metafields updated for ${variantId}`);
      }
    }

    successes.push({
      row: sheetRowIndex,
      variantId,
      price: finalPrice,
      metafields: metafields.length,
    });

    processed++;
    await sleep(BATCH_DELAY_MS);
  }

  // ----------------- Final Summary -----------------
  if (failures.length > 0) {
    await fs.writeJson(
      "failures-vp2.json",
      { timestamp: new Date().toISOString(), failures },
      { spaces: 2 }
    );
    console.log(`\n⚠ Completed with ${failures.length} failures. See failures-vp2.json`);
  } else {
    console.log("\n✔ Completed with zero failures.");
  }

  console.log("\nSummary:", {
    updated: successes.length,
    failed: failures.length,
    startedAtRow: START_SHEET_ROW,
  });
}

main().catch(err => {
  console.error("Fatal Error:", err);
  process.exit(1);
});