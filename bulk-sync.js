// bulk-sync.js
// Bulk operation sync: price + metafields via productVariantsBulkUpdate
// One JSONL file, one bulk job, zero rate limiting

import fs from "fs"
import axios from "axios"
import FormData from "form-data"
import dotenv from "dotenv"
import { google } from "googleapis"

dotenv.config({ path: ".env.bulk" })

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const SHOPIFY_STORE = process.env.SHOPIFY_STORE
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN
const SHEET_ID      = "1dCqOWs8TFF9oE0gZG97cmeQlvNXcty83lakImD4aik8"
const SHEET_NAME    = process.env.SHEET_NAME || "Sheet4"
const API_VERSION   = process.env.API_VERSION || "2024-10"

if (!SHOPIFY_STORE || !SHOPIFY_TOKEN || !SHEET_ID) {
  console.error("❌ Missing env vars:", { SHOPIFY_STORE: !!SHOPIFY_STORE, SHOPIFY_TOKEN: !!SHOPIFY_TOKEN, SHEET_ID: !!SHEET_ID })
  process.exit(1)
}

const GQL_URL = `https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`
const GQL_HEADERS = {
  "X-Shopify-Access-Token": SHOPIFY_TOKEN,
  "Content-Type": "application/json"
}

// ─────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────
const TEST_LIMIT = (() => {
  const arg = process.argv.find(a => a.startsWith("--limit="))
  return arg ? Number(arg.split("=")[1]) : Infinity
})()

if (Number.isFinite(TEST_LIMIT)) console.log(`🟡 Canary mode — processing up to ${TEST_LIMIT} rows\n`)

// ─────────────────────────────────────────────
// COLUMN MAP
// ─────────────────────────────────────────────
const COL_VARIANT_ID     = 0   // A
const COL_PRODUCT_ID     = 1   // B
const COL_PRICE          = 37  // AL — Grand Total
const COL_GOLD_WEIGHT    = 4   // E
const COL_GOLD_RATE      = 31  // AF
const COL_DIAMOND_RATE   = 32  // AG
const COL_MAKING         = 33  // AH
const COL_TAX            = 34  // AI
const COL_DIAMOND_WEIGHT = 39  // AN

const META_DEF = {
  [COL_GOLD_RATE]:      { key: "gold_price",     type: "number_integer" },
  [COL_DIAMOND_RATE]:   { key: "diamond_price",  type: "number_integer" },
  [COL_MAKING]:         { key: "making_charges", type: "number_integer" },
  [COL_TAX]:            { key: "tax",            type: "number_integer" },
  [COL_PRICE]:          { key: "grand_total",    type: "number_integer" },
  [COL_GOLD_WEIGHT]:    { key: "gold_weight",    type: "number_decimal" },
  [COL_DIAMOND_WEIGHT]: { key: "diamond_weight", type: "number_decimal" },
}

const JSONL_FILE = "variants.jsonl"

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function cleanNum(val) {
  const n = Number(String(val ?? "").replace(/,/g, "").trim())
  return Number.isFinite(n) ? n : null
}

// ─────────────────────────────────────────────
// GOOGLE SHEETS
// ─────────────────────────────────────────────
async function getSheetRows() {
  const auth = new google.auth.GoogleAuth({
    keyFile: "service-account.json",
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"]
  })
  const sheets = google.sheets({ version: "v4", auth })
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_NAME}!A4:AN`
  })
  return res.data.values || []
}

// ─────────────────────────────────────────────
// GENERATE JSONL
// Each line = one productVariantsBulkUpdate input
// Format: { "productId": "gid://...", "variants": [{ "id": "gid://...", "price": "...", "metafields": [...] }] }
// ─────────────────────────────────────────────
async function generateJSONL(rows) {
  const stream = fs.createWriteStream(JSONL_FILE)
  let count = 0
  let skipped = 0

  for (const row of rows) {
    if (count >= TEST_LIMIT) break

    // Pad sparse rows
    while (row.length <= COL_DIAMOND_WEIGHT) row.push("")

    const variantId = String(row[COL_VARIANT_ID] ?? "").trim()
    const productId = String(row[COL_PRODUCT_ID] ?? "").trim()

    if (!variantId || !productId) { skipped++; continue }

    const price = cleanNum(row[COL_PRICE])
    if (price === null || price <= 0) {
      console.warn(`⚠ Variant ${variantId}: invalid price — skipping`)
      skipped++
      continue
    }

    // Build metafields array
    const metafields = []
    for (const [col, def] of Object.entries(META_DEF)) {
      const val = cleanNum(row[Number(col)])
      if (val === null) continue
      metafields.push({
        namespace: "custom",
        key:       def.key,
        type:      def.type,
        value:     def.type === "number_integer" ? String(Math.round(val)) : String(val)
      })
    }

    // Each JSONL line = variables for one productVariantsBulkUpdate call
    const line = {
      productId: `gid://shopify/Product/${productId}`,
      variants: [{
        id:         `gid://shopify/ProductVariant/${variantId}`,
        price:      price.toFixed(2),
        metafields
      }]
    }

    stream.write(JSON.stringify(line) + "\n")
    count++
  }

  await new Promise((resolve, reject) => {
    stream.end()
    stream.on("finish", resolve)
    stream.on("error", reject)
  })

  console.log(`✅ JSONL generated — ${count} variants, ${skipped} skipped`)
  console.log(`   File size: ${(fs.statSync(JSONL_FILE).size / 1024).toFixed(1)} KB\n`)
  return count
}

