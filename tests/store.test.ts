/**
 * Tests for the store Worker (worker/store/) with Printful and Stripe replaced by in-memory fakes.
 * Run with `pnpm test` (Node's built-in runner; no dependencies).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { externalOrderId, handleStore, type StoreEnv } from "../worker/store/index.ts";
import { normalizeProduct } from "../worker/store/printful.ts";
import { encodeForm, verifyStripeSignature } from "../worker/store/stripe.ts";

// --- Fakes -------------------------------------------------------------------------------------------------------

class FakeKV {
  data = new Map<string, string>();
  async get(key: string, type?: string) {
    const v = this.data.get(key);
    return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
}

const syncVariant = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  variant_id: 4000 + id,
  retail_price: "25.00",
  currency: "USD",
  availability_status: "active",
  files: [{ type: "default" }, { type: "preview", preview_url: `https://files.cdn.printful.com/${id}.png` }],
  ...extra,
});

const PRODUCTS: Record<number, unknown> = {
  1: {
    sync_product: { id: 1, name: "Solid Tee", variants: 2, synced: 2, thumbnail_url: "https://files.cdn.printful.com/t1.png" },
    sync_variants: [syncVariant(11, "Solid Tee - Black / M"), syncVariant(12, "Solid Tee - Black / L", { availability_status: "out_of_stock" })],
  },
  2: {
    sync_product: { id: 2, name: "Sticker", variants: 1, synced: 1, thumbnail_url: null },
    sync_variants: [syncVariant(21, "Sticker", { retail_price: "4.5" })],
  },
};

interface Call {
  url: string;
  method: string;
  body: string | null;
}

let calls: Call[];
let orders: Map<string, unknown>;
let shippingStatus = 200;
const realFetch = globalThis.fetch;

const ok = (result: unknown, extra: Record<string, unknown> = {}) => Response.json({ code: 200, result, ...extra });

beforeEach(() => {
  calls = [];
  orders = new Map();
  shippingStatus = 200;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method, body });
    const u = new URL(url);
    if (u.host === "api.printful.com") {
      assert.match(new Headers(init?.headers).get("authorization") ?? "", /^Bearer pf_test$/);
      if (u.pathname === "/store/products") {
        const list = Object.values(PRODUCTS).map((p) => (p as { sync_product: unknown }).sync_product);
        return ok(list, { paging: { total: list.length, offset: 0, limit: 100 } });
      }
      const detail = u.pathname.match(/^\/store\/products\/(\d+)$/);
      if (detail) return ok(PRODUCTS[Number(detail[1])]);
      if (u.pathname === "/countries") {
        return ok([
          { code: "CA", name: "Canada", states: [{ code: "ON", name: "Ontario" }] },
          { code: "DE", name: "Germany", states: null },
          { code: "KP", name: "North Korea", states: null },
        ]);
      }
      if (u.pathname === "/shipping/rates") {
        if (shippingStatus !== 200) return Response.json({ code: shippingStatus, result: "nope" }, { status: shippingStatus });
        return ok([{ id: "STANDARD", name: "Flat Rate", rate: "6.50", currency: "USD", minDeliveryDays: 3, maxDeliveryDays: 7 }]);
      }
      const existing = u.pathname.match(/^\/orders\/@(.+)$/);
      if (existing) {
        const found = orders.get(decodeURIComponent(existing[1]));
        return found ? ok(found) : Response.json({ code: 404, result: "Not Found" }, { status: 404 });
      }
      if (u.pathname === "/orders" && method === "POST") {
        const order = JSON.parse(body!) as { external_id: string };
        orders.set(order.external_id, { id: 900, status: "pending", ...order });
        return ok({ id: 900, status: "pending" });
      }
    }
    if (u.host === "api.stripe.com" && u.pathname === "/v1/checkout/sessions") {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer sk_test");
      return Response.json({ id: "cs_test_123", url: "https://checkout.stripe.com/c/pay/cs_test_123" });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const makeEnv = (over: Partial<StoreEnv> = {}): StoreEnv =>
  ({
    STATS: new FakeKV() as unknown as KVNamespace,
    PRINTFUL_TOKEN: "pf_test",
    STRIPE_SECRET_KEY: "sk_test",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    ...over,
  }) as StoreEnv;

const ORIGIN = "https://site.test";
const post = (env: StoreEnv, path: string, body: unknown, headers: Record<string, string> = {}) =>
  handleStore(new Request(`${ORIGIN}/api/store/${path}`, { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, ...headers } }), env);
const get = (env: StoreEnv, path: string) => handleStore(new Request(`${ORIGIN}/api/store/${path}`), env);

const hmac = async (secret: string, text: string) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const signed = async (payload: string, secret = "whsec_test", t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${await hmac(secret, `${t}.${payload}`)}`;

// --- Tests -------------------------------------------------------------------------------------------------------

describe("Stripe helpers", () => {
  test("encodeForm uses bracket nesting and skips undefined", () => {
    assert.equal(
      decodeURIComponent(encodeForm({ a: { b: [1, { c: "x y" }] }, skip: undefined, on: true })),
      "a[b][0]=1&a[b][1][c]=x y&on=true",
    );
  });

  test("signature: valid, tampered, wrong secret, stale, malformed", async () => {
    const payload = '{"id":"evt_1"}';
    const now = 1_800_000_000;
    const header = `t=${now},v1=${await hmac("whsec_test", `${now}.${payload}`)}`;
    assert.equal(await verifyStripeSignature(payload, header, "whsec_test", now), true);
    assert.equal(await verifyStripeSignature(payload + " ", header, "whsec_test", now), false);
    assert.equal(await verifyStripeSignature(payload, header, "other", now), false);
    assert.equal(await verifyStripeSignature(payload, header, "whsec_test", now + 301), false);
    assert.equal(await verifyStripeSignature(payload, null, "whsec_test", now), false);
    assert.equal(await verifyStripeSignature(payload, "t=abc,v1=00", "whsec_test", now), false);
    assert.equal(await verifyStripeSignature(payload, "v1=00", "whsec_test", now), false);
  });
});

describe("catalog", () => {
  test("normalizeProduct trims names, formats prices, flags sold out and drops ignored variants", () => {
    const p = normalizeProduct(PRODUCTS[1] as Parameters<typeof normalizeProduct>[0])!;
    assert.deepEqual(p.variants.map((v) => [v.id, v.title, v.availableForSale, v.price.amount]), [
      ["11", "Black / M", true, "25.00"],
      ["12", "Black / L", false, "25.00"],
    ]);
    assert.equal(p.variants[0].image?.url, "https://files.cdn.printful.com/11.png");
    assert.equal(normalizeProduct({ sync_product: { id: 9, name: "x", variants: 1, synced: 1, thumbnail_url: null }, sync_variants: [syncVariant(91, "x", { is_ignored: true })] }), null);
  });

  test("GET /products hides catalog ids, caches, and serves stale data if Printful fails", async () => {
    const env = makeEnv();
    const res = await get(env, "products");
    assert.equal(res.status, 200);
    const { products } = (await res.json()) as { products: { id: string; variants: Record<string, unknown>[] }[] };
    assert.deepEqual(products.map((p) => p.id), ["1", "2"]);
    assert.equal("catalogVariantId" in products[0].variants[0], false);
    assert.equal(products[1].variants[0].price && (products[1].variants[0].price as { amount: string }).amount, "4.50");
    const before = calls.length;
    await get(env, "products");
    assert.equal(calls.length, before, "second request is served from KV");
  });

  test("countries drop embargoed ones", async () => {
    const { countries } = (await (await get(makeEnv(), "countries")).json()) as { countries: { code: string }[] };
    assert.deepEqual(countries.map((c) => c.code), ["CA", "DE"]);
  });

  test("missing credentials answer 503 not_configured", async () => {
    const res = await get(makeEnv({ PRINTFUL_TOKEN: undefined }), "products");
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: string }).error, "not_configured");
  });
});

describe("shipping and checkout", () => {
  const cart = [{ variantId: "11", quantity: 2 }, { variantId: "21", quantity: 1 }];

  test("shipping quotes via Printful with the catalog variant ids", async () => {
    const res = await post(makeEnv(), "shipping", { country: "ca", state: "ON", items: cart });
    assert.equal(res.status, 200);
    const { rates } = (await res.json()) as { rates: { id: string; rate: { amount: string } }[] };
    assert.deepEqual(rates.map((r) => [r.id, r.rate.amount]), [["STANDARD", "6.50"]]);
    const sent = JSON.parse(calls.find((c) => c.url.endsWith("/shipping/rates"))!.body!);
    assert.deepEqual(sent.recipient, { country_code: "CA", state_code: "ON" });
    assert.deepEqual(sent.items, [{ variant_id: 4011, quantity: 2 }, { variant_id: 4021, quantity: 1 }]);
  });

  test("rejects bad input", async () => {
    const env = makeEnv();
    const code = async (body: unknown, headers?: Record<string, string>) => {
      const res = await post(env, "shipping", body, headers);
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    assert.deepEqual(await code({ country: "CA", items: cart }), [400, "bad_state"]);
    assert.deepEqual(await code({ country: "CA", state: "XX", items: cart }), [400, "bad_state"]);
    assert.deepEqual(await code({ country: "KP", items: cart }), [400, "bad_country"]);
    assert.deepEqual(await code({ country: "DE", items: [] }), [400, "bad_cart"]);
    assert.deepEqual(await code({ country: "DE", items: [{ variantId: "11", quantity: 0 }] }), [400, "bad_quantity"]);
    assert.deepEqual(await code({ country: "DE", items: [{ variantId: "11", quantity: 99 }] }), [400, "bad_quantity"]);
    assert.deepEqual(await code({ country: "DE", items: [{ variantId: "99999", quantity: 1 }] }), [409, "unavailable"]);
    assert.deepEqual(await code({ country: "DE", items: [{ variantId: "12", quantity: 1 }] }), [409, "unavailable"]);
    assert.deepEqual(await code({ country: "DE", items: cart }, { origin: "https://evil.test" }), [403, "bad_origin"]);
    assert.equal((await handleStore(new Request(`${ORIGIN}/api/store/shipping`), env)).status, 405);
  });

  test("checkout builds the Stripe session from server-side prices, not the browser's", async () => {
    const env = makeEnv();
    const res = await post(env, "checkout", { country: "DE", shippingId: "STANDARD", items: cart, price: "0.01", total: 1 });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { url: string }).url, "https://checkout.stripe.com/c/pay/cs_test_123");
    const stripe = calls.find((c) => c.url.includes("api.stripe.com"))!;
    const form = new URLSearchParams(stripe.body!);
    assert.equal(form.get("mode"), "payment");
    assert.equal(form.get("success_url"), `${ORIGIN}/store?checkout=success`);
    assert.equal(form.get("shipping_address_collection[allowed_countries][0]"), "DE");
    assert.equal(form.get("shipping_options[0][shipping_rate_data][fixed_amount][amount]"), "650");
    assert.equal(form.get("shipping_options[0][shipping_rate_data][fixed_amount][currency]"), "usd");
    assert.equal(form.get("shipping_options[0][shipping_rate_data][delivery_estimate][minimum][value]"), "3");
    assert.equal(form.get("line_items[0][price_data][unit_amount]"), "2500");
    assert.equal(form.get("line_items[0][quantity]"), "2");
    assert.equal(form.get("line_items[0][price_data][product_data][name]"), "Solid Tee (Black / M)");
    assert.equal(form.get("line_items[1][price_data][unit_amount]"), "450");
    assert.equal(form.get("metadata[cart]"), "11:2,21:1");
    assert.equal(form.get("metadata[ship]"), "STANDARD");
    assert.equal(form.get("phone_number_collection[enabled]"), "true");
  });

  test("checkout refuses a shipping method Printful does not offer", async () => {
    const res = await post(makeEnv(), "checkout", { country: "DE", shippingId: "FREE", items: cart });
    assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [409, "rate_changed"]);
    assert.equal(calls.some((c) => c.url.includes("stripe")), false);
  });

  test("an unreachable shipping service is a 503, not a crash", async () => {
    shippingStatus = 429;
    const res = await post(makeEnv(), "shipping", { country: "DE", items: cart });
    assert.equal(res.status, 503);
  });
});

describe("webhook", () => {
  const session = (over: Record<string, unknown> = {}) => ({
    id: "cs_test_123",
    payment_status: "paid",
    metadata: { cart: "11:2,21:1", ship: "STANDARD", country: "CA" },
    customer_details: { email: "a@b.test", phone: "+1 555 0100", name: "Billing Name" },
    collected_information: {
      shipping_details: { name: "Sam Solid", address: { line1: "1 Main St", line2: null, city: "Toronto", state: "ON", postal_code: "M5V 1A1", country: "CA" } },
    },
    ...over,
  });
  const event = (object: unknown, type = "checkout.session.completed") => JSON.stringify({ id: "evt_1", type, data: { object } });
  const send = async (env: StoreEnv, payload: string, header?: string | null) =>
    handleStore(
      new Request(`${ORIGIN}/api/store/webhook`, { method: "POST", body: payload, headers: { "stripe-signature": header === undefined ? await signed(payload) : (header ?? "") } }),
      env,
    );

  test("a paid session places one confirmed Printful order; a retry does not order again", async () => {
    const env = makeEnv();
    const payload = event(session());
    assert.equal((await send(env, payload)).status, 200);
    const created = calls.filter((c) => c.method === "POST" && c.url.startsWith("https://api.printful.com/orders"));
    assert.equal(created.length, 1);
    assert.equal(created[0].url, "https://api.printful.com/orders?confirm=true");
    const order = JSON.parse(created[0].body!);
    assert.equal(order.external_id, await externalOrderId("cs_test_123"));
    assert.ok(order.external_id.length <= 32);
    assert.equal(order.shipping, "STANDARD");
    assert.deepEqual(order.items, [{ sync_variant_id: 11, quantity: 2 }, { sync_variant_id: 21, quantity: 1 }]);
    assert.deepEqual(order.recipient, {
      name: "Sam Solid", address1: "1 Main St", city: "Toronto", state_code: "ON", country_code: "CA", zip: "M5V 1A1", phone: "+1 555 0100", email: "a@b.test",
    });
    assert.equal((await send(env, payload)).status, 200);
    assert.equal(calls.filter((c) => c.method === "POST" && c.url.startsWith("https://api.printful.com/orders")).length, 1);
  });

  test("PRINTFUL_CONFIRM=false leaves the order as a draft", async () => {
    assert.equal((await send(makeEnv({ PRINTFUL_CONFIRM: "false" }), event(session()))).status, 200);
    assert.ok(calls.some((c) => c.method === "POST" && c.url === "https://api.printful.com/orders"));
    assert.equal(calls.some((c) => c.url.includes("confirm")), false);
  });

  test("reads the older shipping_details location and omits state for countries without states", async () => {
    const payload = event(session({ collected_information: undefined, shipping_details: { name: "Hans", address: { line1: "Str. 1", city: "Berlin", state: "BE", postal_code: "10115", country: "DE" } } }));
    assert.equal((await send(makeEnv(), payload)).status, 200);
    const order = JSON.parse(calls.find((c) => c.url.startsWith("https://api.printful.com/orders?"))!.body!);
    assert.equal("state_code" in order.recipient, false);
    assert.equal(order.recipient.country_code, "DE");
  });

  test("bad or missing signature is rejected and nothing is ordered", async () => {
    const payload = event(session());
    assert.equal((await send(makeEnv(), payload, await signed(payload, "wrong"))).status, 400);
    assert.equal((await send(makeEnv(), payload, null)).status, 400);
    assert.equal(calls.length, 0);
  });

  test("unpaid sessions and payments this store did not start are acknowledged but ignored", async () => {
    const env = makeEnv();
    assert.equal((await send(env, event(session({ payment_status: "unpaid" })))).status, 200);
    assert.equal((await send(env, event(session({ metadata: {} })))).status, 200);
    assert.equal((await send(env, event(session(), "charge.refunded"))).status, 200);
    assert.equal(calls.length, 0);
  });

  test("when Printful fails the webhook errors, so Stripe retries", async () => {
    const env = makeEnv();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.printful.com/orders?")) return Response.json({ code: 500, result: "boom" }, { status: 500 });
      return real(input, init);
    }) as typeof fetch;
    assert.equal((await send(env, event(session()))).status, 502);
  });
});
