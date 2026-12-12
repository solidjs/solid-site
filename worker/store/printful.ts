/**
 * Printful API client (v1: sync products exist only there) for the store. Server-side only: Printful has no public
 * read-only token, so the secret token lives in the Worker and the browser talks to /api/store/* instead.
 *
 * Products, variants and the country list are cached in KV: they change rarely, Printful allows 120 requests a
 * minute, and a visitor should never wait on a dozen upstream calls.
 */
import type { Country, Image, Money, Product, ShippingRate, Variant } from "../../src/store/types.ts";
import { StoreError } from "./util.ts";

export interface PrintfulEnv {
  STATS: KVNamespace;
  /** Private token from the Printful developer portal, scopes: sync_products/read, orders. */
  PRINTFUL_TOKEN?: string;
  /** Only needed when the token is account-level instead of store-level. */
  PRINTFUL_STORE_ID?: string;
  /** Set to "false" to leave orders as drafts (never charged or fulfilled): for testing the whole flow with Stripe test keys. */
  PRINTFUL_CONFIRM?: string;
}

const API = "https://api.printful.com";
const TIMEOUT_MS = 15_000;
const PRODUCTS_FRESH_S = 10 * 60;
const COUNTRIES_FRESH_S = 24 * 60 * 60;
const MAX_PRODUCTS = 50;
/** Printful omits these anyway; Stripe would refuse them, so they are never offered. */
const NOT_SHIPPED_TO = new Set(["CU", "IR", "KP", "SY"]);
/** Availability statuses that mean "cannot be ordered right now". Anything else (including no status) is orderable. */
const UNAVAILABLE = new Set(["discontinued", "out_of_stock", "temporary_out_of_stock", "not_available", "unavailable"]);

/** A variant as kept on the server: the public fields plus the catalog id Printful needs for shipping quotes. */
export interface CatalogVariant extends Variant {
  catalogVariantId: number;
}
export interface CatalogProduct extends Omit<Product, "variants"> {
  variants: CatalogVariant[];
}

interface Envelope<T> {
  code?: number;
  result: T;
  paging?: { total: number; offset: number; limit: number };
  error?: { message?: string };
}

