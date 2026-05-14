// bulk-variant-sync.js
// Bulk operation sync: price + 9 metafields via productVariantsBulkUpdate
// Zero rate limiting, single JSONL file, one bulk job

import fs from "fs";
import axios from "axios";
import FormData from "form-data";
import dotenv from "dotenv";
import { google } from "googleapis";
import path from "path";

dotenv.config({ path: ".env.gemstone_metafields" });

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN || process.env.SHOPIFY_ACCESS_TOKEN;
const SHEET_ID = process.env.SHEET_ID || process.env.GOOGLE_SHEET_ID;
const SHEET_NAME = process.env.SHEET_NAME || process.env.GOOGLE_SHEET_NAME || "Sheet4";
const API_VERSION = process.env.API_VERSION || "2024-10";

if (!SHOPIFY_STORE || !SHOPIFY_TOKEN || !SHEET_ID) {
  console.error("❌ Missing required environment variables:");
  console.error({
    SHOPIFY_STORE: !!SHOPIFY_STORE,
    SHOPIFY_TOKEN: !!SHOPIFY_TOKEN,
    SHEET_ID: !!SHEET_ID,
  });
  process.exit(1);
}

const GQL_URL = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`;
const GQL_HEADERS = {
  "X-Shopify-Access-Token": SHOPIFY_TOKEN,
  "Content-Type": "application/json",
};

// ─────────────────────────────────────────────
// CLI ARGS
// ─────────────────────────────────────────────
const DRY_RUN = process.argv.includes("--dry");
if (DRY_RUN) {
  console.log("🔵 DRY RUN ENABLED — JSONL will be generated but no Shopify upload/sync will occur.\n");
}

const TEST_LIMIT = (() => {
  const arg = process.argv.find((a) => a.startsWith("--limit="));
  return arg ? Number(arg.split("=")[1]) : Infinity;
})();

if (Number.isFinite(TEST_LIMIT)) {
  console.log(`🟡 Canary mode — processing up to ${TEST_LIMIT} rows\n`);
}

// ─────────────────────────────────────────────
// COLUMN MAPPING (from variant-pricing.js)
// ─────────────────────────────────────────────
const COL_VARIANT_ID = 0; // A
const COL_PRICE = 45; // AT — Grand Total (used as variant price)

const COL_GOLD_WEIGHT = 3; // D
const COL_GOLD_RATE = 38; // AM

const COL_DIAMOND_RATE = 39; // AN
const COL_GEMSTONE_RATE = 40; // AO
const COL_MAKING = 41; // AP
const COL_TAX = 42; // AQ

const COL_GRAND = 45; // AT (also stored as metafield)

const COL_DIAMOND_WEIGHT = 47; // AV
const COL_GEMSTONE_WEIGHT = 48; // AW

// Metafield definitions matching variant-pricing.js
const METAFIELD_MAP = {
  [COL_GOLD_WEIGHT]: { key: "gold_weight", type: "number_decimal" },
  [COL_GOLD_RATE]: { key: "gold_price", type: "number_integer" },
  [COL_DIAMOND_RATE]: { key: "diamond_price", type: "number_integer" },
  [COL_GEMSTONE_RATE]: { key: "gemstone_price", type: "number_decimal" },
  [COL_MAKING]: { key: "making_charges", type: "number_integer" },
  [COL_TAX]: { key: "tax", type: "number_integer" },
  [COL_GRAND]: { key: "grand_total", type: "number_integer" },
  [COL_DIAMOND_WEIGHT]: { key: "diamond_weight", type: "number_decimal" },
  [COL_GEMSTONE_WEIGHT]: { key: "gemstone_weight", type: "number_decimal" },
};

const NAMESPACE = "custom";
const JSONL_FILE = "variants-bulk.jsonl";

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanNum(val) {
  const str = String(val ?? "").replace(/,/g, "").trim();
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
}

function sanitizeVariantId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean") return null;

  let s = String(raw).trim();
  if (!s) return null;

  // Remove GID prefix if present
  s = s.replace(/^gid:\/\/shopify\/ProductVariant\//i, "");

  // Check if numeric (with optional .0 decimals from sheets)
  if (!/^\d+(\.0+)?$/.test(s)) return null;
  s = s.split(".")[0];

  return s;
}

// ─────────────────────────────────────────────
// GOOGLE SHEETS AUTH & READ
// ─────────────────────────────────────────────
const keyPath = path.join(process.cwd(), "service-account.json");
if (!fs.existsSync(keyPath)) {
  console.error("❌ service-account.json not found in project root!");
  process.exit(1);
}

const credentials = JSON.parse(fs.readFileSync(keyPath, "utf8"));
const googleAuth = new google.auth.GoogleAuth({
  credentials,
  scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
});

async function getSheetRows() {
  const client = await googleAuth.getClient();
  const sheets = google.sheets({ version: "v4", auth: client });

  // Reading A2:AW to match variant-pricing.js range
  const range = `${SHEET_NAME}!A2:AW`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });

  return res.data.values || [];
}

// ─────────────────────────────────────────────
// GENERATE JSONL
// Each line = one productVariantsBulkUpdate input
// Note: Shopify bulk mutations require productId even when updating variants
// We'll need to fetch productId for each variant first, or include it in the sheet
// ─────────────────────────────────────────────
async function generateJSONL(rows) {
  const stream = fs.createWriteStream(JSONL_FILE);
  let count = 0;
  let skipped = 0;
  const errors = [];

  // Group variants by product to minimize API calls
  const variantIdToProductId = new Map();

  console.log("📋 Processing rows and building JSONL...\n");

  for (let i = 0; i < rows.length && count < TEST_LIMIT; i++) {
    const row = rows[i];
    const sheetRowNum = i + 2; // Sheet row number (A2 = row 2)

    // Pad sparse rows
    while (row.length <= COL_GEMSTONE_WEIGHT) row.push("");

    const variantId = sanitizeVariantId(row[COL_VARIANT_ID]);
    if (!variantId) {
      skipped++;
      continue;
    }

    // Get price
    const priceRaw = row[COL_PRICE];
    const priceNum = cleanNum(priceRaw);

    if (priceNum === null || priceNum <= 0) {
      console.warn(
        `⚠ Row ${sheetRowNum} | Variant ${variantId}: Invalid price "${priceRaw}" — skipping`
      );
      errors.push({
        row: sheetRowNum,
        variantId,
        error: "Invalid price",
        value: priceRaw,
      });
      skipped++;
      continue;
    }

    const price = priceNum.toFixed(2);

    // Build metafields array
    const metafields = [];
    for (const [colIdx, def] of Object.entries(METAFIELD_MAP)) {
      const col = Number(colIdx);
      const rawVal = row[col];
      const numVal = cleanNum(rawVal);

      if (numVal === null) continue;

      const value =
        def.type === "number_integer"
          ? String(Math.round(numVal))
          : String(numVal);

      metafields.push({
        namespace: NAMESPACE,
        key: def.key,
        type: def.type,
        value,
      });
    }

    // Fetch productId if not cached
    if (!variantIdToProductId.has(variantId)) {
      try {
        const productId = await fetchProductIdForVariant(variantId);
        variantIdToProductId.set(variantId, productId);
      } catch (err) {
        console.error(
          `❌ Row ${sheetRowNum} | Variant ${variantId}: Could not fetch productId — ${err.message}`
        );
        errors.push({
          row: sheetRowNum,
          variantId,
          error: "Failed to fetch productId",
          message: err.message,
        });
        skipped++;
        continue;
      }
    }

    const productId = variantIdToProductId.get(variantId);

    // Build JSONL line
    const line = {
      productId: `gid://shopify/Product/${productId}`,
      variants: [
        {
          id: `gid://shopify/ProductVariant/${variantId}`,
          price,
          metafields,
        },
      ],
    };

    stream.write(JSON.stringify(line) + "\n");
    count++;

    if (count % 50 === 0) {
      process.stdout.write(`   ${count} rows processed...\r`);
    }
  }

  await new Promise((resolve, reject) => {
    stream.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });

  console.log(`\n✅ JSONL generated — ${count} variants prepared, ${skipped} skipped`);
  console.log(`   File: ${JSONL_FILE} (${(fs.statSync(JSONL_FILE).size / 1024).toFixed(1)} KB)\n`);

  if (errors.length > 0) {
    await fs.promises.writeFile(
      "bulk-sync-errors.json",
      JSON.stringify({ errors }, null, 2)
    );
    console.log(`⚠ ${errors.length} errors logged to bulk-sync-errors.json\n`);
  }

  return count;
}

