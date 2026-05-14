import fetch from "node-fetch";
import dotenv from "dotenv";
dotenv.config({ path: ".env.rings-bulk-sync" });

const SHOP = process.env.SHOPIFY_STORE;
const TOKEN = process.env.SHOPIFY_TOKEN;
const API_VERSION = "2024-10";

const run = async () => {
  const res = await fetch(
    `https://${SHOP}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": TOKEN,
      },
      body: JSON.stringify({
        query: `
        {
          currentBulkOperation(type: MUTATION) {
            id
            status
            objectCount
            errorCode
            url
            createdAt
            completedAt
          }
        }
      `,
      }),
    }
  );

  const json = await res.json();
  console.log(JSON.stringify(json.data.currentBulkOperation, null, 2));
};

run();