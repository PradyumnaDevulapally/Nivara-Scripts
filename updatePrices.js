// updatePrices.js
import fs from "fs-extra";
import axios from "axios";
import { google } from "googleapis";
import dotenv from "dotenv";
import path from "path";

dotenv.config();

// Detect DRY RUN mode via CLI argument
const DRY_RUN = process.argv.includes("--dry");
if (DRY_RUN) {
  console.log("🔵 DRY RUN ENABLED — No Shopify updates will be made.\n");
}

// --- Canary / limit support ---
// Usage: node updatePrices.js --limit=20
const LIMIT_ARG = process.argv.find((a) => a.startsWith("--limit="));
const ROW_LIMIT = LIMIT_ARG ? Number(LIMIT_ARG.split("=")[1]) : Infinity;
if (LIMIT_ARG && (!Number.isFinite(ROW_LIMIT) || ROW_LIMIT <= 0)) {
  console.error("Invalid --limit value. Use: --limit=20");
  process.exit(1);
}
if (Number.isFinite(ROW_LIMIT) && ROW_LIMIT !== Infinity) {
  console.log(`🟡 Canary enabled — processing up to ${ROW_LIMIT} rows this run.`);
}

// ----------------------------
// ENV CONFIG (Shopify + Sheet)
// ----------------------------
const SHEET_ID = process.env.SHEET_ID;
const SHEET_NAME = process.env.SHEET_NAME || "Sheet4";

const SHOPIFY_STORE = process.env.SHOPIFY_STORE || "YOUR_SHOPIFY_STORE_HERE";
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN || "REPLACE_ME";

const API_VERSION = process.env.API_VERSION || "2024-10";
const BATCH_DELAY_MS = parseInt(process.env.BATCH_DELAY_MS || "600", 10);
const MAX_RETRIES = parseInt(process.env.MAX_RETRIES || "4", 10);

// ----------------------------
// GOOGLE SERVICE ACCOUNT LOAD
// ----------------------------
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

// ----------------------------
// COLUMN MAPPING
// ----------------------------
const VARIANT_ID_INDEX = 0; // Column A
const PRICE_INDEX = 20;     // Column U

// ----------------------------
// GET SHEET DATA
// ----------------------------
async function getSheetRows() {
  const client = await googleAuth.getClient();
  const sheets = google.sheets({ version: "v4", auth: client });

  const range = `${SHEET_NAME}!A2:U`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });

  return res.data.values || [];
}

// ----------------------------
// SHOPIFY PRICE UPDATE CALL
// ----------------------------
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
    try {
      const resp = await axios.put(url, payload, { headers, timeout: 15000 });
      return { success: true, status: resp.status, data: resp.data };
    } catch (err) {
      attempt++;
      const status = err?.response?.status;
      const msg = err?.response?.data || err.message;

      if (status === 429) {
        const retryAfter = parseInt(err.response.headers["retry-after"] || "2", 10);
        const wait = (retryAfter + 1) * 1000;
        console.warn(`429 Rate limited. Waiting ${wait}ms before retrying...`);
        await sleep(wait);
      } else {
        const backoff = Math.pow(2, attempt) * 300;
        console.warn(`Attempt ${attempt} failed (variant ${variantId}): ${msg}. Backoff ${backoff}ms`);
        await sleep(backoff);
      }

      if (attempt >= MAX_RETRIES) {
        return { success: false, status, error: msg };
      }
    }
  }
}

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

// ----------------------------
// MAIN RUNNER
// ----------------------------
async function main() {
  console.log("Reading sheet rows...");
  const rows = await getSheetRows();
  console.log(`Total rows fetched: ${rows.length}`);

  const failures = [];
  const results = [];

  // enforce the optional row limit while preserving original behavior
  for (let i = 0; i < rows.length && i < ROW_LIMIT; i++) {
    const rowNumber = 2 + i;
    const row = rows[i];

    const variantId = (row[VARIANT_ID_INDEX] || "").toString().trim();
    const priceRaw = row[PRICE_INDEX];

    if (!variantId) {
      console.log(`Row ${rowNumber}: empty Variant ID — stopping.`);
      break;
    }

    if (!priceRaw) {
      console.warn(`Row ${rowNumber} variant ${variantId}: price empty — skipping.`);
      failures.push({ row: rowNumber, variantId, reason: "Price empty" });
      continue;
    }

    const numeric = Number(priceRaw);
    const finalPrice = Number.isFinite(numeric)
      ? numeric.toFixed(2)
      : String(priceRaw);

    // -------------------------
    // DRY RUN LOGIC
    // -------------------------
    if (DRY_RUN) {
      console.log(`DRY RUN → Would update variant ${variantId} → ₹${finalPrice}`);
      continue; // Skip Shopify update entirely
    }

    console.log(`Row ${rowNumber}: updating ${variantId} → ₹${finalPrice}`);

    const res = await shopifyUpdateVariantPrice(variantId, finalPrice);

    if (res?.success) {
      results.push({ row: rowNumber, variantId, price: finalPrice });
      console.log(`Row ${rowNumber}: success`);
    } else {
      failures.push({ row: rowNumber, variantId, price: finalPrice, error: res });
      console.error(`Row ${rowNumber}: failed ->`, res);
    }

    await sleep(BATCH_DELAY_MS);
  }

  if (failures.length) {
    await fs.writeJson("failures.json", { timestamp: new Date(), failures }, { spaces: 2 });
    console.log(`Completed with ${failures.length} failures. See failures.json`);
  } else {
    console.log("Completed with zero failures.");
  }

  console.log("Summary:", { updated: results.length, failed: failures.length });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
