// variant-pricing.js
import fs from "fs-extra";
import axios from "axios";
import { google } from "googleapis";
import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: ".env.gemstone_metafields" });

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

// ----------------- column mapping -----------------
const VARIANT_ID_INDEX = 0;  // A
const PRICE_INDEX = 45;      // AT (Grand Total)

const COL_GOLD_WEIGHT = 3;       // D
const COL_GOLD_RATE = 38;        // AM

const COL_DIAMOND_RATE = 39;     // AN
const COL_GEMSTONE_RATE = 40;    // AO
const COL_MAKING = 41;           // AP
const COL_TAX = 42;              // AQ

const COL_GRAND = 45;            // AT

const COL_DIAMOND_WEIGHT = 47;   // AV
const COL_GEMSTONE_WEIGHT = 48;  // AW

const MAX_COL_INDEX = COL_GEMSTONE_WEIGHT;

const NAMESPACE = "custom";
const METAFIELD_DEFINITIONS = {
  [COL_GOLD_WEIGHT]: "gold_weight",
  [COL_GOLD_RATE]: "gold_price",

  [COL_DIAMOND_WEIGHT]: "diamond_weight",
  [COL_DIAMOND_RATE]: "diamond_price",

  [COL_GEMSTONE_WEIGHT]: "gemstone_weight",
  [COL_GEMSTONE_RATE]: "gemstone_price",

  [COL_MAKING]: "making_charges",
  [COL_TAX]: "tax",
  [COL_GRAND]: "grand_total",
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

  if (!/^\d+(\.0+)?$/.test(s)) return null;
  s = s.split(".")[0];

  return s;
}

// ----------------- read sheet -----------------
async function getSheetRows() {
  const client = await googleAuth.getClient();
  const sheets = google.sheets({ version: "v4", auth: client });

  const range = `${SHEET_NAME}!A2:AW`;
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
      return { success: true, status: resp.status };
    } catch (err) {
      const status = err?.response?.status;
      const msg = err?.response?.data || err.message;

      if (status === 429) {
        const retryAfter = parseInt(err.response.headers["retry-after"] || "2");
        await sleep((retryAfter + 1) * 1000);
      } else {
        await sleep(Math.pow(2, attempt) * 300);
      }

      if (attempt >= MAX_RETRIES) {
        return { success: false, status, error: msg };
      }
    }
  }
}

// ----------------- Shopify GraphQL metafields update -----------------
async function shopifySetMetafields(variantId, metafieldsInputs) {
  if (!metafieldsInputs.length) return { success: true, skipped: true };

  const url = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`;
  const headers = {
    "X-Shopify-Access-Token": SHOPIFY_TOKEN,
    "Content-Type": "application/json",
  };

  const mutation = `
    mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        userErrors { field message }
      }
    }
  `;

  const inputs = metafieldsInputs.map(m => ({
    ownerId: `gid://shopify/ProductVariant/${variantId}`,
    namespace: m.namespace,
    key: m.key,
    value: String(m.value),
    type: m.type,
  }));

  if (DRY_RUN) {
    console.log("DRY RUN → Would update metafields:", inputs);
    return { success: true, dryRun: true };
  }

  const resp = await axios.post(
    url,
    { query: mutation, variables: { metafields: inputs } },
    { headers, timeout: 120000 }
  );

  const result = resp.data?.data?.metafieldsSet;
  if (result?.userErrors?.length) {
    return { success: false, userErrors: result.userErrors };
  }

  return { success: true };
}

// ----------------- Build metafields -----------------
function buildMetafieldsFromRow(row) {
  const fields = [];

  for (const [colIndex, key] of Object.entries(METAFIELD_DEFINITIONS)) {
    const idx = Number(colIndex);
    const raw = row[idx];
    if (!raw || String(raw).trim() === "") continue;

    const num = Number(String(raw).replace(/,/g, ""));
    if (!Number.isFinite(num)) continue;

    const DECIMAL_KEYS = new Set([
  "gold_weight",
  "diamond_weight",
  "gemstone_weight",
  "gemstone_price", // 👈 important
]);

fields.push({
  namespace: NAMESPACE,
  key,
  value: String(num), // decimals preserved
  type: DECIMAL_KEYS.has(key) ? "number_decimal" : "number_integer",
});

  }

  return fields;
}

// ----------------- main -----------------
async function main() {
  console.log("🚀 Starting Variant Price + Metafield Sync...");

  const rows = await getSheetRows();
  const startIndex = Math.max(0, START_SHEET_ROW - 2);

  let processed = 0;
  const failures = [];

  for (let i = startIndex; i < rows.length && processed < ROW_LIMIT; i++) {
    const sheetRowIndex = i + 2;
    const row = rows[i];

    while (row.length <= MAX_COL_INDEX) row.push("");

    const variantId = sanitizeVariantId(row[VARIANT_ID_INDEX]);
    if (!variantId) continue;

    const rawPrice = row[PRICE_INDEX];
const priceNum = Number(String(rawPrice).replace(/,/g, ""));
const finalPrice = Number.isFinite(priceNum)
  ? priceNum.toFixed(2)
  : null;

    const metafields = buildMetafieldsFromRow(row);

if (finalPrice !== null) {
  if (DRY_RUN) {
    console.log(
      `🟦 DRY RUN → Row ${sheetRowIndex} | Variant ${variantId} | Price WOULD be updated to ₹${finalPrice}`
    );
  } else {
    console.log(
      `➡ Updating PRICE | Row ${sheetRowIndex} | Variant ${variantId} | ₹${finalPrice}`
    );

    const res = await shopifyUpdateVariantPrice(variantId, finalPrice);

    if (!res.success) {
      console.error(
        `❌ PRICE UPDATE FAILED | Row ${sheetRowIndex} | Variant ${variantId}`,
        res.error || res.status
      );
      failures.push({ row: sheetRowIndex, variantId, step: "price", error: res.error });
    } else {
      console.log(
        `✅ PRICE UPDATED | Row ${sheetRowIndex} | Variant ${variantId} | ₹${finalPrice}`
      );
    }
  }
} else {
  console.warn(
    `⚠ PRICE SKIPPED | Row ${sheetRowIndex} | Variant ${variantId} | Invalid price:`,
    row[PRICE_INDEX]
  );
}


    if (metafields.length) {
      const res = await shopifySetMetafields(variantId, metafields);
      if (!res.success) failures.push({ row: sheetRowIndex, variantId, step: "metafields" });
    }

    processed++;
    await sleep(BATCH_DELAY_MS);
  }

  if (failures.length) {
    await fs.writeJson("failures.json", { failures }, { spaces: 2 });
    console.log(`⚠ Completed with ${failures.length} failures.`);
  } else {
    console.log("✔ Completed with zero failures.");
  }
}

main().catch(err => {
  console.error("Fatal Error:", err);
  process.exit(1);
});
