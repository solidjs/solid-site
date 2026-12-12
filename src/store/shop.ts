/**
 * Browser side of the Solid Store. Products come from our own Worker (/api/store/*, see worker/store/), which gets
 * them from Printful; the cart lives in this browser and is only turned into a payment by the Worker, which looks
 * every price up again. Payment happens on Stripe's hosted checkout page; Printful prints and ships.
 */
import type { CartItem, CheckoutRequest, Country, Image, Money, Product, ShippingRate, ShippingRequest } from "./types";

export type { CartItem, Country, Image, Money, Product, ShippingRate, Variant } from "./types";

const CART_STORAGE_KEY = "solid-store-cart:v2";

/** An API failure with the Worker's stable error code, so the page can show a translated message. */
export class StoreApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/store/${path}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
  if (!res.ok || !data) throw new StoreApiError(data?.error ?? `http_${res.status}`, data?.message ?? `The store answered ${res.status}.`);
  return data;
}

export const fetchProducts = async (): Promise<Product[]> => (await api<{ products: Product[] }>("products")).products;
export const fetchCountries = async (): Promise<Country[]> => (await api<{ countries: Country[] }>("countries")).countries;
export const fetchRates = async (request: ShippingRequest): Promise<ShippingRate[]> => (await api<{ rates: ShippingRate[] }>("shipping", request)).rates;
/** Returns the Stripe-hosted checkout page to send the visitor to. */
export const startCheckout = async (request: CheckoutRequest): Promise<string> => (await api<{ url: string }>("checkout", request)).url;

export const formatMoney = (money: Money, lang: string) =>
  new Intl.NumberFormat(lang, { style: "currency", currency: money.currencyCode }).format(Number(money.amount));

export const addMoney = (a: Money, b: Money): Money => ({ amount: (Number(a.amount) + Number(b.amount)).toFixed(2), currencyCode: a.currencyCode });

// --- Cart --------------------------------------------------------------------------------------------------------

export interface CartLine {
  variantId: string;
  quantity: number;
  title: string;
  variantTitle: string;
  image: Image | null;
  unitPrice: Money;
  total: Money;
}

export interface Cart {
  lines: CartLine[];
  totalQuantity: number;
  subtotal: Money | null;
}

/** Joins the saved items with the live catalog. A saved item the store no longer sells simply drops out. */
export function buildCart(items: CartItem[], products: Product[]): Cart {
  const lines: CartLine[] = [];
  for (const item of items) {
    for (const product of products) {
      const variant = product.variants.find((v) => v.id === item.variantId);
      if (!variant) continue;
      lines.push({
        variantId: variant.id,
        quantity: item.quantity,
        title: product.title,
        variantTitle: product.variants.length > 1 ? variant.title : "",
        image: variant.image ?? product.image,
        unitPrice: variant.price,
        total: { amount: (Number(variant.price.amount) * item.quantity).toFixed(2), currencyCode: variant.price.currencyCode },
      });
    }
  }
  return {
    lines,
    totalQuantity: lines.reduce((n, l) => n + l.quantity, 0),
    subtotal: lines.length ? lines.map((l) => l.total).reduce(addMoney) : null,
  };
}

/** Sets a variant's quantity (at most 20, the most the Worker accepts); zero removes it. Keeps the order lines were added in. */
export function withQuantity(items: CartItem[], variantId: string, quantity: number): CartItem[] {
  const next = Math.min(quantity, 20);
  if (next < 1) return items.filter((i) => i.variantId !== variantId);
  return items.some((i) => i.variantId === variantId)
    ? items.map((i) => (i.variantId === variantId ? { ...i, quantity: next } : i))
    : [...items, { variantId, quantity: next }];
}

/** The cart is kept in localStorage so it survives a reload; storage can be blocked, so none of this ever throws. */
export function loadCart(): CartItem[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((i): i is CartItem => typeof i?.variantId === "string" && Number.isInteger(i?.quantity) && i.quantity > 0).slice(0, 20);
  } catch {
    return [];
  }
}

export function saveCart(items: CartItem[]) {
  try {
    if (items.length) localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
    else localStorage.removeItem(CART_STORAGE_KEY);
  } catch {
    /* storage unavailable: the cart lasts for this visit only */
  }
}