// ─────────────────────────────────────────────
// GRAPHQL HELPER
// ─────────────────────────────────────────────
async function gql(query, variables = {}) {
  const res = await axios.post(GQL_URL, { query, variables }, { headers: GQL_HEADERS })

  if (res.data.errors) {
    console.error("GraphQL errors:", JSON.stringify(res.data.errors, null, 2))
    throw new Error("GraphQL request failed")
  }

  return res.data.data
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
  `
  const data = await gql(mutation, {
    input: [{
      resource:   "BULK_MUTATION_VARIABLES",
      filename,
      mimeType:   "text/jsonl",
      httpMethod: "POST"
    }]
  })

  const userErrors = data.stagedUploadsCreate.userErrors
  if (userErrors?.length) throw new Error(`Staged upload error: ${JSON.stringify(userErrors)}`)

  return data.stagedUploadsCreate.stagedTargets[0]
}

// ─────────────────────────────────────────────
// UPLOAD FILE TO STAGED URL
// ─────────────────────────────────────────────
async function uploadFile(target, filepath) {
  const form = new FormData()

  for (const param of target.parameters) {
    form.append(param.name, param.value)
  }

  form.append("file", fs.createReadStream(filepath))

  await axios.post(target.url, form, {
    headers: form.getHeaders(),
    maxBodyLength: Infinity,
    maxContentLength: Infinity
  })

  console.log(`✅ ${filepath} uploaded to Shopify staging`)
}

// ─────────────────────────────────────────────
// START BULK JOB
// ─────────────────────────────────────────────
async function startBulkJob(stagedUploadPath) {
  // The mutation string passed here is what Shopify runs per JSONL line
  // Each line provides { productId, variants } matching these variables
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
  `

  // Inner mutation: runs once per JSONL line
  const innerMutation = `
    mutation update($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price }
        userErrors { field message }
      }
    }
  `

  const data = await gql(mutation, {
    mutation: innerMutation,
    stagedUploadPath
  })

  const result = data.bulkOperationRunMutation

  if (result.userErrors?.length) {
    throw new Error(`Bulk job start error: ${JSON.stringify(result.userErrors)}`)
  }

  if (!result.bulkOperation) {
    throw new Error("Bulk operation is null — Shopify rejected the job. Check mutation syntax and JSONL format.")
  }

  console.log(`✅ Bulk job started — ID: ${result.bulkOperation.id}`)
  console.log(`   Status: ${result.bulkOperation.status}\n`)

  return result.bulkOperation.id
}

// ─────────────────────────────────────────────
// POLL FOR COMPLETION
// ─────────────────────────────────────────────
async function waitForCompletion() {
  console.log("⏳ Polling for completion...\n")

  while (true) {
    const data = await gql(`{
      currentBulkOperation(type: MUTATION) {
        id status objectCount errorCode url
      }
    }`)

    const op = data.currentBulkOperation

    if (!op) {
      console.warn("No current bulk operation found")
      return null
    }

    console.log(`   status: ${op.status} | processed: ${op.objectCount}`)

    if (op.status === "COMPLETED") {
      console.log(`\n✅ Bulk operation completed — ${op.objectCount} objects processed`)
      if (op.url) console.log(`   Results: ${op.url}`)
      return op
    }

    if (op.status === "FAILED") {
      console.error(`❌ Bulk operation failed — error: ${op.errorCode}`)
      throw new Error(`Bulk operation failed: ${op.errorCode}`)
    }

    if (op.status === "CANCELING" || op.status === "CANCELED") {
      throw new Error("Bulk operation was canceled")
    }

    await sleep(5000)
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
  }`)

  const op = data.currentBulkOperation
  if (op && ["CREATED", "RUNNING"].includes(op.status)) {
    console.error(`❌ A bulk mutation job is already running (ID: ${op.id}, status: ${op.status})`)
    console.error("   Wait for it to complete or cancel it before starting a new one.")
    process.exit(1)
  }
}

// ─────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────
async function main() {
  console.log("🚀 Bulk Variant Sync — price + metafields")
  console.log(`   Store: ${SHOPIFY_STORE}`)
  console.log(`   Sheet: ${SHEET_ID} → ${SHEET_NAME}`)
  console.log(`   API:   ${API_VERSION}\n`)

  // Check no job already running
  await checkExistingJob()

  // 1. Fetch sheet
  console.log("📄 Fetching sheet rows...")
  const rows = await getSheetRows()
  console.log(`   Rows found: ${rows.length}\n`)

  // 2. Generate JSONL
  const count = await generateJSONL(rows)
  if (count === 0) {
    console.log("Nothing to sync. Exiting.")
    return
  }

  // 3. Stage upload
  console.log("📤 Creating staged upload...")
  const target = await createStagedUpload(JSONL_FILE)

  // 4. Upload file
  await uploadFile(target, JSONL_FILE)

  // 5. Extract staged path from parameters
  // Shopify returns the object key in the `key` parameter, not in resourceUrl
  console.log("\n📋 Staged upload target:")
  console.log("   resourceUrl:", target.resourceUrl)
  console.log("   parameters:", JSON.stringify(target.parameters, null, 2))

  // The `key` parameter contains the full GCS object path
  const keyParam = target.parameters.find(p => p.name === "key")
  if (!keyParam) {
    throw new Error("Could not find `key` parameter in staged upload response")
  }

  const stagedPath = keyParam.value
  console.log(`\n📋 Staged path: ${stagedPath}\n`)

  // 6. Start bulk job
  console.log("🔄 Starting bulk operation...")
  await startBulkJob(stagedPath)

  // 7. Poll until done
  const startTime = Date.now()
  await waitForCompletion()

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
  console.log(`\n⏱  Total runtime: ${elapsed}s`)
  console.log("🎉 Done.")
}

main().catch(err => {
  console.error("💥 Fatal error:", err.message)
  process.exit(1)
})