// ─────────────────────────────────────────────
// FETCH PRODUCT ID FOR VARIANT
// ─────────────────────────────────────────────
async function fetchProductIdForVariant(variantId) {
  const query = `
    query getVariant($id: ID!) {
      productVariant(id: $id) {
        product {
          id
        }
      }
    }
  `;

  const data = await gql(query, {
    id: `gid://shopify/ProductVariant/${variantId}`,
  });

  if (!data.productVariant?.product?.id) {
    throw new Error("Product ID not found for variant");
  }

  // Extract numeric ID
  const productGid = data.productVariant.product.id;
  const productId = productGid.replace("gid://shopify/Product/", "");

  return productId;
}

// ─────────────────────────────────────────────
// GRAPHQL HELPER
// ─────────────────────────────────────────────
async function gql(query, variables = {}) {
  const res = await axios.post(
    GQL_URL,
    { query, variables },
    { headers: GQL_HEADERS, timeout: 30000 }
  );

  if (res.data.errors) {
    console.error("GraphQL errors:", JSON.stringify(res.data.errors, null, 2));
    throw new Error("GraphQL request failed");
  }

  return res.data.data;
}

// ─────────────────────────────────────────────
// STAGED UPLOAD
// ─────────────────────────────────────────────
async function createStagedUpload(filename) {
  const mutation = `
    mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets {
          url
          resourceUrl
          parameters { name value }
        }
        userErrors { field message }
      }
    }
  `;

  const data = await gql(mutation, {
    input: [
      {
        resource: "BULK_MUTATION_VARIABLES",
        filename,
        mimeType: "text/jsonl",
        httpMethod: "POST",
      },
    ],
  });

  const userErrors = data.stagedUploadsCreate.userErrors;
  if (userErrors?.length) {
    throw new Error(`Staged upload error: ${JSON.stringify(userErrors)}`);
  }

  return data.stagedUploadsCreate.stagedTargets[0];
}

