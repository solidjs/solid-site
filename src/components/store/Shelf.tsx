import { createMemo, createSignal, createUniqueId, For, onSettled, Show, untrack } from "solid-js";
import { useI18n } from "../../i18n";
import {
  addMoney, buildCart, fetchCountries, fetchProducts, fetchRates, formatMoney, loadCart, saveCart, startCheckout, StoreApiError, withQuantity,
  type Cart, type CartItem, type Country, type Product, type ShippingRate,
} from "../../store/shop";
import { Badge } from "../Badge";
import { Button } from "../Button";
import { Dialog } from "../Dialog";
import { Icon } from "../Icon";
import { Skeleton } from "./Skeleton";
import styles from "./Store.module.css";

type Catalog = { state: "loading" } | { state: "ready"; products: Product[] } | { state: "error"; code: string };

/**
 * The product grid and the cart. Loaded on the client only (see routes/store.tsx): prices and stock come live from
 * our Worker (which reads Printful), and the cart belongs to the visitor, so none of it belongs in the prerendered
 * HTML. Checkout hands the cart to the Worker, which opens a Stripe-hosted payment page.
 */
export default function Shelf() {
  const { t, locale } = useI18n();
  const lang = () => locale().lang;

  const [catalog, setCatalog] = createSignal<Catalog>({ state: "loading" });
  const products = () => {
    const c = catalog();
    return c.state === "ready" ? c.products : [];
  };
  const [items, setItems] = createSignal<CartItem[]>(loadCart());
  const cart = createMemo(() => buildCart(items(), products()));

  const [countries, setCountries] = createSignal<Country[]>([]);
  const [countryCode, setCountryCode] = createSignal("");
  const [stateCode, setStateCode] = createSignal("");
  const [rates, setRates] = createSignal<ShippingRate[]>([]);
  const [rateId, setRateId] = createSignal("");
  const [ratesBusy, setRatesBusy] = createSignal(false);
  const [paying, setPaying] = createSignal(false);
  const [problem, setProblem] = createSignal<string | undefined>();
  const [notice, setNotice] = createSignal<"success" | "cancelled" | undefined>();

  const country = () => countries().find((c) => c.code === countryCode());
  const rate = () => rates().find((r) => r.id === rateId());

  function describe(error: unknown): string {
    if (!(error instanceof StoreApiError)) return t("Something went wrong: {message}", { message: error instanceof Error ? error.message : String(error) });
    switch (error.code) {
      case "not_configured": return t("The store is not open yet. Check back soon.");
      case "unavailable": return t("An item in your cart is no longer available. Remove it and try again.");
      case "no_shipping": return t("These items can't be shipped to that country.");
      case "rate_changed": return t("Shipping prices changed. Choose a shipping method again.");
      case "bad_state": return t("Choose a state or province.");
      default: return t("Something went wrong: {message}", { message: error.message });
    }
  }

  function loadProducts() {
    setCatalog({ state: "loading" });
    fetchProducts().then(
      (list) => {
        loadedProducts = list;
        setCatalog({ state: "ready", products: list });
        void quote();
      },
      (error) => setCatalog({ state: "error", code: error instanceof StoreApiError ? error.code : "unreachable" }),
    );
  }

  // Shipping quotes depend on the cart and the destination; a stale answer is dropped when a newer request started.
  // The inputs are passed in because a signal written a moment ago still reads its old value until the batch flushes.
  let quoteId = 0;
  // Plain copies of what the two loaders fetched, so a quote started right after one of them arrives sees it.
  let loadedProducts: Product[] = [];
  let loadedCountries: Country[] = [];
  async function quote(input: { items?: CartItem[]; country?: string; state?: string } = {}) {
    setRates([]);
    setRateId("");
    const c = loadedCountries.find((x) => x.code === (input.country ?? countryCode()));
    const state = input.state ?? stateCode();
    const lines = buildCart(input.items ?? items(), loadedProducts).lines;
    if (!c || lines.length === 0 || (c.states.length > 0 && !state)) return;
    const mine = ++quoteId;
    setRatesBusy(true);
    setProblem(undefined);
    try {
      const found = await fetchRates({
        country: c.code,
        state: c.states.length > 0 ? state : undefined,
        items: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
      });
      if (mine !== quoteId) return;
      setRates(found);
      setRateId(found[0]?.id ?? "");
    } catch (error) {
      if (mine === quoteId) setProblem(describe(error));
    } finally {
      if (mine === quoteId) setRatesBusy(false);
    }
  }

  function update(next: CartItem[]) {
    setItems(next);
    saveCart(next);
    void quote({ items: next });
  }
  const add = (variantId: string) => update(withQuantity(items(), variantId, (items().find((i) => i.variantId === variantId)?.quantity ?? 0) + 1));
  const setQuantity = (variantId: string, quantity: number) => update(withQuantity(items(), variantId, quantity));

  function chooseCountry(code: string) {
    setCountryCode(code);
    setStateCode("");
    void quote({ country: code, state: "" });
  }
  function chooseState(code: string) {
    setStateCode(code);
    void quote({ state: code });
  }

  async function pay() {
    const c = country();
    if (!c || !rateId()) return;
    setPaying(true);
    setProblem(undefined);
    try {
      const url = await startCheckout({
        country: c.code,
        state: c.states.length > 0 ? stateCode() : undefined,
        shippingId: rateId(),
        items: cart().lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
      });
      location.assign(url);
    } catch (error) {
      setProblem(describe(error));
      if (error instanceof StoreApiError && (error.code === "rate_changed" || error.code === "unavailable")) {
        if (error.code === "unavailable") loadProducts();
        void quote();
      }
      setPaying(false);
    }
  }

  onSettled(() => {
    loadProducts();
    fetchCountries().then(
      (list) => {
        loadedCountries = list;
        setCountries(list);
        // Start on the visitor's own country when the browser's language names one (en-CA -> Canada).
        const region = navigator.language.split("-")[1]?.toUpperCase();
        if (region && list.some((c) => c.code === region)) {
          setCountryCode(region);
          void quote({ country: region });
        }
      },
      () => {},
    );
    // Stripe sends the visitor back to /store?checkout=success or =cancelled.
    const result = new URLSearchParams(location.search).get("checkout");
    if (result === "success" || result === "cancelled") {
      setNotice(result);
      if (result === "success") {
        setItems([]);
        saveCart([]);
      }
      history.replaceState(null, "", location.pathname);
    }
  });

  const regionNames = () => new Intl.DisplayNames([lang()], { type: "region" });
  const countryLabel = (c: Country) => {
    try {
      return regionNames().of(c.code) ?? c.name;
    } catch {
      return c.name;
    }
  };
  const sortedCountries = createMemo(() => [...countries()].sort((a, b) => countryLabel(a).localeCompare(countryLabel(b), lang())));

  return (
    <>
      <Show when={notice()}>
        {(kind) => (
          <p class={kind() === "success" ? styles.thanks : styles.fine} role="status">
            {kind() === "success"
              ? t("Thank you! Your order is confirmed and a receipt is on its way to your email. Printful will print it and ship it to you.")
              : t("Checkout was cancelled. Your cart is still here.")}
          </p>
        )}
      </Show>
      <div class={styles.toolbar}>
        <p class={styles.note}>{t("Printed and shipped worldwide by Printful. Payment is handled securely by Stripe.")}</p>
        <Dialog
          title={t("Your cart")}
          triggerClass={styles.cartButton}
          trigger={
            <>
              <Icon name="shopping-cart" size={18} />
              <span>{t("Cart")}</span>
              <span class={styles.count}>{cart().totalQuantity}</span>
            </>
          }
        >
          <CartPanel
            cart={cart()}
            lang={lang()}
            countries={sortedCountries()}
            countryLabel={countryLabel}
            countryCode={countryCode()}
            stateCode={stateCode()}
            states={country()?.states ?? []}
            rates={rates()}
            rateId={rateId()}
            rate={rate()}
            ratesBusy={ratesBusy()}
            paying={paying()}
            problem={problem()}
            onQuantity={setQuantity}
            onCountry={chooseCountry}
            onState={chooseState}
            onRate={setRateId}
            onPay={pay}
          />
        </Dialog>
      </div>

      <Show when={catalog().state !== "error"} fallback={<StoreError code={(catalog() as { code: string }).code} onRetry={loadProducts} />}>
        <Show when={catalog().state === "ready"} fallback={<Skeleton />}>
          <Show when={products().length > 0} fallback={<p class={styles.status}>{t("The store is empty at the moment. Check back soon.")}</p>}>
            <ul class={styles.grid} aria-label={t("Products")}>
              <For each={products()}>
                {(product) => <ProductCard product={product} lang={lang()} cart={cart()} onAdd={add} />}
              </For>
            </ul>
          </Show>
        </Show>
      </Show>

    </>
  );
}

