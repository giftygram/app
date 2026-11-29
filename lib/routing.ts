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
 * The round trip back to the shop is requested deliberately. The return isn't
 * paid for, but it is driven, and the pay engine needs it to show the driver
 * what they actually keep after fuel.
 *
 * Google omits distanceMeters on a zero-length leg — two orders in the same
 * building — so a missing value means nought metres, not an error.
 */
export async function optimiseRoute(stops: Point[], from?: Point): Promise<RouteOutcome> {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return { ok: false, reason: "no-key" };
  const shop = from ?? shopLocation();
  if (!shop) return { ok: false, reason: "no-shop" };
  if (stops.length === 0) {
    return { ok: true, route: { order: [], legDistancesM: [], returnDistanceM: 0, durationS: 0 } };
  }

  const body = {
    origin: latLng(shop),
    destination: latLng(shop),
    intermediates: stops.map(latLng),
    travelMode: "DRIVE",
    // Only worth asking Google to reorder when there is something to reorder.
    ...(stops.length > 1 ? { optimizeWaypointOrder: true } : {}),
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

  // legs are shop -> stop -> stop -> ... -> shop, so there is always one more
  // leg than there are stops; the last one is the drive home.
  const legs = route.legs.map((l) => l.distanceMeters ?? 0);
  const legDistancesM = legs.slice(0, stops.length);
  const returnDistanceM = legs[legs.length - 1] ?? 0;
  const order = route.optimizedIntermediateWaypointIndex ?? stops.map((_, i) => i);

  return {
    ok: true,
    route: {
      order,
      legDistancesM,
      returnDistanceM,
      durationS: Math.round(parseFloat(route.duration ?? "0")),
    },
  };
}

/** Driving distance from the shop to one place, for a lone delivery. */
export async function distanceFromShop(to: Point): Promise<number | null> {
  const outcome = await optimiseRoute([to]);
  if (!outcome.ok) return null;
  return outcome.route.legDistancesM[0] ?? null;
}