// ─────────────────────────────────────────────
// UPLOAD FILE TO STAGED URL
// ─────────────────────────────────────────────
async function uploadFile(target, filepath) {
  const form = new FormData();

  for (const param of target.parameters) {
    form.append(param.name, param.value);
  }

  form.append("file", fs.createReadStream(filepath));

  await axios.post(target.url, form, {
    headers: form.getHeaders(),
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 120000,
  });

  console.log(`✅ ${filepath} uploaded to Shopify staging`);
}

// ─────────────────────────────────────────────
// START BULK JOB
// ─────────────────────────────────────────────
async function startBulkJob(stagedUploadPath) {
  const mutation = `
    mutation bulkOperationRunMutation($mutation: String!, $stagedUploadPath: String!) {
      bulkOperationRunMutation(
        mutation: $mutation,
        stagedUploadPath: $stagedUploadPath
      ) {
        bulkOperation {
          id
          status
          url
        }
        userErrors { field message }
      }
    }
  `;

  // Inner mutation: runs once per JSONL line
  const innerMutation = `
    mutation update($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price }
        userErrors { field message }
      }
    }
  `;

  const data = await gql(mutation, {
    mutation: innerMutation,
    stagedUploadPath,
  });

  const result = data.bulkOperationRunMutation;

  if (result.userErrors?.length) {
    throw new Error(`Bulk job start error: ${JSON.stringify(result.userErrors)}`);
  }

  if (!result.bulkOperation) {
    throw new Error(
      "Bulk operation is null — Shopify rejected the job. Check mutation syntax and JSONL format."
    );
  }

  console.log(`✅ Bulk job started — ID: ${result.bulkOperation.id}`);
  console.log(`   Status: ${result.bulkOperation.status}\n`);

  return result.bulkOperation.id;
}

