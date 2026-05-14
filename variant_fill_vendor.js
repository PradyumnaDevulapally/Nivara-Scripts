/**
 * syncVariantsByVendor.js
 *
 * - Fetches Shopify products by vendor
 * - Extracts variants
 * - Appends ONLY new variants to Google Sheet
 */

import { google } from 'googleapis';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config();

/* ================= CONFIG ================= */

const {
  SHOPIFY_STORE,
  SHOPIFY_ADMIN_TOKEN,
  GOOGLE_SHEET_ID,
  GOOGLE_SERVICE_ACCOUNT,
  VENDOR_NAME,
} = process.env;

const SHEET_NAME = 'sheet1';

/* ================= AUTH ================= */

const auth = new google.auth.GoogleAuth({
  credentials: JSON.parse(fs.readFileSync(GOOGLE_SERVICE_ACCOUNT)),
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheets = google.sheets({ version: 'v4', auth });

/* ================= SHOPIFY ================= */

async function fetchAllProducts() {
  let products = [];
  let url = `https://${SHOPIFY_STORE}/admin/api/2024-10/products.json?limit=250`;

  while (url) {
    const res = await fetch(url, {
      headers: {
        'X-Shopify-Access-Token': SHOPIFY_ADMIN_TOKEN,
      },
    });

    const data = await res.json();
    products.push(...data.products);

    const link = res.headers.get('link');
    const nextMatch = link?.match(/<([^>]+)>; rel="next"/);
    url = nextMatch ? nextMatch[1] : null;
  }

  return products;
}

/* ================= SHEETS ================= */

async function getExistingVariantIds() {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${SHEET_NAME}!B2:B`,
  });

  return new Set((res.data.values || []).flat());
}

async function appendRows(rows) {
  if (!rows.length) return;

  await sheets.spreadsheets.values.append({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${SHEET_NAME}!A1`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
}

/* ================= MAIN ================= */

async function run() {
  console.log(`🔍 Fetching products for vendor: ${VENDOR_NAME}`);

  const products = await fetchAllProducts();
  const PRODUCT_TYPE = 'Earring';

const filtered = products.filter(
  p =>
    p.vendor === VENDOR_NAME &&
    p.product_type === PRODUCT_TYPE
);


  console.log(`📦 Products matched: ${filtered.length}`);

  const existingVariantIds = await getExistingVariantIds();
  const now = new Date().toISOString();

  const rows = [];

  for (const product of filtered) {
    for (const variant of product.variants) {
      if (existingVariantIds.has(String(variant.id))) continue;

      rows.push([
        product.id,
        variant.id,
        product.title,
        variant.title,
        variant.sku || '',
        product.vendor,
        variant.price,
        variant.compare_at_price || '',
        variant.inventory_quantity,
        product.handle,
        product.status,
        now,
      ]);
    }
  }

  console.log(`➕ New variants to insert: ${rows.length}`);
  await appendRows(rows);

  console.log('✅ Variant sync complete');
}

run().catch(err => {
  console.error('❌ Sync failed:', err.message);
});
