// export_variants.js
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import dotenv from 'dotenv';
dotenv.config();

const SHOP = process.env.SHOP;
const TOKEN = process.env.ACCESS_TOKEN;
if (!SHOP || !TOKEN) {
  console.error('Set SHOP and ACCESS_TOKEN in .env');
  process.exit(1);
}

const API_PREFIX = `https://${SHOP}/admin/api/2024-10`;
const OUT = path.resolve(process.cwd(), 'variants.csv');

async function fetchProductsBatch(sinceId = 0, limit = 250) {
  const url = `${API_PREFIX}/products.json?limit=${limit}${sinceId ? `&since_id=${sinceId}` : ''}`;
  const res = await axios.get(url, { headers: { 'X-Shopify-Access-Token': TOKEN } });
  return res.data.products || [];
}

async function main() {
  let sinceId = 0;
  const rows = [];
  while (true) {
    const products = await fetchProductsBatch(sinceId);
    if (!products.length) break;
    for (const product of products) {
      const handle = product.handle || '';
      const title = product.title || '';
      for (const v of product.variants || []) {
        const optionValues = (v.option1 || '') + (v.option2 ? ' / ' + v.option2 : '') + (v.option3 ? ' / ' + v.option3 : '');
        rows.push({
          variant_id: v.id,
          product_id: product.id,
          product_handle: handle,
          sku: v.sku || '',
          title,
          option_values: optionValues
        });
      }
    }
    // set sinceId to last product.id to paginate
    sinceId = products[products.length - 1].id;
    // small delay to be polite
    await new Promise(r => setTimeout(r, 300));
  }

  const csv = stringify(rows, { header: true });
  fs.writeFileSync(OUT, csv, 'utf8');
  console.log(`Wrote ${rows.length} variants to ${OUT}`);
}

main().catch(err => {
  console.error(err.response?.data || err.message || err);
  process.exit(1);
});
