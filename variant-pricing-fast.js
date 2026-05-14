// variant-pricing-fast.js
// Full GraphQL sync — price (productVariantsBulkUpdate) + metafields (metafieldsSet)
// 20 concurrent workers, no REST, no sleep delays

import axios from "axios";
import { google } from "googleapis";
import dotenv from "dotenv";
import fs from "fs";

dotenv.config({ path: ".env.vp2" });

// ─────────────────────────────────────────────
// CLI FLAGS
// ─────────────────────────────────────────────
const DRY_RUN = process.argv.includes("--dry");
if (DRY_RUN) console.log("🔵 DRY RUN — no Shopify updates will be made.\n");

const LIMIT_ARG = process.argv.find(a => a.startsWith("--limit="));
const ROW_LIMIT = LIMIT_ARG ? Number(LIMIT_ARG.split("=")[1]) : Infinity;
if (Number.isFinite(ROW_LIMIT)) console.log(`🟡 Canary mode — processing up to ${ROW_LIMIT} rows.\n`);

// ─────────────────────────────────────────────
// ENV
// ─────────────────────────────────────────────
const SHOPIFY_STORE  = process.env.SHOPIFY_STORE;
const SHOPIFY_TOKEN  = process.env.SHOPIFY_TOKEN || process.env.SHOPIFY_ACCESS_TOKEN;
const SHEET_ID       = process.env.SHEET_ID || process.env.GOOGLE_SHEET_ID;
const SHEET_NAME     = process.env.SHEET_NAME || "Sheet4";
const API_VERSION    = process.env.API_VERSION || "2024-10";
const PARALLEL_LIMIT = parseInt(process.env.PARALLEL_LIMIT || "10", 10);
const MAX_RETRIES    = parseInt(process.env.MAX_RETRIES || "4", 10);

if (!SHOPIFY_STORE || !SHOPIFY_TOKEN || !SHEET_ID) {
  console.error("❌ Missing required env vars:", {
    SHOPIFY_STORE: !!SHOPIFY_STORE,
    SHOPIFY_TOKEN: !!SHOPIFY_TOKEN,
    SHEET_ID:      !!SHEET_ID,
  });
  process.exit(1);
}

