import { createHmac, timingSafeEqual } from "crypto";
import { fromDubaiComponents } from "@/lib/date";

/**
 * Verifies the `X-Shopify-Hmac-Sha256` header against the raw request body.
 * Must run on the raw (unparsed) body text — the signature is computed over
 * the exact bytes Shopify sent, not a re-serialized JSON.parse/stringify.
 */
export function verifyShopifyWebhook(rawBody: string, hmacHeader: string | null): boolean {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret || !hmacHeader) return false;

  const computed = createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");

  const a = Buffer.from(computed);
  const b = Buffer.from(hmacHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}

type ShopifyAddress = {
  name?: string | null;
  address1?: string | null;
  address2?: string | null;
  city?: string | null;
  phone?: string | null;
};

type ShopifyLineItem = {
  name?: string | null;
  quantity?: number | null;
  product_id?: number | string | null;
  // Custom fields attached to the item itself rather than the order. The
  // delivery date/time picker moved from the cart to the product page on
  // 28 Sep 2026 (first order affected: #3628), which moved its answers here
  // from note_attributes. Same field names, same value formats.
  properties?: { name?: string | null; value?: string | null }[] | null;
};

export type ShopifyOrderPayload = {
  id: number | string;
  name: string;
  // Shopify's own random order token — the one behind order_status_url.
  // Stored so the order-confirmation email can link a customer straight to
  // their tracking page: Shopify renders that email the moment checkout
  // completes, before our webhook has created the order here, so it can't
  // reference our trackingToken — but it always has this one.
  token?: string | null;
  order_status_url?: string | null;
  note?: string | null;
  note_attributes?: { name?: string | null; value?: string | null }[] | null;
  email?: string | null;
  phone?: string | null;
  shipping_address?: ShopifyAddress | null;
  billing_address?: ShopifyAddress | null;
  line_items?: ShopifyLineItem[] | null;
};

/**
 * A dropdown the customer never touched still submits — as the prompt text
 * sitting in its first <option>. Stored as-is, "Please Select Time..." looks
 * like a real delivery window on the board and hides the fact that nobody
 * chose one, so it's treated as no answer at all: the order then lands in
 * Operations' "No date" review list, which is exactly where it belongs.
 */
function isUnansweredPrompt(value: string) {
  return /^please\s+(select|choose|pick)\b/i.test(value);
}

/**
 * One case-insensitive lookup across everywhere checkout can hang a custom
 * field: the line items' own properties and the order's note attributes.
 *
 * Line items are read first because that's where the current product-page
 * picker writes. Note attributes are the fallback, which is all that orders
 * placed before 28 Sep 2026 have — and, since those orders carry no line
 * item properties at all, they resolve exactly as they always did.
 *
 * Reading both also means a field moving between the two in future (Gift
 * Message, Sender Name, …) needs no change here.
 */
export function orderFieldLookup(order: ShopifyOrderPayload) {
  const map = new Map<string, string>();

  const add = (name?: string | null, value?: string | null) => {
    if (!name || value == null) return;
    const key = name.trim().toLowerCase();
    const text = value.trim();
    if (!text || isUnansweredPrompt(text)) return;
    // First writer wins, so line items take precedence over note attributes.
    if (!map.has(key)) map.set(key, text);
  };

  for (const item of order.line_items ?? []) {
    for (const property of item.properties ?? []) add(property?.name, property?.value);
  }
  for (const attr of order.note_attributes ?? []) add(attr?.name, attr?.value);

  return (key: string) => map.get(key.trim().toLowerCase()) ?? null;
}

/**
 * Checkout's delivery-date picker sends "DD-MM-YYYY" (e.g. "19-09-2026"),
 * not ISO order — confirmed against real Shopify order payloads after
 * orders with a chosen delivery date were silently landing with a null
 * deadline (and falling back to being sorted by createdAt, i.e. "today").
 * YYYY-MM-DD is also accepted in case that ever changes back.
 */
/**
 * The checkout's delivery date, in whatever punctuation it arrives with.
 *
 * It used to arrive as "10-12-2026" and this accepted only that and ISO. On
 * 12 December 2026 the date picker started sending "13/12/2026" instead, and
 * every order since lost its delivery date — silently, because the time slot
 * still came through, so an order would show a window and no day. Operations
 * had to put the date back by hand on each one.
 *
 * So don't be fussy about separators. Day comes first: that is what the
 * checkout sends, and it is how dates are written here. Where both numbers
 * could be a month there is nothing in the string to tell us otherwise, so
 * day-first stays the rule rather than a guess that silently differs.
 */
