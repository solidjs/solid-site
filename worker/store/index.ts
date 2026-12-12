/**
 * The store's API, mounted at /api/store/* by worker/index.ts.
 *
 *   GET  /api/store/products    products and variants from Printful (cached)
 *   GET  /api/store/countries   countries (and states) Printful ships to
 *   POST /api/store/shipping    shipping methods and prices for a cart going to a country
 *   POST /api/store/checkout    starts a Stripe Checkout for the cart and returns its URL
 *   POST /api/store/webhook     Stripe tells us a payment succeeded; we place the order with Printful
 *
 * Prices are never taken from the browser: the cart carries variant ids and quantities, and everything charged is
 * looked up again here. Setup and secrets are described in the README ("The store").
 */
import type { CartItem, CheckoutRequest, Country, ShippingRate, ShippingRequest } from "../../src/store/types.ts";
import {
  createOrder, findOrder, getCatalog, getCountries, publicProducts, shippingRates,
  type CatalogProduct, type CatalogVariant, type PrintfulEnv,
} from "./printful.ts";
import { stripePost, verifyStripeSignature, type StripeEnv } from "./stripe.ts";
import { json, minorUnits, readJson, sha256Hex, StoreError } from "./util.ts";

export interface StoreEnv extends PrintfulEnv, StripeEnv {}

const MAX_LINES = 20;
const MAX_QUANTITY = 20;

// --- Request parsing ---------------------------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseItems(raw: unknown): CartItem[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINES) throw new StoreError(400, "bad_cart", "The cart is empty or too large.");
  const merged = new Map<string, number>();
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.variantId !== "string" || !/^\d{1,20}$/.test(entry.variantId)) throw new StoreError(400, "bad_cart");
    const quantity = entry.quantity;
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw new StoreError(400, "bad_quantity");
    merged.set(entry.variantId, Math.min(MAX_QUANTITY, (merged.get(entry.variantId) ?? 0) + quantity));
  }
  return [...merged].map(([variantId, quantity]) => ({ variantId, quantity }));
}

async function parseDestination(env: StoreEnv, body: Record<string, unknown>): Promise<{ country: Country; state?: string }> {
  const code = typeof body.country === "string" ? body.country.toUpperCase() : "";
  const country = (await getCountries(env)).find((c) => c.code === code);
  if (!country) throw new StoreError(400, "bad_country", "The store does not ship to that country.");
  if (country.states.length === 0) return { country };
  const state = typeof body.state === "string" ? body.state : "";
  if (!country.states.some((s) => s.code === state)) throw new StoreError(400, "bad_state", "Choose a state or province.");
  return { country, state };
}

interface PricedLine {
  product: CatalogProduct;
  variant: CatalogVariant;
  quantity: number;
}

/** Looks every cart line up in the catalog; a line that no longer exists or cannot be ordered stops the request. */
async function priceCart(env: StoreEnv, items: CartItem[]): Promise<{ lines: PricedLine[]; currency: string }> {
  const catalog = await getCatalog(env);
  const lines: PricedLine[] = [];
  for (const item of items) {
    const product = catalog.find((p) => p.variants.some((v) => v.id === item.variantId));
    const variant = product?.variants.find((v) => v.id === item.variantId);
    if (!product || !variant || !variant.availableForSale) throw new StoreError(409, "unavailable", "An item in the cart is no longer available.");
    lines.push({ product, variant, quantity: item.quantity });
  }
  const currencies = new Set(lines.map((l) => l.variant.price.currencyCode));
  if (currencies.size !== 1) throw new StoreError(500, "mixed_currency");
  return { lines, currency: [...currencies][0] };
}

async function quote(env: StoreEnv, lines: PricedLine[], currency: string, destination: { country: Country; state?: string }): Promise<ShippingRate[]> {
  const rates = await shippingRates(
    env,
    { country: destination.country.code, state: destination.state },
    lines.map((l) => ({ catalogVariantId: l.variant.catalogVariantId, quantity: l.quantity })),
    currency,
  );
  if (rates.length === 0) throw new StoreError(422, "no_shipping", "These items cannot be shipped there.");
  return rates;
}

