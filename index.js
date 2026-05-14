// index.js
import express from "express";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { google } from "googleapis";
import cron from "node-cron";

dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
if (!SPREADSHEET_ID) {
  console.error("Missing SPREADSHEET_ID in .env");
  process.exit(1);
}

// load service account credentials
const keyPath = path.join(process.cwd(), "service-account.json");
if (!fs.existsSync(keyPath)) {
  console.error("service-account.json not found in project root.");
  process.exit(1);
}
const credentials = JSON.parse(fs.readFileSync(keyPath, "utf8"));

const auth = new google.auth.GoogleAuth({
  credentials,
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

async function getSheetsClient() {
  const client = await auth.getClient();
  return google.sheets({ version: "v4", auth: client });
}

// Fetch ALL Shopify products with pagination
async function fetchAllShopifyProducts() {
  const store = process.env.SHOPIFY_STORE;
  const token = process.env.SHOPIFY_ACCESS_TOKEN;

  if (!store || !token) {ChatGPT
    throw new Error("Missing SHOPIFY_STORE or SHOPIFY_ACCESS_TOKEN in .env");
  }

  let products = [];
  let url = `https://${store}/admin/api/2024-01/products.json?limit=250`;

  while (url) {
    const res = await fetch(url, {
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json"
      }
    });

    const linkHeader = res.headers.get("link");
    const data = await res.json();

    if (data.products) {
      products.push(...data.products);
    }

    // Pagination: find next page
    if (linkHeader && linkHeader.includes('rel="next"')) {
      const match = linkHeader.match(/<([^>]+)>; rel="next"/);
      url = match ? match[1] : null;
    } else {
      url = null;
    }
  }

  return products;
}

// Simple health check
app.get("/", (req, res) => {
  res.send("Nivara Sheets API running");
});

// READ endpoint: reads a range and returns values
app.get("/api/read", async (req, res) => {
  try {
    const range = req.query.range || "Sheet1!A1:Z100";
    const sheets = await getSheetsClient();
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range,
    });
    res.json({ values: result.data.values || [] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err) });
  }
});

// WRITE endpoint: expects { range: "Sheet1!A2", values: [[...]] }
app.post("/api/write", async (req, res) => {
  try {
    const { range, values } = req.body;
    if (!range || !values) {
      return res.status(400).json({ error: "Missing range or values in body" });
    }
    const sheets = await getSheetsClient();
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range,
      valueInputOption: "RAW",
      requestBody: { values },
    });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err) });
  }
});

// SYNC endpoint (stub) — implement logic to fetch Shopify or external price API
app.post("/api/sync", async (req, res) => {
  // Example: this endpoint could read sheet rows and push to Shopify
  // For now, return a placeholder response.
  res.json({ ok: true, message: "Sync endpoint stub — implement your logic." });
});

// Example scheduled job: runs every hour to call /api/sync (cron expression)
// cron.schedule("0 * * * *", async () => {
//   console.log("Running hourly sync job (cron)");
//   try {
//     // call internal function or perform sync logic here
//     // e.g. await runSyncToShopify();
//   } catch (e) {
//     console.error("Scheduled sync failed", e);
//   }
// });

// IMPORT Shopify → Google Sheet
app.get("/api/shopify/import", async (req, res) => {
  try {
    const products = await fetchAllShopifyProducts();
    const rows = [];

    // Map each product + variant into a row matching your schema
    products.forEach((product) => {
      product.variants.forEach((variant) => {
        rows.push([
          "FALSE",                   // Column A - Update?
          product.id,                // Column B - Product ID
          variant.id,                // Column C - Variant ID
          product.title,             // Column D - Product Name
          variant.title,             // Column E - Variant Name
          variant.sku || "",         // Column F - SKU
          "",                        // Column G - Cost Price (optional)
          variant.price,             // Column H - Selling Price
          "",                        // Column I - New Price
          "",                        // Column J - Updated At
          product.status || ""       // Column K - 🔥 Product Status (replacing Notes)
          
        ]);
      });
    });

    // Write rows to Sheet starting at A2
    const sheets = await getSheetsClient();
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: "Sheet1!A2",
      valueInputOption: "RAW",
      requestBody: { values: rows }
    });

    res.json({
      ok: true,
      products: products.length,
      variants: rows.length
    });

  } catch (err) {
    console.error("Import failed:", err);
    res.status(500).json({ error: err.message });
  }
});

// DEBUG: return full product JSON for given product id
app.get("/api/debug/product/:product_id", async (req, res) => {
  try {
    const product_id = req.params.product_id;
    const store = process.env.SHOPIFY_STORE;
    const token = process.env.SHOPIFY_ACCESS_TOKEN;
    const API_VERSION = "2024-10";

    const r = await fetch(
      `https://${store}/admin/api/${API_VERSION}/products/${product_id}.json`,
      { headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" } }
    );

    if (!r.ok) {
      const text = await r.text();
      return res.status(400).json({ ok:false, status: r.status, error: text });
    }

    const data = await r.json();
    return res.json(data); // contains product.options and product.variants etc
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok:false, error: String(err) });
  }
});


app.listen(PORT, () => {
  console.log(`Nivara backend listening on port ${PORT}`);
});