// ─────────────────────────────────────────────
// POLL FOR COMPLETION
// ─────────────────────────────────────────────
async function waitForCompletion() {
  console.log("⏳ Polling for completion...\n");

  const startTime = Date.now();
  let lastStatus = null;

  while (true) {
    const data = await gql(`{
      currentBulkOperation(type: MUTATION) {
        id status objectCount errorCode url
      }
    }`);

    const op = data.currentBulkOperation;

    if (!op) {
      console.warn("⚠ No current bulk operation found");
      return null;
    }

    if (op.status !== lastStatus) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`   [${elapsed}s] ${op.status} | Objects processed: ${op.objectCount}`);
      lastStatus = op.status;
    }

    if (op.status === "COMPLETED") {
      console.log(`\n✅ Bulk operation completed — ${op.objectCount} objects processed`);
      if (op.url) {
        console.log(`   Results URL: ${op.url}`);
      }
      return op;
    }

    if (op.status === "FAILED") {
      console.error(`\n❌ Bulk operation failed — error: ${op.errorCode}`);
      throw new Error(`Bulk operation failed: ${op.errorCode}`);
    }

    if (op.status === "CANCELING" || op.status === "CANCELED") {
      throw new Error("Bulk operation was canceled");
    }

    await sleep(5000);
  }
}

// ─────────────────────────────────────────────
// CHECK FOR PREVIOUS RUNNING JOB
// ─────────────────────────────────────────────
async function checkExistingJob() {
  const data = await gql(`{
    currentBulkOperation(type: MUTATION) {
      id status
    }
  }`);

  const op = data.currentBulkOperation;
  if (op && ["CREATED", "RUNNING"].includes(op.status)) {
    console.error(
      `❌ A bulk mutation job is already running (ID: ${op.id}, status: ${op.status})`
    );
    console.error("   Wait for it to complete or cancel it before starting a new one.");
    process.exit(1);
  }
}

// ─────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────
async function main() {
  console.log("🚀 Bulk Variant Sync — price + 9 metafields");
  console.log(`   Store:  ${SHOPIFY_STORE}`);
  console.log(`   Sheet:  ${SHEET_ID}`);
  console.log(`   Range:  ${SHEET_NAME}!A2:AW`);
  console.log(`   API:    ${API_VERSION}`);
  console.log(`   Mode:   ${DRY_RUN ? "DRY RUN" : "LIVE"}\n`);

  // Check no job already running
  if (!DRY_RUN) {
    await checkExistingJob();
  }

  // 1. Fetch sheet
  console.log("📄 Fetching sheet rows...");
  const rows = await getSheetRows();
  console.log(`   ${rows.length} rows found\n`);

  // 2. Generate JSONL
  const count = await generateJSONL(rows);
  if (count === 0) {
    console.log("❌ Nothing to sync. Exiting.");
    return;
  }

  if (DRY_RUN) {
    console.log(`🔵 DRY RUN complete — ${JSONL_FILE} generated but not uploaded.`);
    console.log("   Remove --dry flag to execute the sync.\n");
    return;
  }

  // 3. Stage upload
  console.log("📤 Creating staged upload...");
  const target = await createStagedUpload(JSONL_FILE);

  // 4. Upload file
  await uploadFile(target, JSONL_FILE);

  // 5. Extract staged path
  const keyParam = target.parameters.find((p) => p.name === "key");
  if (!keyParam) {
    throw new Error("Could not find `key` parameter in staged upload response");
  }

  const stagedPath = keyParam.value;
  console.log(`\n📋 Staged path: ${stagedPath}\n`);

  // 6. Start bulk job
  console.log("🔄 Starting bulk operation...");
  await startBulkJob(stagedPath);

  // 7. Poll until done
  const jobStartTime = Date.now();
  await waitForCompletion();

  const totalElapsed = ((Date.now() - jobStartTime) / 1000).toFixed(1);
  console.log(`\n⏱  Total runtime: ${totalElapsed}s`);
  console.log("🎉 Done.\n");
}

main().catch((err) => {
  console.error("\n💥 Fatal error:", err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});