const GQL_URL = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`;
const GQL_HEADERS = {
  "X-Shopify-Access-Token": SHOPIFY_TOKEN,
  "Content-Type": "application/json",
};

// ─────────────────────────────────────────────
// GOOGLE AUTH
// ─────────────────────────────────────────────
if (!fs.existsSync("service-account.json")) {
  console.error("❌ service-account.json not found in project root");
  process.exit(1);
}

const credentials = JSON.parse(fs.readFileSync("service-account.json", "utf8"));
const googleAuth = new google.auth.GoogleAuth({
  credentials,
  scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
});

// ─────────────────────────────────────────────
// COLUMN MAP
// ─────────────────────────────────────────────
const VARIANT_ID_INDEX   = 0;   // A  - Variant ID
const PRODUCT_ID_INDEX   = 1;   // B  - Product ID (new)
const PRICE_INDEX        = 37;  // AL - Grand Total (was AK/36)
const COL_GOLD_WEIGHT    = 4;   // E  - (was D/3)
const COL_GOLD_RATE      = 31;  // AF - (was AE/30)
const COL_DIAMOND_RATE   = 32;  // AG - (was AF/31)
const COL_MAKING         = 33;  // AH - (was AG/32)
const COL_TAX            = 34;  // AI - (was AH/33)
const COL_DIAMOND_WEIGHT = 39;  // AN - (was AM/38)

const METAFIELD_DEFINITIONS = {
  [COL_GOLD_RATE]:       { key: "gold_price",     type: "number_integer" },
  [COL_DIAMOND_RATE]:    { key: "diamond_price",  type: "number_integer" },
  [COL_MAKING]:          { key: "making_charges", type: "number_integer" },
  [COL_TAX]:             { key: "tax",            type: "number_integer" },
  [PRICE_INDEX]:         { key: "grand_total",    type: "number_integer" },
  [COL_GOLD_WEIGHT]:     { key: "gold_weight",    type: "number_decimal" },
  [COL_DIAMOND_WEIGHT]:  { key: "diamond_weight", type: "number_decimal" },
};

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────
function sleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

function sanitizeVariantId(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  s = s.replace(/^gid:\/\/shopify\/ProductVariant\//i, "");
  if (/[eE]/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    s = Math.round(n).toString();
  }
  s = s.replace(/[^0-9]/g, "").replace(/^0+(?=\d)/, "");
  return /^\d+$/.test(s) ? s : null;
}

function buildMetafields(row) {
  const fields = [];
  for (const [colIndex, def] of Object.entries(METAFIELD_DEFINITIONS)) {
    const raw = row[Number(colIndex)];
    if (raw == null || String(raw).trim() === "") continue;
    const num = Number(String(raw).replace(/,/g, "").trim());
    if (!Number.isFinite(num)) {
      console.warn(`  ⚠ Invalid metafield "${def.key}": "${raw}" — skipping field`);
      continue;
    }
    fields.push({
      namespace: "custom",
      key:   def.key,
      type:  def.type,
      value: def.type === "number_integer" ? String(Math.round(num)) : String(num),
    });
  }
  return fields;
}

// Generic GraphQL caller with retry + rate limit handling
async function gql(query, variables, context = "") {
  let attempt = 0;
  let delay = 500;

  while (attempt < MAX_RETRIES) {
    attempt++;
    try {
      const res = await axios.post(
        GQL_URL,
        { query, variables },
        { headers: GQL_HEADERS, timeout: 30000 }
      );

      // Top-level GraphQL errors
      if (res.data.errors?.length) {
        const isThrottled = res.data.errors.some(
          e => e.extensions?.code === "THROTTLED" || /throttl/i.test(e.message)
        );

        if (isThrottled) {
          // Shopify GraphQL leaky bucket — wait and retry
          console.warn(`  ⏳ THROTTLED on ${context}. Waiting ${delay}ms...`);
          await sleep(delay);
          delay = Math.min(delay * 2, 10000); // cap at 10s
          continue;
        }

        // Non-retryable error (bad mutation, auth, syntax)
        return { ok: false, errors: res.data.errors };
      }

      return { ok: true, data: res.data.data };

    } catch (err) {
      const status = err?.response?.status;
      const body   = err?.response?.data || err.message;

      if (status === 429) {
        const wait = (parseInt(err.response?.headers?.["retry-after"] || "2") + 1) * 1000;
        console.warn(`  ⏳ 429 rate limit on ${context}. Waiting ${wait}ms...`);
        await sleep(wait);
        continue;
      }

      const isTransient = [503, 504].includes(status) || /ECONNRESET|ETIMEDOUT/.test(String(body));
      if (!isTransient || attempt >= MAX_RETRIES) {
        return { ok: false, errors: [{ message: String(body) }] };
      }

      console.warn(`  ↻ ${context} attempt ${attempt} failed. Retry in ${delay}ms...`);
      await sleep(delay);
      delay *= 2;
    }
  }

  return { ok: false, errors: [{ message: "Max retries exceeded" }] };
}

// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
// Combined: price + metafields in ONE mutation
// productVariantsBulkUpdate supports metafields directly
// halves API calls: 2 mutations per variant -> 1
// ─────────────────────────────────────────────
async function updateVariant(variantId, productId, price, metafields) {
  const mutation = `
    mutation bulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price }
        userErrors { field message }
      }
    }
  `;

  const metafieldInputs = metafields.map(m => ({
    namespace: m.namespace,
    key:       m.key,
    value:     String(m.value),
    type:      m.type,
  }));

  const result = await gql(mutation, {
    productId: `gid://shopify/Product/${productId}`,
    variants: [{
      id:         `gid://shopify/ProductVariant/${variantId}`,
      price:      String(price),
      metafields: metafieldInputs,
    }],
  }, `update:${variantId}`);

  if (!result.ok) return { success: false, error: result.errors };

  const userErrors = result.data?.productVariantsBulkUpdate?.userErrors;
  if (userErrors?.length) return { success: false, userErrors };

  return { success: true };
}