async function call<T>(env: PrintfulEnv, path: string, init: RequestInit = {}): Promise<Envelope<T>> {
  if (!env.PRINTFUL_TOKEN) throw new StoreError(503, "not_configured", "Printful is not configured.");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${env.PRINTFUL_TOKEN}`);
  headers.set("accept", "application/json");
  if (init.body) headers.set("content-type", "application/json");
  if (env.PRINTFUL_STORE_ID) headers.set("x-pf-store-id", env.PRINTFUL_STORE_ID);
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new StoreError(502, "printful_unreachable", error instanceof Error ? error.message : String(error));
  }
  const body = (await res.json().catch(() => null)) as (Envelope<T> & { result?: unknown }) | null;
  if (!res.ok || !body) {
    const detail = body?.error?.message ?? (typeof body?.result === "string" ? body.result : undefined);
    if (res.status !== 404) console.warn(`printful: ${init.method ?? "GET"} ${path} responded ${res.status}${detail ? `: ${detail}` : ""}`);
    throw new StoreError(res.status === 429 ? 503 : 502, `printful_${res.status}`, detail, res.status);
  }
  return body;
}

/** Returns a cached value, loading it when missing or older than `freshS`. A stale value is served if the load fails. */
async function cached<T>(env: PrintfulEnv, key: string, freshS: number, load: () => Promise<T>): Promise<T> {
  const hit = await env.STATS.get<{ at: number; value: T }>(key, "json");
  if (hit && Date.now() - hit.at < freshS * 1000) return hit.value;
  try {
    const value = await load();
    await env.STATS.put(key, JSON.stringify({ at: Date.now(), value }), { expirationTtl: 7 * 24 * 60 * 60 });
    return value;
  } catch (error) {
    if (hit) return hit.value;
    throw error;
  }
}

interface SyncProductSummary {
  id: number;
  name: string;
  variants: number;
  synced: number;
  thumbnail_url: string | null;
  is_ignored?: boolean;
}

interface SyncVariant {
  id: number;
  name: string;
  variant_id: number;
  retail_price: string | null;
  currency: string | null;
  is_ignored?: boolean;
  availability_status?: string | null;
  files?: { type?: string; preview_url?: string | null; thumbnail_url?: string | null }[];
  product?: { image?: string | null };
}

interface SyncProductDetail {
  sync_product: SyncProductSummary;
  sync_variants: SyncVariant[];
}

const image = (url: string | null | undefined, alt: string): Image | null => (url ? { url, altText: alt } : null);

/** "Solid Logo Tee - Black / M" -> "Black / M". */
const variantTitle = (productName: string, variantName: string) =>
  variantName.startsWith(`${productName} - `) ? variantName.slice(productName.length + 3) : variantName;

export function normalizeProduct(detail: SyncProductDetail): CatalogProduct | null {
  const { sync_product: p, sync_variants: raw } = detail;
  const variants: CatalogVariant[] = [];
  for (const v of raw) {
    if (v.is_ignored || !v.retail_price || !v.currency || !v.variant_id) continue;
    const preview = v.files?.find((f) => f.type === "preview")?.preview_url ?? v.files?.find((f) => f.type === "preview")?.thumbnail_url;
    variants.push({
      id: String(v.id),
      catalogVariantId: v.variant_id,
      title: variantTitle(p.name, v.name),
      availableForSale: !UNAVAILABLE.has(String(v.availability_status ?? "").toLowerCase()),
      price: { amount: Number(v.retail_price).toFixed(2), currencyCode: v.currency } satisfies Money,
      image: image(preview, `${p.name} ${variantTitle(p.name, v.name)}`),
    });
  }
  if (variants.length === 0) return null;
  return {
    id: String(p.id),
    title: p.name,
    description: "",
    availableForSale: variants.some((v) => v.availableForSale),
    image: image(p.thumbnail_url, p.name),
    variants,
  };
}

async function loadCatalog(env: PrintfulEnv): Promise<CatalogProduct[]> {
  const summaries: SyncProductSummary[] = [];
  for (let offset = 0; summaries.length < MAX_PRODUCTS; ) {
    const page = await call<SyncProductSummary[]>(env, `/store/products?offset=${offset}&limit=100`);
    summaries.push(...page.result);
    offset += page.result.length;
    if (!page.paging || page.result.length === 0 || offset >= page.paging.total) break;
  }
  const wanted = summaries.filter((s) => !s.is_ignored && s.synced > 0).slice(0, MAX_PRODUCTS);
  const products: CatalogProduct[] = [];
  // A few at a time: Printful limits requests per minute and each product is a separate call.
  for (let i = 0; i < wanted.length; i += 8) {
    const details = await Promise.all(wanted.slice(i, i + 8).map((s) => call<SyncProductDetail>(env, `/store/products/${s.id}`)));
    for (const d of details) {
      const product = normalizeProduct(d.result);
      if (product) products.push(product);
    }
  }
  return products;
}

export const getCatalog = (env: PrintfulEnv) => cached(env, "store:catalog:v1", PRODUCTS_FRESH_S, () => loadCatalog(env));

/** Drops the server-only fields. */
export const publicProducts = (catalog: CatalogProduct[]): Product[] =>
  catalog.map((p) => ({
    ...p,
    variants: p.variants.map(({ catalogVariantId: _omit, ...variant }) => variant),
  }));

export async function getCountries(env: PrintfulEnv): Promise<Country[]> {
  return cached(env, "store:countries:v1", COUNTRIES_FRESH_S, async () => {
    const { result } = await call<{ code: string; name: string; states: { code: string; name: string }[] | null }[]>(env, "/countries");
    return result
      .filter((c) => !NOT_SHIPPED_TO.has(c.code))
      .map((c) => ({ code: c.code, name: c.name, states: (c.states ?? []).map((s) => ({ code: s.code, name: s.name })) }));
  });
}

export interface RateItem {
  catalogVariantId: number;
  quantity: number;
}

export async function shippingRates(
  env: PrintfulEnv,
  destination: { country: string; state?: string },
  items: RateItem[],
  currency: string,
): Promise<ShippingRate[]> {
  const { result } = await call<
    { id: string; name: string; rate: string; currency: string; minDeliveryDays?: number | null; maxDeliveryDays?: number | null }[]
  >(env, "/shipping/rates", {
    method: "POST",
    body: JSON.stringify({
      recipient: { country_code: destination.country, ...(destination.state ? { state_code: destination.state } : {}) },
      items: items.map((i) => ({ variant_id: i.catalogVariantId, quantity: i.quantity })),
      currency,
    }),
  });
  return result.map((r) => ({
    id: r.id,
    name: r.name,
    rate: { amount: Number(r.rate).toFixed(2), currencyCode: r.currency || currency },
    minDays: r.minDeliveryDays ?? null,
    maxDays: r.maxDeliveryDays ?? null,
  }));
}

export interface OrderInput {
  externalId: string;
  shipping: string;
  recipient: {
    name: string;
    address1: string;
    address2?: string;
    city: string;
    state_code?: string;
    country_code: string;
    zip: string;
    phone?: string;
    email?: string;
  };
  items: { syncVariantId: number; quantity: number }[];
}

/** An order already created for this payment, or null. Lets a retried webhook finish without ordering twice. */
export async function findOrder(env: PrintfulEnv, externalId: string): Promise<{ id: number; status: string } | null> {
  try {
    const { result } = await call<{ id: number; status: string }>(env, `/orders/@${encodeURIComponent(externalId)}`);
    return result;
  } catch (error) {
    if (error instanceof StoreError && error.upstream === 404) return null;
    throw error;
  }
}

/** Creates the order and confirms it for fulfilment straight away (unless PRINTFUL_CONFIRM is "false"); Printful charges the account's payment method. */
export async function createOrder(env: PrintfulEnv, order: OrderInput): Promise<{ id: number; status: string }> {
  const { result } = await call<{ id: number; status: string }>(env, env.PRINTFUL_CONFIRM === "false" ? "/orders" : "/orders?confirm=true", {
    method: "POST",
    body: JSON.stringify({
      external_id: order.externalId,
      shipping: order.shipping,
      recipient: order.recipient,
      items: order.items.map((i) => ({ sync_variant_id: i.syncVariantId, quantity: i.quantity })),
    }),
  });
  return result;
}