// --- Handlers ----------------------------------------------------------------------------------------------------

async function products(env: StoreEnv): Promise<Response> {
  return json({ products: publicProducts(await getCatalog(env)) }, { cache: "public, max-age=60, s-maxage=300" });
}

async function countries(env: StoreEnv): Promise<Response> {
  return json({ countries: await getCountries(env) }, { cache: "public, max-age=3600, s-maxage=86400" });
}

async function shipping(request: Request, env: StoreEnv): Promise<Response> {
  const body = await readJson(request);
  if (!isRecord(body)) throw new StoreError(400, "bad_request");
  const items = parseItems(body.items);
  const destination = await parseDestination(env, body);
  const { lines, currency } = await priceCart(env, items);
  return json({ rates: await quote(env, lines, currency, destination) });
}

async function checkout(request: Request, env: StoreEnv): Promise<Response> {
  const body = await readJson(request);
  if (!isRecord(body) || typeof body.shippingId !== "string") throw new StoreError(400, "bad_request");
  const items = parseItems(body.items);
  const destination = await parseDestination(env, body);
  const { lines, currency } = await priceCart(env, items);
  // Quoted again here, so the shipping price is Printful's and not whatever the browser says it was.
  const rate = (await quote(env, lines, currency, destination)).find((r) => r.id === body.shippingId);
  if (!rate) throw new StoreError(409, "rate_changed", "That shipping method is no longer available. Choose another.");

  const origin = new URL(request.url).origin;
  const delivery =
    rate.minDays && rate.maxDays
      ? { delivery_estimate: { minimum: { unit: "business_day", value: rate.minDays }, maximum: { unit: "business_day", value: rate.maxDays } } }
      : {};
  const session = await stripePost<{ url: string }>(env, "/checkout/sessions", {
    mode: "payment",
    success_url: `${origin}/store?checkout=success`,
    cancel_url: `${origin}/store?checkout=cancelled`,
    phone_number_collection: { enabled: true },
    shipping_address_collection: { allowed_countries: [destination.country.code] },
    shipping_options: [
      {
        shipping_rate_data: {
          type: "fixed_amount",
          display_name: rate.name,
          fixed_amount: { amount: minorUnits(rate.rate.amount, currency), currency: currency.toLowerCase() },
          ...delivery,
        },
      },
    ],
    line_items: lines.map((l) => ({
      quantity: l.quantity,
      price_data: {
        currency: currency.toLowerCase(),
        unit_amount: minorUnits(l.variant.price.amount, currency),
        product_data: {
          name: `${l.product.title} (${l.variant.title})`.slice(0, 250),
          images: l.variant.image ? [l.variant.image.url] : l.product.image ? [l.product.image.url] : undefined,
        },
      },
    })),
    // Read back by the webhook to place the Printful order. Compact: Stripe allows 500 characters per value.
    metadata: { cart: lines.map((l) => `${l.variant.id}:${l.quantity}`).join(","), ship: rate.id, country: destination.country.code },
  });
  if (!session.url) throw new StoreError(502, "stripe_no_url");
  return json({ url: session.url });
}

// --- Fulfilment --------------------------------------------------------------------------------------------------

interface StripeAddress {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
  country?: string | null;
}
interface StripeShipping {
  name?: string | null;
  address?: StripeAddress | null;
}
export interface CheckoutSession {
  id: string;
  payment_status?: string;
  metadata?: Record<string, string> | null;
  customer_details?: { email?: string | null; phone?: string | null; name?: string | null } | null;
  // Newer Stripe API versions moved the shipping address under collected_information.
  collected_information?: { shipping_details?: StripeShipping | null } | null;
  shipping_details?: StripeShipping | null;
}

/** Printful order ids from outside systems are short, so this is a fixed-length fingerprint of the Checkout Session. */
export const externalOrderId = async (sessionId: string) => `sw_${(await sha256Hex(sessionId)).slice(0, 29)}`;

/**
 * Places the Printful order for a paid Checkout Session. Safe to run twice: an order that already exists for this
 * payment is left alone, which matters because Stripe retries a webhook until it gets a 2xx.
 */