function parseDateComponents(dateStr: string): [number, number, number] | null {
  const parts = dateStr.trim().split(/[-/.\s]+/).filter(Boolean);
  if (parts.length !== 3 || parts.some((p) => !/^\d{1,4}$/.test(p))) return null;
  const [a, b, c] = parts.map(Number);

  // Year first means ISO: 2026-12-13.
  const [year, month, day] = a > 31 ? [a, b, c] : [c, b, a];

  if (year < 2000 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  // Catches 31/02 and the like, which would otherwise roll into March.
  if (new Date(Date.UTC(year, month - 1, day)).getUTCMonth() !== month - 1) return null;

  return [year, month, day];
}

/** "6:00 PM - 9:00 PM" → 21:00. Combined with the delivery date for deadlineAt. */
export function parseDeadline(dateStr: string | null, timeWindow: string | null): Date | null {
  const components = dateStr ? parseDateComponents(dateStr) : null;
  if (!components) {
    // A date we were sent but couldn't read is a format change, and last time
    // one of those cost a week of delivery dates before anyone traced it.
    // Say so where it will be seen rather than returning null quietly.
    if (dateStr) {
      console.error("Shopify: unreadable delivery date — checkout format may have changed", {
        value: dateStr,
      });
    }
    return null;
  }
  const [y, m, d] = components;

  const endTime = timeWindow?.split("-")[1]?.trim();
  const match = endTime?.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);

  if (!match) return fromDubaiComponents(y, m, d, 12, 0);

  let hour = parseInt(match[1], 10) % 12;
  if (match[3].toUpperCase() === "PM") hour += 12;
  const minute = parseInt(match[2], 10);

  // "12:00 AM" as a window's *end* time (e.g. "9:00 PM - 12:00 AM") means
  // midnight at the close of that day, not the start of it — the same
  // calendar day's delivery, just its very last moment. Using the instant
  // exactly at the next day's 00:00 (rather than 1ms before it) used to
  // push these orders into tomorrow's date bucket everywhere the app
  // groups orders by day, making a delivery scheduled for tonight
  // disappear from today's list.
  if (hour === 0) {
    return new Date(fromDubaiComponents(y, m, d, 0, minute).getTime() + 24 * 60 * 60 * 1000 - 1);
  }
  return fromDubaiComponents(y, m, d, hour, minute);
}

/**
 * Shopify's own order token, which the confirmation email links with. Sent as
 * `token` on the order payload, but that field has come and gone across API
 * versions — order_status_url embeds the same token
 * (…/orders/<token>/authenticate?key=…), so fall back to reading it from
 * there rather than silently losing the link for every new order.
 */
function shopifyOrderTokenFrom(order: ShopifyOrderPayload): string | null {
  const direct = order.token?.trim();
  if (direct) return direct;

  const url = order.order_status_url?.trim();
  if (!url) return null;
  return url.split("/orders/")[1]?.split("/")[0]?.split("?")[0]?.trim() || null;
}

/**
 * The order's lines, in Shopify's own order, ready for OrderItem.create().
 *
 * Deliberately separate from mapShopifyOrder's `bouquetName`, which stays a
 * joined summary string for the board and for older orders. That join can't
 * be undone — several product names contain commas ("Luxury Red, Pink &
 * White Rose Bouquet") — so the real lines have to be kept as lines.
 *
 * Product images aren't in the payload and are filled in separately; see
 * fetchProductImageUrl.
 */
export function mapShopifyLineItems(order: ShopifyOrderPayload) {
  return (order.line_items ?? [])
    .map((item, index) => ({
      position: index,
      name: item.name?.trim() || "Item",
      quantity: typeof item.quantity === "number" && item.quantity > 0 ? item.quantity : 1,
      shopifyProductId: item.product_id != null ? String(item.product_id) : null,
    }));
}

/** Maps a Shopify order payload to our Order.create() input. */
export function mapShopifyOrder(order: ShopifyOrderPayload) {
  const attr = orderFieldLookup(order);

  const recipient = order.shipping_address ?? order.billing_address ?? null;
  const recipientName = recipient?.name?.trim() || "Unknown recipient";
  const recipientPhone = recipient?.phone?.trim() || order.phone?.trim() || "";
  const deliveryAddress =
    [recipient?.address1, recipient?.address2].filter(Boolean).join(", ") || "Address not provided";
  const deliveryArea = recipient?.city?.trim() || null;

  const lineItems = order.line_items ?? [];
  const bouquetName =
    lineItems
      .map((li) => li.name?.trim())
      .filter(Boolean)
      .join(", ") || null;

  const deliveryMethodRaw = attr("Delivery Method");
  const deliveryMethod = deliveryMethodRaw
    ? deliveryMethodRaw.toLowerCase().includes("pickup")
      ? "PICKUP"
      : "DELIVERY"
    : null;

  const notesParts = [order.note?.trim() || null].filter(Boolean);

  return {
    orderNumber: order.name,
    source: "SHOPIFY" as const,
    shopifyOrderId: String(order.id),
    shopifyOrderToken: shopifyOrderTokenFrom(order),
    status: "NEW" as const,
    email: order.email?.trim() || null,
    senderName: attr("Sender Name"),
    senderPhone: attr("Sender Phone"),
    recipientName,
    recipientPhone,
    deliveryAddress,
    deliveryArea,
    deliveryMethod,
    cardMessage: attr("Gift Message"),
    bouquetName,
    notes: notesParts.length > 0 ? notesParts.join("\n") : null,
    deadlineAt: parseDeadline(attr("Delivery Date"), attr("Delivery Time")),
    deliveryTimeSlot: attr("Delivery Time"),
  };
}

/**
 * The order webhook's line_items only ever carry a product_id/variant_id,
 * never an image — Shopify has to be asked separately for the product's
 * photo. Used as the florist's reference image, since a bouquet name alone
 * ("Customized Letter – Red Roses Bouquet") isn't enough to go on. Returns
 * null on any failure (missing credentials, deleted product, rate limit,
 * etc.) so a hiccup here never blocks the order itself from being saved.
 */
export async function fetchProductImageUrl(productId: number | string): Promise<string | null> {
  const domain = process.env.SHOPIFY_STORE_DOMAIN;
  const token = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
  if (!domain || !token) return null;

  try {
    const res = await fetch(`https://${domain}/admin/api/2026-07/products/${productId}.json?fields=image`, {
      headers: { "X-Shopify-Access-Token": token },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.product?.image?.src ?? null;
  } catch {
    return null;
  }
}
