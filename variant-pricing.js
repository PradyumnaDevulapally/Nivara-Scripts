// variant-pricing.js
import fs from "fs-extra";
import axios from "axios";
import { google } from "googleapis";
import dotenv from "dotenv";
import path from "path";

dotenv.config();

// ----------------- CLI / ENV -----------------
const DRY_RUN = process.argv.includes("--dry");
if (DRY_RUN) console.log("🔵 DRY RUN ENABLED — No Shopify updates will be made.\n");

// positional numeric arg => start row (sheet row number)
const POS_ARG = process.argv.find(a => /^\d+$/.test(a));
const START_SHEET_ROW = POS_ARG ? Math.max(2, Number(POS_ARG)) : 2; // can't start before row 2 (row 1 is header)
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

// ----------------- column mapping -----------------
const VARIANT_ID_INDEX = 0; // Column A
const PRICE_INDEX = 20;     // Column U

const COL_GOLD_RATE = 22;    // W
const COL_DIAMOND_RATE = 23; // X
const COL_MAKING = 24;       // Y
const COL_TAX = 25;          // Z
const COL_GRAND = 26;        // AA
const COL_GOLD_WEIGHT = 28;  // AC
const COL_DIAMOND_WEIGHT = 29; // AD

const NAMESPACE = "custom";
const METAFIELD_DEFINITIONS = {
  [COL_GOLD_RATE]: "gold_price",
  [COL_DIAMOND_RATE]: "diamond_price",
  [COL_MAKING]: "making_charges",
  [COL_TAX]: "tax",
  [COL_GRAND]: "grand_total",
  [COL_GOLD_WEIGHT]: "gold_weight",
  [COL_DIAMOND_WEIGHT]: "diamond_weight",
};

// ----------------- helpers -----------------
function sleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

function sanitizeVariantId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean") return null;
  let s = String(raw).trim();
  if (s.length === 0) return null;

  s = s.replace(/^gid:\/\/shopify\/ProductVariant\//i, "");

  if (/[eE]/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    s = Math.round(n).toString();
  }

  s = s.replace(/[, ]/g, "").replace(/[^\d.]/g, "");
  if (s.indexOf(".") !== -1) s = s.split(".")[0];
  s = s.replace(/^0+(?=\d)/, "");

  if (!/^\d+$/.test(s)) return null;
  return s;
}

// ----------------- read sheet -----------------
async function getSheetRows() {
  const client = await googleAuth.getClient();
  const sheets = google.sheets({ version: "v4", auth: client });

  const range = `${SHEET_NAME}!A2:AD`;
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

      if (data.errors) throw new Error(JSON.stringify(data.errors));

      const result = data.data.metafieldsSet;

      if (result.userErrors?.length) {
        return { success: false, userErrors: result.userErrors };
      }

      return { success: true };
    } catch (err) {
      const msg = err?.response?.data || err.message;

      const transient =
        /429|503|504|ECONNRESET|ETIMEDOUT/i.test(String(msg)) ||
        /rate limit/i.test(String(msg));

      if (!transient || attempt >= MAX_RETRIES) {
        return { success: false, error: msg };
      }

      await sleep(delayMs);
      delayMs *= 2;
    }
  }
}

// ----------------- Build metafields from sheet row -----------------
function buildMetafieldsFromRow(row) {
  const fields = [];

  for (const [colIndex, key] of Object.entries(METAFIELD_DEFINITIONS)) {
    const idx = Number(colIndex);
    const raw = row[idx];

    if (raw === undefined || raw === null || String(raw).trim() === "") continue;

    // Accept numeric-like values; remove commas defensively
    const cleaned = String(raw).replace(/,/g, "").trim();
    const num = Number(cleaned);

    if (!Number.isFinite(num)) {
      console.warn(`Invalid meta value at col ${idx}: ${raw}`);
      continue;
    }

    // Use decimal type for weights to preserve precision; keep integer type for price components
    if (key === "gold_weight" || key === "diamond_weight") {
      fields.push({
        namespace: NAMESPACE,
        key,
        value: String(num),        // keep decimals as-is
        type: "number_decimal",
      });
    } else {
      // existing behaviour for currency-like fields: store as integer (paise) or number_integer as you previously used
      // If you later want number_decimal for currency, change type and value formatting here.
      fields.push({
        namespace: NAMESPACE,
        key,
        value: String(Math.round(num)), // keep as integer-ish value similar to earlier behavior
        type: "number_integer",
      });
    }
  }

  return fields;
}

// ----------------- main -----------------
async function main() {
  console.log("🚀 Starting Variant Price + Metafield Sync...");

  const rows = await getSheetRows();
  console.log(`Total rows fetched: ${rows.length}`);

  // compute start index in rows[] (rows[0] == sheet row 2)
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

    const sheetRowIndex = i + 2; // actual sheet row number
    const row = rows[i];

    // ensure columns up to AD exist
    while (row.length < COL_DIAMOND_WEIGHT + 1) row.push("");

    const rawVariant = row[VARIANT_ID_INDEX];
    const variantId = sanitizeVariantId(rawVariant);

    if (!variantId) {
      console.warn(`Row ${sheetRowIndex}: Invalid variant id "${rawVariant}" — skipping`);
      processed++;
      continue;
    }

    const priceRaw = row[PRICE_INDEX];
    const numericPrice = Number(priceRaw);
    const finalPrice = Number.isFinite(numericPrice)
      ? numericPrice.toFixed(2)
      : String(priceRaw);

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
    if (finalPrice) {
      const priceRes = await shopifyUpdateVariantPrice(variantId, finalPrice);

      if (!priceRes.success) {
        console.error(`❌ Price update FAILED for ${variantId}`, priceRes);
        failures.push({ row: sheetRowIndex, variantId, step: "price", error: priceRes });
      } else {
        console.log(`✅ Price updated for ${variantId}`);
      }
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

  if (failures.length > 0) {
    await fs.writeJson(
      "failures.json",
      { timestamp: new Date().toISOString(), failures },
      { spaces: 2 }
    );
    console.log(`⚠ Completed with ${failures.length} failures. See failures.json`);
  } else {
    console.log("✔ Completed with zero failures.");
  }

  console.log("Summary:", {
    updated: successes.length,
    failed: failures.length,
    startedAtRow: START_SHEET_ROW,
  });
}

main().catch(err => {
  console.error("Fatal Error:", err);
  process.exit(1);
});