export async function fulfilSession(env: StoreEnv, session: CheckoutSession): Promise<"ordered" | "duplicate" | "ignored"> {
  const meta = session.metadata ?? {};
  if (!meta.cart || !meta.ship) return "ignored"; // not a payment this store started
  if (session.payment_status !== "paid") return "ignored";

  const externalId = await externalOrderId(session.id);
  if (await findOrder(env, externalId)) return "duplicate";

  const ship = session.collected_information?.shipping_details ?? session.shipping_details;
  const a = ship?.address;
  if (!a?.line1 || !a.city || !a.country || !a.postal_code) throw new StoreError(422, "no_address", `Session ${session.id} has no shipping address.`);
  const country = (await getCountries(env)).find((c) => c.code === a.country);
  const items = meta.cart.split(",").map((pair) => {
    const [id, quantity] = pair.split(":");
    return { syncVariantId: Number(id), quantity: Number(quantity) };
  });
  if (items.some((i) => !Number.isInteger(i.syncVariantId) || !Number.isInteger(i.quantity) || i.quantity < 1)) {
    throw new StoreError(422, "bad_metadata", `Session ${session.id} has an unreadable cart.`);
  }

  await createOrder(env, {
    externalId,
    shipping: meta.ship,
    items,
    recipient: {
      name: ship?.name || session.customer_details?.name || "Customer",
      address1: a.line1,
      ...(a.line2 ? { address2: a.line2 } : {}),
      city: a.city,
      ...(a.state && country && country.states.length > 0 ? { state_code: a.state } : {}),
      country_code: a.country,
      zip: a.postal_code,
      ...(session.customer_details?.phone ? { phone: session.customer_details.phone } : {}),
      ...(session.customer_details?.email ? { email: session.customer_details.email } : {}),
    },
  });
  return "ordered";
}

async function webhook(request: Request, env: StoreEnv): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new StoreError(503, "not_configured");
  const payload = await request.text();
  if (!(await verifyStripeSignature(payload, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET))) {
    throw new StoreError(400, "bad_signature");
  }
  const event = JSON.parse(payload) as { type: string; data: { object: CheckoutSession } };
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    try {
      const outcome = await fulfilSession(env, event.data.object);
      console.log(`store: session ${event.data.object.id} ${outcome}`);
    } catch (error) {
      // A non-2xx makes Stripe retry for up to three days, which is what we want for a Printful outage. For a
      // permanent failure (a discontinued variant) this line in `wrangler tail` is how you find out.
      console.error(`store: could not order for session ${event.data.object.id}:`, error);
      throw error instanceof StoreError ? error : new StoreError(500, "fulfilment_failed");
    }
  }
  return json({ received: true });
}

// --- Router ------------------------------------------------------------------------------------------------------

const methodNotAllowed = (allow: string) => new Response("Method not allowed", { status: 405, headers: { allow } });

export async function handleStore(request: Request, env: StoreEnv): Promise<Response> {
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/api\/store\/?/, "").replace(/\/$/, "");
  try {
    switch (route) {
      case "products":
        return request.method === "GET" ? await products(env) : methodNotAllowed("GET");
      case "countries":
        return request.method === "GET" ? await countries(env) : methodNotAllowed("GET");
      case "shipping":
      case "checkout": {
        if (request.method !== "POST") return methodNotAllowed("POST");
        // Browsers send Origin on cross-site POSTs; refuse anything that is not this site.
        const origin = request.headers.get("origin");
        if (origin && origin !== url.origin) throw new StoreError(403, "bad_origin");
        return route === "shipping" ? await shipping(request, env) : await checkout(request, env);
      }
      case "webhook":
        return request.method === "POST" ? await webhook(request, env) : methodNotAllowed("POST");
      default:
        return json({ error: "not_found" }, { status: 404 });
    }
  } catch (error) {
    if (error instanceof StoreError) return json({ error: error.code, message: error.message }, { status: error.status });
    console.error("store: unexpected error", error);
    return json({ error: "server_error" }, { status: 500 });
  }
}
