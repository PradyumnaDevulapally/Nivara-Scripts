// bulk-sync.js
// Bulk operation sync: price + metafields via productVariantsBulkUpdate
// One JSONL file, one bulk job, zero rate limiting

import fs from "fs"
import axios from "axios"
import FormData from "form-data"
import dotenv from "dotenv"
import { google } from "googleapis"

dotenv.config({ path: ".env.rings-bulk-sync" })

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────

const SHOPIFY_STORE = process.env.SHOPIFY_STORE
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN
const SHEET_ID      = "1pDt_IgZ8C0ODEfPOvk4Kp8PWaO6T70hGhNnD-lvNxCI"
const SHEET_NAME    = "Sheet1"
const API_VERSION   = "2024-10"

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
// COLUMN MAP (zero-based indices)
// ─────────────────────────────────────────────
const COL_VARIANT_ID     = 0   // A
const COL_PRODUCT_ID     = 1   // B
const COL_GOLD_WEIGHT    = 5   // F
const COL_GOLD_RATE      = 37  // AL
const COL_DIAMOND_RATE   = 38  // AM
const COL_MAKING         = 39  // AN
const COL_TAX            = 40  // AO
const COL_PRICE          = 43  // AR — Grand Total / price
const COL_DIAMOND_WEIGHT = 45  // AT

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
    range: `${SHEET_NAME}!A3:AT`
  })
  return res.data.values || []
}

// ─────────────────────────────────────────────
// GENERATE JSONL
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

    // Skip rows without a numeric variant ID (duplicate rows with blank col A)
    if (!/^\d{10,}$/.test(variantId)) { skipped++; continue }

    const price = cleanNum(row[COL_PRICE])
    if (price === null || price <= 0) {
      console.warn(`⚠ Variant ${variantId}: invalid price (${row[COL_PRICE]}) — skipping`)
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
  const res = await axios.post(
    GQL_URL, 
    { query, variables }, 
    { 
      headers: GQL_HEADERS,
      timeout: 30000 // 30 second timeout
    }
  )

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

  const MAX_POLL_TIME = 60 * 60 * 1000 // 1 hour max
  const POLL_INTERVAL = 5000 // 5 seconds
  const MAX_RETRIES = 3
  
  const startTime = Date.now()
  let consecutiveErrors = 0

  while (true) {
    // Check if we've exceeded max polling time
    if (Date.now() - startTime > MAX_POLL_TIME) {
      throw new Error("Polling timeout exceeded (1 hour). Job may still be running on Shopify.")
    }

    try {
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

      // Reset error counter on successful poll
      consecutiveErrors = 0

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(0)
      console.log(`   [${elapsed}s] status: ${op.status} | processed: ${op.objectCount}`)

      if (op.status === "COMPLETED") {
        console.log(`\n✅ Bulk operation completed — ${op.objectCount} objects processed`)
        if (op.url) console.log(`   Results: ${op.url}`)
        return op
      }

      if (op.status === "FAILED") {
        console.error(`❌ Bulk operation failed — error: ${op.errorCode}`)
        if (op.url) console.log(`   Error details: ${op.url}`)
        throw new Error(`Bulk operation failed: ${op.errorCode}`)
      }

      if (op.status === "CANCELING" || op.status === "CANCELED") {
        throw new Error("Bulk operation was canceled")
      }

    } catch (err) {
      consecutiveErrors++
      
      console.warn(`⚠️  Polling error (${consecutiveErrors}/${MAX_RETRIES}): ${err.message}`)
      
      if (consecutiveErrors >= MAX_RETRIES) {
        console.error("❌ Max polling retries exceeded")
        throw err
      }
      
      // Exponential backoff on errors
      const backoff = POLL_INTERVAL * Math.pow(2, consecutiveErrors - 1)
      console.log(`   Retrying in ${backoff / 1000}s...`)
      await sleep(backoff)
      continue
    }

    await sleep(POLL_INTERVAL)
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

  await checkExistingJob()

  console.log("📄 Fetching sheet rows...")
  const rows = await getSheetRows()
  console.log(`   Rows found: ${rows.length}\n`)

  const count = await generateJSONL(rows)
  if (count === 0) {
    console.log("Nothing to sync. Exiting.")
    return
  }

  console.log("📤 Creating staged upload...")
  const target = await createStagedUpload(JSONL_FILE)

  await uploadFile(target, JSONL_FILE)

  const keyParam = target.parameters.find(p => p.name === "key")
  if (!keyParam) throw new Error("Could not find `key` parameter in staged upload response")

  const stagedPath = keyParam.value
  console.log(`\n📋 Staged path: ${stagedPath}\n`)

  console.log("🔄 Starting bulk operation...")
  await startBulkJob(stagedPath)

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