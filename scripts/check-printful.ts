/**
 * Checks the Printful side of the store with your real token, without touching Stripe or creating any order:
 * lists what the store would show and asks for a shipping quote to Canada and Germany.
 *
 *   PRINTFUL_TOKEN=... node scripts/check-printful.ts
 *
 * Add PRINTFUL_STORE_ID=... when the token is account-level.
 */
import { getCatalog, getCountries, shippingRates } from "../worker/store/printful.ts";

const token = process.env.PRINTFUL_TOKEN;
if (!token) {
  console.error("Set PRINTFUL_TOKEN first (Printful developer portal, scopes: sync_products/read and orders).");
  process.exit(1);
}

const memory = new Map<string, string>();
const env = {
  PRINTFUL_TOKEN: token,
  PRINTFUL_STORE_ID: process.env.PRINTFUL_STORE_ID,
  STATS: {
    get: async (key: string) => (memory.has(key) ? JSON.parse(memory.get(key)!) : null),
    put: async (key: string, value: string) => void memory.set(key, value),
  } as unknown as KVNamespace,
};

const catalog = await getCatalog(env);
console.log(`${catalog.length} product(s):`);
for (const p of catalog) {
  const prices = [...new Set(p.variants.map((v) => `${v.price.amount} ${v.price.currencyCode}`))].join(", ");
  console.log(`  ${p.title}: ${p.variants.length} variant(s), ${prices}${p.availableForSale ? "" : " (sold out)"}`);
}
const countries = await getCountries(env);
console.log(`Ships to ${countries.length} countries.`);

const variant = catalog.flatMap((p) => p.variants).find((v) => v.availableForSale);
if (!variant) {
  console.log("No orderable variant found, so no shipping quote was tried.");
} else {
  for (const [country, state] of [["CA", "ON"], ["DE", undefined]] as const) {
    const rates = await shippingRates(env, { country, state }, [{ catalogVariantId: variant.catalogVariantId, quantity: 1 }], variant.price.currencyCode);
    console.log(`Shipping one "${variant.title}" to ${country}:`, rates.map((r) => `${r.name} ${r.rate.amount} ${r.rate.currencyCode}`).join(" | ") || "no rates");
  }
}
