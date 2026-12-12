/**
 * Just enough Stripe for the store, over plain `fetch` (no SDK in the Worker): create a Checkout Session and verify
 * the signature on a webhook. Payment goes to the Stripe account that owns STRIPE_SECRET_KEY.
 */
import { StoreError } from "./util.ts";

export interface StripeEnv {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
}

/** Stripe takes form-encoded bodies with bracketed nesting: a[b][0][c]=1. */
export function encodeForm(value: Record<string, unknown>): string {
  const parts: string[] = [];
  const add = (key: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((item, i) => add(`${key}[${i}]`, item));
    else if (typeof v === "object") for (const [k, inner] of Object.entries(v)) add(`${key}[${k}]`, inner);
    else parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  };
  for (const [k, v] of Object.entries(value)) add(k, v);
  return parts.join("&");
}

export async function stripePost<T>(env: StripeEnv, path: string, params: Record<string, unknown>): Promise<T> {
  if (!env.STRIPE_SECRET_KEY) throw new StoreError(503, "not_configured", "Stripe is not configured.");
  let res: Response;
  try {
    res = await fetch(`https://api.stripe.com/v1${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
      body: encodeForm(params),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new StoreError(502, "stripe_unreachable", error instanceof Error ? error.message : String(error));
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!res.ok || !body) {
    const detail = body?.error?.message;
    console.warn(`stripe: POST ${path} responded ${res.status}${detail ? `: ${detail}` : ""}`);
    throw new StoreError(502, `stripe_${res.status}`, detail, res.status);
  }
  return body;
}

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Checks a `Stripe-Signature` header (`t=<unix>,v1=<hmac>`) against the raw request body. The HMAC is SHA-256 over
 * `<t>.<body>` keyed with the endpoint's signing secret; timestamps outside the tolerance are replays.
 */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!header) return false;
  const fields = header.split(",").map((p) => p.trim().split("="));
  const timestamp = fields.find(([k]) => k === "t")?.[1];
  const signatures = fields.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!timestamp || signatures.length === 0 || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
  return signatures.some((s) => safeEqual(s, expected));
}
