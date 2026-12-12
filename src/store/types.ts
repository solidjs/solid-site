/**
 * Shapes shared by the store's browser code (src/store/shop.ts) and the Worker that serves it (worker/store/).
 * Type-only: nothing here may import runtime code, because the Worker and the tests load it directly.
 */

export interface Money {
  /** A decimal string such as "19.99". */
  amount: string;
  currencyCode: string;
}

export interface Image {
  url: string;
  altText: string | null;
}

export interface Variant {
  /** The Printful sync variant id, as a string. */
  id: string;
  title: string;
  availableForSale: boolean;
  price: Money;
  image: Image | null;
}

export interface Product {
  id: string;
  title: string;
  description: string;
  availableForSale: boolean;
  image: Image | null;
  variants: Variant[];
}

export interface State {
  code: string;
  name: string;
}

export interface Country {
  /** ISO 3166-1 alpha-2, e.g. "CA". */
  code: string;
  name: string;
  /** Present for countries where a state or province is needed to quote shipping (US, CA, AU and a few others). */
  states: State[];
}

export interface ShippingRate {
  id: string;
  name: string;
  rate: Money;
  minDays: number | null;
  maxDays: number | null;
}

export interface CartItem {
  variantId: string;
  quantity: number;
}

export interface Destination {
  country: string;
  state?: string;
}

export interface ShippingRequest extends Destination {
  items: CartItem[];
}

export interface CheckoutRequest extends ShippingRequest {
  shippingId: string;
}