// ─────────────────────────────────────────────
// GOOGLE SHEETS
// ─────────────────────────────────────────────
async function getSheetRows() {
  const client = await googleAuth.getClient();
  const sheets = google.sheets({ version: "v4", auth: client });
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_NAME}!A4:AN`,
  });
  return res.data.values || [];
}

// ─────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────
async function main() {
  console.log("🚀 Variant Price + Metafield Sync (Full GraphQL)");
  console.log(`   Store:       ${SHOPIFY_STORE}`);
  console.log(`   Sheet:       ${SHEET_ID} → ${SHEET_NAME}`);
  console.log(`   Concurrency: ${PARALLEL_LIMIT}`);
  console.log(`   API Version: ${API_VERSION}\n`);

  // ── Fetch sheet ──────────────────────────────
  console.log("📄 Fetching sheet rows...");
  const rows = await getSheetRows();
  console.log(`   Rows found: ${rows.length}\n`);

  // ── Parse valid rows ─────────────────────────
  const parsed = [];

  for (const row of rows) {
    if (parsed.length >= ROW_LIMIT) break;
    while (row.length <= COL_DIAMOND_WEIGHT) row.push("");

    const variantId = sanitizeVariantId(row[VARIANT_ID_INDEX]);
    if (!variantId) continue;

    const productId = sanitizeVariantId(row[PRODUCT_ID_INDEX]);
    if (!productId) {
      console.warn(`⚠ Variant ${variantId}: missing product ID in column B — skipping`);
      continue;
    }

    const priceNum = Number(String(row[PRICE_INDEX] || "").replace(/,/g, "").trim());
    if (!Number.isFinite(priceNum) || priceNum <= 0) {
      console.warn(`⚠ Variant ${variantId}: invalid price "${row[PRICE_INDEX]}" — skipping`);
      continue;
    }

    parsed.push({
      variantId,
      productId,
      price:      priceNum.toFixed(2),
      metafields: buildMetafields(row),
    });
  }

  console.log(`📦 Valid variants to sync: ${parsed.length}\n`);
  if (parsed.length === 0) { console.log("Nothing to do."); return; }

  // ── Parallel sync ────────────────────────────
  const failures  = [];
  const successes = [];
  const startTime = Date.now();

  const tasks = parsed
    .map(({ variantId, productId, price, metafields }) => async () => {

      if (DRY_RUN) {
        console.log(`DRY RUN ▸ ${variantId}  price=${price}  meta=${metafields.length}  product=${productId}`);
        return;
      }

      // Price + metafields in a single mutation
      const res = await updateVariant(variantId, productId, price, metafields);
      if (!res.success) {
        console.error(`❌ FAILED  ${variantId}`, res.userErrors || res.error);
        failures.push({ variantId, error: res.userErrors || res.error });
        return;
      }

      console.log(`✓ ${variantId}  $${price}`);
      successes.push(variantId);
    });

  console.log(`⚡ Syncing ${tasks.length} variants at ${PARALLEL_LIMIT} concurrency...\n`);

  const executing = new Set();
  for (const task of tasks) {
    const p = task().finally(() => executing.delete(p));
    executing.add(p);
    if (executing.size >= PARALLEL_LIMIT) await Promise.race(executing);
  }
  await Promise.all(executing);

  // ── Summary ──────────────────────────────────
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log("\n─────────────────────────────────────");
  console.log(`✅ Succeeded: ${successes.length}`);
  console.log(`❌ Failed:    ${failures.length}`);
  console.log(`⏱  Runtime:   ${elapsed}s`);
  console.log("─────────────────────────────────────");

  if (failures.length > 0) {
    fs.writeFileSync("failures.json", JSON.stringify({ timestamp: new Date().toISOString(), failures }, null, 2));
    console.log(`\n⚠  Failures written to failures.json`);
  }
}

main().catch(err => {
  console.error("💥 Fatal error:", err);
  process.exit(1);
});