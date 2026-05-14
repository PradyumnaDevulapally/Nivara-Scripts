import dotenv from "dotenv";
import fetch from "node-fetch";
import { google } from "googleapis";

dotenv.config();

const SHOP = process.env.SHOPIFY_STORE;
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const API_VERSION = "2024-10";

const SHEET_ID = "1Ymy3t2DbkKdUk5NePGERkYn22aQ0OQhZWU25OP0481s";
const SHEET_NAME = "Sheet1";

// ---------------- GraphQL ----------------
const gql = async (query, variables = {}) => {
  const res = await fetch(
    `https://${SHOP}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": TOKEN,
      },
      body: JSON.stringify({ query, variables }),
    }
  );

  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
};

// ---------------- Get Product ID ----------------
const getProductId = async (handle) => {
  const query = `
    query ($handle: String!) {
      productByHandle(handle: $handle) {
        id
      }
    }
  `;

  const data = await gql(query, { handle });
  return data.productByHandle?.id || null;
};

// ---------------- Publish ----------------
const publishProduct = async (id) => {
  const mutation = `
    mutation ($id: ID!) {
      productUpdate(input: {
        id: $id,
        status: ACTIVE
      }) {
        product { id status }
        userErrors { message }
      }
    }
  `;

  return await gql(mutation, { id });
};

// ---------------- Main ----------------
const run = async () => {
  const auth = new google.auth.GoogleAuth({
    keyFile: "service-account.json",
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });

  const sheets = google.sheets({ version: "v4", auth });

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_NAME}!A2:A`,
  });

  const rows = res.data.values || [];

  for (const row of rows) {
    const handle = row[0];
    if (!handle) continue;

    try {
      const productId = await getProductId(handle);
      if (!productId) {
        console.log(`❌ Not found: ${handle}`);
        continue;
      }

      await publishProduct(productId);
      console.log(`✅ Published: ${handle}`);

    } catch (err) {
      console.log(`❌ Error: ${handle}`, err.message);
    }
  }

  console.log("Done.");
};

run();