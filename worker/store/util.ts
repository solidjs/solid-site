/** Small helpers for the store endpoints. */

/** An error with an HTTP status and a stable code the browser can switch on. */
export class StoreError extends Error {
  status: number;
  code: string;
  /** The status Printful or Stripe answered with, when the failure came from them. */
  upstream?: number;
  constructor(status: number, code: string, message?: string, upstream?: number) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    this.upstream = upstream;
  }
}

export const json = (data: unknown, init: ResponseInit & { cache?: string } = {}): Response => {
  const { cache, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("cache-control", cache ?? "no-store");
  return Response.json(data, { ...rest, headers });
};

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 19.99 USD -> 1999, 500 JPY -> 500. Stripe wants the smallest currency unit. */
export function minorUnits(amount: string | number, currency: string): number {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return Math.round(Number(amount) * 10 ** digits);
}

/** Reads a JSON body, refusing anything large: these endpoints only ever receive a small cart. */
export async function readJson(request: Request, maxBytes = 20_000): Promise<unknown> {
  const text = await request.text();
  if (text.length > maxBytes) throw new StoreError(413, "too_large");
  try {
    return JSON.parse(text);
  } catch {
    throw new StoreError(400, "bad_json");
  }
}
