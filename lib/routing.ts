/**
 * Real driving distances, from Google's Routes API.
 *
 * Straight-line distance is not an option here: it is what turns a 32km drive
 * to Mirdif into "21km" and underpays the driver by a third. Everything that
 * touches money uses road distance.
 */
import { shopLocation } from "@/lib/geocode";

const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const TIMEOUT_MS = 15_000;

export type Point = { latitude: number; longitude: number };

export type RouteLegs = {
  /** Visiting order, as indexes into the stops passed in. */
  order: number[];
  /** Driving distance arriving at each stop, in visiting order. */
  legDistancesM: number[];
  /** The unpaid drive back to the shop from the last stop. */
  returnDistanceM: number;
  /** Driving time for the whole run, including the return, in seconds. */
  durationS: number;
};

export type RouteOutcome =
  | { ok: true; route: RouteLegs }
  | { ok: false; reason: "no-key" | "no-shop" | "no-route" | "error"; detail?: string };

function latLng(p: Point) {
  return { location: { latLng: { latitude: p.latitude, longitude: p.longitude } } };
}

/**
 * Works out the best order to visit `stops` in, and how far each leg is.
 *
 * Ends at the stop furthest from the shop rather than looping back to it.
 * Asking Google for a round trip gets a shorter *total* — it finishes by
 * sweeping home through whatever is nearest — but that puts the closest
 * deliveries last, which is wrong twice over: a drop 300m from the shop ends
 * up driven to at the end of the day, and the earliest time windows get
 * served last. Going outward costs a little more distance and is the right
 * shape for a delivery run.
 *
 * `from` moves the *start* when a run is built one time window at a time:
 * the next window carries on from wherever the last one ended. It does not
 * move the far end. Measuring "furthest out" from the cursor instead of from
 * the shop is what produced a real route that ran 23km out, 38km further out
 * to Al Qusais, and then 41km back to a JVC delivery 900 metres from the
 * shop: from a cursor sitting out at Al Qusais, the JVC drop genuinely *is*
 * the furthest thing away, so it was chosen as the point to finish at. The
 * far end is a fact about the day, not about where the van happens to be
 * standing, so it is always measured from the shop.
 *
 * The drive home is still measured, because the driver burns fuel on it even
 * though it isn't paid for.
 *
 * Google omits distanceMeters on a zero-length leg — two orders in the same
 * building — so a missing value means nought metres, not an error.
 */
