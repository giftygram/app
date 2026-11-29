/**
 * Turning a written delivery address into a point on the map.
 *
 * Nothing about routes or distance-based pay can work until every order has
 * coordinates, and only 4% of orders arrive with a map link pasted on them.
 * Asking Operations to paste a pin for all ~70 orders a day is not a plan, so
 * the address itself is looked up and a human is only pulled in when the
 * lookup isn't good enough to drive to.
 *
 * Dubai addresses are building names rather than street numbers ("Binghatti
 * Apex JVC district 10"), which Google handles well — but the same system
 * also produces "Dubai" and "Ajman, Ajman", which it will cheerfully "find"
 * at the centre of the emirate. Precision is therefore the whole game: a
 * confident-looking wrong point sends a rider to the wrong place and gets
 * paid for as if it were right.
 */

const GEOCODE_URL = "https://maps.googleapis.com/maps/api/geocode/json";
const TIMEOUT_MS = 8_000;

/** Google's own precision ladder, best first. */
export type Precision = "ROOFTOP" | "RANGE_INTERPOLATED" | "GEOMETRIC_CENTER" | "APPROXIMATE";

/**
 * Precise enough to route and pay against.
 *
 * Set from measurement, not instinct. Across 300 real orders: 44% come back
 * ROOFTOP, and a further 31% GEOMETRIC_CENTER — which on these addresses
 * means the right street or complex ("Damac Zada Tower" to Marasi Drive,
 * "Executive Tower" to Executive Towers J), just not the exact door. A few
 * hundred metres is nothing against a 30km route: it moves the pay by about
 * 0.4 AED and never changes the order of stops, and the driver has the
 * written address and a phone for the last stretch. Excluding it would have
 * thrown away a third of the usable orders for no real gain.
 *
 * APPROXIMATE is the line. That is the middle of an emirate — "Dubai",
 * "Dibba Fujairah" — and can be 10km out, which would both misroute and
 * mispay. Those need a pin from the customer.
 */
const ROUTABLE: Precision[] = ["ROOFTOP", "RANGE_INTERPOLATED", "GEOMETRIC_CENTER"];

/** Pinpoint accurate, as opposed to merely good enough to measure. */
export function isExactPrecision(precision: string | null | undefined) {
  return precision === "PIN" || precision === "ROOFTOP" || precision === "RANGE_INTERPOLATED";
}

export function isRoutablePrecision(precision: string | null | undefined) {
  return !!precision && (precision === "PIN" || ROUTABLE.includes(precision as Precision));
}

export type GeocodeResult = {
  latitude: number;
  longitude: number;
  precision: Precision;
  /** What Google decided the address was — shown to Operations to sanity-check. */
  label: string;
  /** Google's own warning that it had to drop part of the address to match. */
  partialMatch: boolean;
};

export type GeocodeOutcome =
  | { ok: true; result: GeocodeResult }
  | { ok: false; reason: "no-key" | "no-match" | "outside-uae" | "error"; detail?: string };

/** Generously drawn box around the UAE — same bounds the pin parser uses. */
const UAE_BOUNDS = { minLat: 22, maxLat: 27, minLng: 51, maxLng: 57 };

function insideUae(lat: number, lng: number) {
  return (
    lat >= UAE_BOUNDS.minLat && lat <= UAE_BOUNDS.maxLat &&
    lng >= UAE_BOUNDS.minLng && lng <= UAE_BOUNDS.maxLng
  );
}

/**
 * Looks up one address.
 *
 * Returns a reason rather than throwing: a failed lookup is an ordinary
 * outcome here (plenty of addresses genuinely are "Dubai"), and it must never
 * stop an order being saved.
 */
export async function geocodeAddress(
  address: string,
  area?: string | null
): Promise<GeocodeOutcome> {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return { ok: false, reason: "no-key" };

  const query = [address.trim(), area?.trim(), "United Arab Emirates"]
    .filter(Boolean)
    .join(", ");
  if (!address.trim()) return { ok: false, reason: "no-match" };

  const url = new URL(GEOCODE_URL);
  url.searchParams.set("address", query);
  url.searchParams.set("key", key);
  // Bias, not a filter: results outside the box are rejected below instead,
  // so a bad bias can never silently drop a real address.
  url.searchParams.set("region", "ae");
  url.searchParams.set("components", "country:AE");

  let data: {
    status: string;
    error_message?: string;
    results?: {
      geometry: { location: { lat: number; lng: number }; location_type: string };
      formatted_address: string;
      partial_match?: boolean;
    }[];
  };
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = await res.json();
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    return { ok: false, reason: "error", detail: timedOut ? "Google timed out" : String(error) };
  }

  if (data.status === "ZERO_RESULTS") return { ok: false, reason: "no-match" };
  if (data.status !== "OK" || !data.results?.length) {
    return { ok: false, reason: "error", detail: data.error_message ?? data.status };
  }

  const best = data.results[0];
  const { lat, lng } = best.geometry.location;
  if (!insideUae(lat, lng)) {
    return { ok: false, reason: "outside-uae", detail: best.formatted_address };
  }

  return {
    ok: true,
    result: {
      latitude: lat,
      longitude: lng,
      precision: (best.geometry.location_type as Precision) ?? "APPROXIMATE",
      label: best.formatted_address,
      partialMatch: Boolean(best.partial_match),
    },
  };
}

/** The shop itself — every route starts here. */
export function shopLocation(): { latitude: number; longitude: number } | null {
  const lat = Number(process.env.SLIDER_PICKUP_LAT);
  const lng = Number(process.env.SLIDER_PICKUP_LNG);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { latitude: lat, longitude: lng };
}