function StoreError(props: { code: string; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div class={styles.status} role="alert">
      <p>{props.code === "not_configured" ? t("The store is not open yet. Check back soon.") : t("The store could not be reached right now.")}</p>
      <Show when={props.code !== "not_configured"}>
        <Button icon="arrow-right" onClick={props.onRetry}>Try again</Button>
      </Show>
    </div>
  );
}

function ProductCard(props: { product: Product; lang: string; cart: Cart; onAdd: (variantId: string) => void }) {
  const { t } = useI18n();
  // A writable derived signal: starts on the first variant and follows the product if it changes.
  const [selected, setSelected] = createSignal(() => props.product.variants[0].id);
  // The description is clamped to three lines; "Read more" appears only when the text is actually cut off.
  const descriptionId = createUniqueId();
  const [expanded, setExpanded] = createSignal(false);
  const [clamped, setClamped] = createSignal(false);
  let description: HTMLParagraphElement | undefined;
  onSettled(() => {
    if (!description) return;
    const measure = () => {
      // While expanded nothing is cut off, so keep the last answer and leave the button in place.
      if (description && !untrack(expanded)) setClamped(description.scrollHeight > description.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(description);
    return () => observer.disconnect();
  });
  const variant = createMemo(() => props.product.variants.find((v) => v.id === selected()) ?? props.product.variants[0]);
  const image = () => variant().image ?? props.product.image;
  const inCart = () => props.cart.lines.find((l) => l.variantId === variant().id)?.quantity ?? 0;
  const soldOut = () => !variant().availableForSale;

  return (
    <li class={[styles.card, { [styles.hasItems]: inCart() > 0 }]}>
      <div class={styles.photo}>
        <Show when={image()} fallback={<Icon name="shopping-bag" size={40} />}>
          {(img) => <img src={img().url} alt={img().altText ?? props.product.title} loading="lazy" decoding="async" />}
        </Show>
        <Show when={soldOut()}>
          <Badge class={styles.badge}>Sold out</Badge>
        </Show>
        <Show when={inCart() > 0}>
          <span class={styles.inCartBadge} role="status">
            <Icon name="check" size={14} />
            {t("{n} in cart", { n: inCart() })}
          </span>
        </Show>
      </div>
      <div class={styles.info}>
        <div class={styles.heading}>
          <h3 class={styles.name}>{props.product.title}</h3>
          <span class={styles.price}>{formatMoney(variant().price, props.lang)}</span>
        </div>
        <Show when={props.product.description}>
          <p id={descriptionId} ref={description} class={[styles.description, { [styles.expanded]: expanded() }]}>
            {props.product.description}
          </p>
          <Show when={clamped() || expanded()}>
            <button type="button" class={styles.more} aria-expanded={expanded() ? "true" : "false"} aria-controls={descriptionId} onClick={() => setExpanded(!expanded())}>
              {expanded() ? t("Show less") : t("Read more")}
            </button>
          </Show>
        </Show>
        <div class={styles.actions}>
          <Show when={props.product.variants.length > 1}>
            <select
              class={styles.select}
              aria-label={t("Option for {name}", { name: props.product.title })}
              value={selected()}
              onChange={(e) => setSelected(e.currentTarget.value)}
            >
              <For each={props.product.variants} keyed={(v) => v.id}>
                {(v) => <option value={v().id} selected={v().id === selected()}>{v().title}</option>}
              </For>
            </select>
          </Show>
          <Button variant="primary" icon="plus" disabled={soldOut()} onClick={() => props.onAdd(variant().id)}>
            {inCart() > 0 ? "Add another" : "Add to cart"}
          </Button>
        </div>
      </div>
    </li>
  );
}

function CartPanel(props: {
  cart: Cart;
  lang: string;
  countries: Country[];
  countryLabel: (country: Country) => string;
  countryCode: string;
  stateCode: string;
  states: { code: string; name: string }[];
  rates: ShippingRate[];
  rateId: string;
  rate: ShippingRate | undefined;
  ratesBusy: boolean;
  paying: boolean;
  problem: string | undefined;
  onQuantity: (variantId: string, quantity: number) => void;
  onCountry: (code: string) => void;
  onState: (code: string) => void;
  onRate: (id: string) => void;
  onPay: () => void;
}) {
  const { t } = useI18n();
  const countryId = createUniqueId();
  const stateId = createUniqueId();
  const total = () => (props.rate && props.cart.subtotal ? addMoney(props.cart.subtotal, props.rate.rate) : null);
  const eta = (r: ShippingRate) =>
    r.minDays && r.maxDays ? t("{min} to {max} business days", { min: r.minDays, max: r.maxDays }) : "";
  return (
    <div class={styles.cart}>
      <Show when={props.cart.lines.length > 0} fallback={<p class={styles.empty}>{t("Your cart is empty.")}</p>}>
        <ul class={styles.lines}>
          <For each={props.cart.lines} keyed={(l) => l.variantId}>
            {(line) => (
              <li class={styles.line}>
                <Show when={line().image} fallback={<span class={styles.thumb} />}>
                  {(img) => <img class={styles.thumb} src={img().url} alt={img().altText ?? line().title} />}
                </Show>
                <div class={styles.lineInfo}>
                  <span class={styles.lineTitle}>{line().title}</span>
                  <Show when={line().variantTitle}>
                    <span class={styles.lineMeta}>{line().variantTitle}</span>
                  </Show>
                  <span class={styles.lineMeta}>{formatMoney(line().unitPrice, props.lang)}</span>
                </div>
                <div class={styles.stepper}>
                  <button type="button" class={styles.step} aria-label={t("Remove one {name}", { name: line().title })} onClick={() => props.onQuantity(line().variantId, line().quantity - 1)}>
                    <Icon name={line().quantity === 1 ? "trash" : "minus"} size={14} />
                  </button>
                  <span class={styles.qty} aria-live="polite">{line().quantity}</span>
                  <button type="button" class={styles.step} aria-label={t("Add one {name}", { name: line().title })} onClick={() => props.onQuantity(line().variantId, line().quantity + 1)}>
                    <Icon name="plus" size={14} />
                  </button>
                </div>
              </li>
            )}
          </For>
        </ul>

        <div class={styles.field}>
          <label for={countryId}>{t("Ship to")}</label>
          <select id={countryId} class={styles.select} value={props.countryCode} onChange={(e) => props.onCountry(e.currentTarget.value)}>
            <option value="">{t("Choose a country")}</option>
            <For each={props.countries} keyed={(c) => c.code}>
              {(c) => <option value={c().code}>{props.countryLabel(c())}</option>}
            </For>
          </select>
        </div>
        <Show when={props.states.length > 0}>
          <div class={styles.field}>
            <label for={stateId}>{t("State or province")}</label>
            <select id={stateId} class={styles.select} value={props.stateCode} onChange={(e) => props.onState(e.currentTarget.value)}>
              <option value="">{t("Choose a state or province")}</option>
              <For each={props.states} keyed={(s) => s.code}>
                {(s) => <option value={s().code}>{s().name}</option>}
              </For>
            </select>
          </div>
        </Show>

        <Show when={props.ratesBusy}>
          <p class={styles.fine} role="status">{t("Getting shipping prices…")}</p>
        </Show>
        <Show when={props.rates.length > 0}>
          <fieldset class={styles.rates}>
            <legend>{t("Shipping")}</legend>
            <For each={props.rates} keyed={(r) => r.id}>
              {(r) => (
                <label class={styles.rateOption}>
                  <input type="radio" name="shipping" value={r().id} checked={props.rateId === r().id} onChange={() => props.onRate(r().id)} />
                  <span class={styles.rateText}>
                    <span>{r().name}</span>
                    <Show when={eta(r())}>
                      <span class={styles.lineMeta}>{eta(r())}</span>
                    </Show>
                  </span>
                  <span>{formatMoney(r().rate, props.lang)}</span>
                </label>
              )}
            </For>
          </fieldset>
        </Show>

        <div class={styles.subtotal}>
          <span>{props.rate ? t("Total") : t("Subtotal")}</span>
          <strong>{formatMoney(total() ?? props.cart.subtotal!, props.lang)}</strong>
        </div>
        <p class={styles.fine}>{t("Duties and taxes may apply depending on where you live.")}</p>
        <Button variant="primary" size="lg" block iconAfter="arrow-up-right" disabled={!props.rate || props.paying || props.ratesBusy} onClick={props.onPay}>
          {props.paying ? t("Opening checkout…") : props.rate ? "Checkout" : t("Choose where to ship")}
        </Button>
      </Show>
      <Show when={props.problem}>
        <p class={styles.problem} role="alert">{props.problem}</p>
      </Show>
    </div>
  );
}