export async function optimiseRoute(stops: Point[], from?: Point): Promise<RouteOutcome> {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return { ok: false, reason: "no-key" };
  const shop = shopLocation() ?? from;
  const origin = from ?? shop;
  if (!shop || !origin) return { ok: false, reason: "no-shop" };
  if (stops.length === 0) {
    return { ok: true, route: { order: [], legDistancesM: [], returnDistanceM: 0, durationS: 0 } };
  }
  if (stops.length === 1) {
    return single(stops[0], origin, key);
  }

  // End at whatever is furthest from the shop as the crow flies — close
  // enough to pick the right end point, and it costs no API call. Google then
  // orders everything in between.
  const farthest = stops.reduce(
    (best, p, i) => (crowDistanceM(shop, p) > best.d ? { i, d: crowDistanceM(shop, p) } : best),
    { i: 0, d: -1 }
  ).i;
  const middleIdx = stops.map((_, i) => i).filter((i) => i !== farthest);

  const body = {
    origin: latLng(origin),
    destination: latLng(stops[farthest]),
    intermediates: middleIdx.map((i) => latLng(stops[i])),
    travelMode: "DRIVE",
    // Only worth asking Google to reorder when there is something to reorder.
    ...(middleIdx.length > 1 ? { optimizeWaypointOrder: true } : {}),
  };

  let data: {
    routes?: {
      duration?: string;
      optimizedIntermediateWaypointIndex?: number[];
      legs?: { distanceMeters?: number }[];
    }[];
    error?: { message?: string };
  };
  try {
    const res = await fetch(ROUTES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask":
          "routes.duration,routes.optimizedIntermediateWaypointIndex,routes.legs.distanceMeters",
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = await res.json();
    if (!res.ok) return { ok: false, reason: "error", detail: data.error?.message ?? `HTTP ${res.status}` };
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    return { ok: false, reason: "error", detail: timedOut ? "Google timed out" : String(error) };
  }

  const route = data.routes?.[0];
  if (!route?.legs?.length) return { ok: false, reason: "no-route" };

  // legs run start -> intermediate -> ... -> destination, so there is exactly
  // one leg per stop once the destination is counted as the last stop.
  const legDistancesM = route.legs.map((l) => l.distanceMeters ?? 0);
  // Google reorders only the intermediates, so map its answer back to the
  // caller's indexes and put the destination on the end.
  const optimised = route.optimizedIntermediateWaypointIndex ?? middleIdx.map((_, i) => i);
  const order = [...optimised.map((i) => middleIdx[i]), farthest];

  // Unpaid, but real fuel: estimate it rather than record nought when Google
  // won't say.
  const homeM =
    (await legHomeM(stops[farthest], shop, key)) ??
    Math.round(crowDistanceM(stops[farthest], shop) * 1.4);

  return {
    ok: true,
    route: {
      order,
      legDistancesM,
      returnDistanceM: homeM,
      durationS: Math.round(parseFloat(route.duration ?? "0")),
    },
  };
}

/**
 * Straight-line metres. Used to pick which stop is furthest out, and as a
 * floor under a distance Google wouldn't give us — never as a price on its
 * own, because it is what turns a 32km drive to Mirdif into "21km".
 */
export function crowDistanceM(a: Point, b: Point) {
  const R = 6_371_000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * One point to another, for the unpaid drive home.
 *
 * Returns null when Google didn't answer, and that distinction is the whole
 * point of this function. It used to answer 0 for a timeout, a rate-limit, an
 * error payload and a genuinely zero-length leg alike, and callers could not
 * tell the difference — so a transient failure anywhere out in Abu Dhabi was
 * written down as "this delivery is zero kilometres from the shop" and paid
 * the 10 AED base and nothing for the drive. Fifty orders carried a stored 0,
 * among them a 128 km run.
 *
 * The two cases are distinguishable in the response, so distinguish them: a
 * route object that came back without distanceMeters really is nought metres
 * (proto3 omits zero, which is how two orders in the same building look), but
 * no route object at all means we don't know.
 */
async function legHomeM(from: Point, to: Point, key: string): Promise<number | null> {
  try {
    const res = await fetch(ROUTES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "routes.distanceMeters",
      },
      body: JSON.stringify({ origin: latLng(from), destination: latLng(to), travelMode: "DRIVE" }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const route = data.routes?.[0];
    return route ? (route.distanceMeters ?? 0) : null;
  } catch {
    return null;
  }
}

/** A lone stop: out and back, no ordering to do. */
async function single(stop: Point, shop: Point, key: string): Promise<RouteOutcome> {
  const out = await legHomeM(shop, stop, key);
  // Unknown is not zero. Saying so lets distanceFromShop answer null, which
  // leaves the order unmeasured instead of priced at nothing.
  if (out === null) return { ok: false, reason: "no-route" };
  return {
    ok: true,
    route: { order: [0], legDistancesM: [out], returnDistanceM: out, durationS: 0 },
  };
}

/** Road distance between any two points, or null if Google didn't answer. */
export async function distanceBetween(from: Point, to: Point): Promise<number | null> {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return null;
  return legHomeM(from, to, key);
}

/** Driving distance from the shop to one place, for a lone delivery. */
export async function distanceFromShop(to: Point): Promise<number | null> {
  const outcome = await optimiseRoute([to]);
  if (!outcome.ok) return null;
  return outcome.route.legDistancesM[0] ?? null;
}
