import { DRIVER_RATES, priceRun, priceSolo } from "@/lib/driverPay";
import { shopLocation } from "@/lib/geocode";
import { slotRank, FAR_STOP_M } from "@/lib/routes";

/**
 * Proposing sensible runs, rather than leaving someone to pick stops off a
 * list and hope.
 *
 * Grouping by delivery window alone produced suggestions like Abu Dhabi +
 * Ajman + Al Ain: all in the same window, and 150km apart in three
 * different directions. The window is a constraint, not a grouping — what
 * makes a route is stops near *each other*.
 *
 * Three rules, in order:
 *   1. Stops link into a run when they're close, so the emirates separate
 *      themselves. How close counts grows with how far out the van already
 *      is — 20km apart near the shop is two runs, 20km apart in Abu Dhabi
 *      is one trip, because the 130km drive there is the expensive part.
 *   2. A finished run has a ceiling on how wide it is, because linking
 *      chains: stops each 15km from the next would otherwise span the
 *      country as one group.
 *   3. Only then the window rule — a run may cross one window boundary, and
 *      only where the same place is being served either side of it.
 *
 * No Google calls: this runs on every page load and only has to be good
 * enough to propose. Real distances come from the Routes API when a
 * suggestion is actually built.
 */

/** Two stops near the shop belong to the same run if they're this close. */
const LINK_M = 12_000;

/** How much that stretches with how far out the stops are, and its ceiling. */
const FAR_LINK_FRACTION = 0.2;
const FAR_LINK_CAP_M = 40_000;

/** Above this a run stops being one job — too long a day, too much in a van. */
const MAX_STOPS = 10;

/** Far runs cover much more ground per stop, so they fill up sooner. */
const MAX_FAR_STOPS = 6;

/** How wide a finished run may be, end to end, and how that grows. */
const SPREAD_M = 25_000;
const SPREAD_FRACTION = 0.25;
const SPREAD_CAP_M = 60_000;

/** Roads are never straight; this is about right for the UAE. */
const ROAD_FACTOR = 1.3;

/** Straight-line metres between two points. */
export function crowM(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
) {
  const R = 6_371_000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const la1 = (a.latitude * Math.PI) / 180;
  const la2 = (b.latitude * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export type Stop = {
  id: string;
  orderNumber: string;
  deliveryArea: string | null;
  deliveryTimeSlot: string | null;
  latitude: number;
  longitude: number;
  soloDistanceM: number | null;
};

/**
 * A stop with its distance from the shop settled.
 *
 * Every decision below — what links, how wide a run may be, what counts as
 * far, what it pays — turns on how far out a stop is, and `soloDistanceM`
 * is null until something has measured it. Taking null as zero quietly put
 * unmeasured stops at the shop's door, so an unmeasured Abu Dhabi order
 * would refuse to join the Abu Dhabi run. Estimating once, here, keeps
 * every rule working off the same number.
 */
type Pin = Stop & { outM: number };

export type Suggestion = {
  key: string;
  stops: Stop[];
  areas: string[];
  slots: string[];
  /** Estimated road distance for the chain, in metres. */
  estDistanceM: number;
  estPayAed: number;
  /** What the same orders would cost sent one at a time. */
  soloPayAed: number;
  /** Every stop is a long way out — this is a trip of its own, not a round. */
  farRun: boolean;
};

function pin(stops: Stop[]): Pin[] {
  const shop = shopLocation();
  return stops.map((s) => ({
    ...s,
    outM:
      s.soloDistanceM ??
      (shop ? Math.round(crowM(shop, s) * ROAD_FACTOR) : 0),
  }));
}

/**
 * How far apart two stops may be and still count as one run.
 *
 * Measured from the nearer of the two to the shop: once a van is 130km out,
 * another 30km across Abu Dhabi is cheap, so the allowance grows. Direction
 * takes care of itself — Abu Dhabi and Al Ain are both far out, but 130km
 * from each other, well past even the stretched allowance.
 */
function linkFor(a: Pin, b: Pin, baseM: number) {
  const out = Math.min(a.outM, b.outM);
  return Math.min(baseM + out * FAR_LINK_FRACTION, Math.max(baseM, FAR_LINK_CAP_M));
}

/**
 * Single-link clustering: two stops join the same group when they are within
 * the linking distance of each other, and groups merge transitively.
 *
 * Chosen over fixed radii or k-means because delivery geography is chains,
 * not circles — JVC to Al Barsha to Business Bay is one sensible run even
 * though the ends are far apart, while Deira to Sharjah is a jump that
 * should break it. Emirates separate themselves: Abu Dhabi is 120km from
 * anything in Dubai, so it can never link in.
 */
function cluster(stops: Pin[], linkM: number = LINK_M): Pin[][] {
  const parent = stops.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < stops.length; i++) {
    for (let j = i + 1; j < stops.length; j++) {
      if (crowM(stops[i], stops[j]) <= linkFor(stops[i], stops[j], linkM)) union(i, j);
    }
  }

  const groups = new Map<number, Pin[]>();
  stops.forEach((s, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), s]);
  });
  return [...groups.values()];
}

/** A run entirely out past FAR_STOP_M is a trip of its own. */
const isFar = (stops: Pin[]) => stops.every((s) => s.outM > FAR_STOP_M);
const capFor = (stops: Pin[]) => (isFar(stops) ? MAX_FAR_STOPS : MAX_STOPS);

/** Widest gap between any two stops — how much ground the run covers. */
function spreadOf(stops: Pin[]) {
  let worst = 0;
  for (let i = 0; i < stops.length; i++) {
    for (let j = i + 1; j < stops.length; j++) {
      worst = Math.max(worst, crowM(stops[i], stops[j]));
    }
  }
  return worst;
}

function spreadBudget(stops: Pin[]) {
  const out = Math.min(...stops.map((s) => s.outM));
  return Math.min(SPREAD_M + out * SPREAD_FRACTION, SPREAD_CAP_M);
}

/**
 * Cuts a group down to a run: at most the stop cap, no wider than the
 * budget.
 *
 * Tightens the link distance and re-clusters rather than slicing the list,
 * so the halves are each still a place — "Marina and JVC" and "Deira and
 * Bur Dubai", not "the nearest ten" and "the rest", which would hand two
 * drivers the same ground. Only when tightening refuses to divide them does
 * it fall back to cutting by distance from the shop.
 */
function splitRun(stops: Pin[], linkM: number = LINK_M): Pin[][] {
  if (stops.length <= capFor(stops) && spreadOf(stops) <= spreadBudget(stops)) {
    return [stops];
  }

  const tighter = linkM / 2;
  if (tighter >= 500) {
    const parts = cluster(stops, tighter);
    if (parts.length > 1) return parts.flatMap((p) => splitRun(p, tighter));
  }

  // Tightening can't divide them and they're within the stop cap — stops
  // strung along one road with no gap to cut at. Leave it as a single run
  // rather than halving a corridor into two that overlap each other.
  if (stops.length <= capFor(stops)) return [stops];

  const cap = capFor(stops);
  const byDistance = [...stops].sort((a, b) => a.outM - b.outM);
  const out: Pin[][] = [];
  for (let i = 0; i < byDistance.length; i += cap) {
    out.push(byDistance.slice(i, i + cap));
  }
  return out;
}

/**
 * Rough chain: shop to the nearest stop, then always on to the nearest one
 * left. Returns a leg per stop in visiting order, which is the shape the
 * pay is worked out from — each stop paid for the drive that reaches it.
 *
 * Nearest-first because that is how the real route runs: Google is given
 * the shop as origin and the furthest stop as destination, so the van heads
 * outward rather than looping home.
 */
function estimateLegsM(stops: Pin[]): number[] {
  const shop = shopLocation();
  if (!shop || stops.length === 0) return [];
  const left = [...stops];
  let at: { latitude: number; longitude: number } = shop;
  const legs: number[] = [];
  while (left.length) {
    let best = 0;
    let bestD = Infinity;
    left.forEach((s, i) => {
      const d = crowM(at, s);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    legs.push(Math.round(bestD * ROAD_FACTOR));
    at = left[best];
    left.splice(best, 1);
  }
  return legs;
}

function price(stops: Pin[]): Pick<Suggestion, "estDistanceM" | "estPayAed" | "soloPayAed"> {
  const legs = estimateLegsM(stops);
  const estDistanceM = legs.reduce((a, b) => a + b, 0);
  // Straight-line legs scaled for roads, so this is an estimate. The built
  // route is priced the same way on Google's real distances.
  const pay = stops.length === 1 ? priceSolo(stops[0].outM) : priceRun(legs);
  return {
    estDistanceM,
    estPayAed: Math.round(pay.totalAed),
    soloPayAed: Math.round(stops.reduce((sum, s) => sum + priceSolo(s.outM).totalAed, 0)),
  };
}

const areasOf = (stops: Pin[]) =>
  [...new Set(stops.map((s) => s.deliveryArea?.trim()).filter(Boolean))] as string[];

const unpin = (p: Pin): Stop => ({
  id: p.id,
  orderNumber: p.orderNumber,
  deliveryArea: p.deliveryArea,
  deliveryTimeSlot: p.deliveryTimeSlot,
  latitude: p.latitude,
  longitude: p.longitude,
  soloDistanceM: p.soloDistanceM,
});

/**
 * Builds the suggested runs for a day's candidates.
 *
 * Clusters by geography first, then merges a run with the next window's only
 * where the two actually overlap on the map — the case the two-window rule
 * exists for: the same corner of town, served either side of a boundary.
 * Runs in different places never merge just because their windows are
 * adjacent, which is what produced the Abu Dhabi + Ajman + Al Ain
 * suggestion.
 */
export function suggestRoutes(all: Stop[]): Suggestion[] {
  const byWindow = new Map<string, Pin[]>();
  for (const s of pin(all)) {
    const k = s.deliveryTimeSlot ?? "none";
    byWindow.set(k, [...(byWindow.get(k) ?? []), s]);
  }
  const windows = [...byWindow.keys()].sort((a, b) => slotRank(nullish(a)) - slotRank(nullish(b)));

  const perWindow = windows.map((w) => ({
    window: w,
    runs: cluster(byWindow.get(w)!).flatMap((c) => splitRun(c)),
  }));

  const used = new Set<Pin>();
  const suggestions: Suggestion[] = [];

  for (let wi = 0; wi < perWindow.length; wi++) {
    for (const group of perWindow[wi].runs) {
      let merged = group.filter((s) => !used.has(s));
      if (merged.length === 0) continue;

      // Only the next window, and only a run in the same place. Windows must
      // be next to each other in the day, or the run spans nine hours and
      // something gets served late.
      const next = perWindow[wi + 1];
      const adjacent =
        next &&
        Math.abs(slotRank(nullish(perWindow[wi].window)) - slotRank(nullish(next.window))) === 1;
      if (adjacent) {
        for (const other of next.runs) {
          const free = other.filter((s) => !used.has(s));
          if (free.length === 0) continue;
          const candidate = [...merged, ...free];
          const overlaps = free.some((f) =>
            merged.some((m) => crowM(f, m) <= linkFor(f, m, LINK_M))
          );
          if (
            overlaps &&
            candidate.length <= capFor(candidate) &&
            spreadOf(candidate) <= spreadBudget(candidate)
          ) {
            merged = candidate;
          }
        }
      }

      merged.forEach((s) => used.add(s));
      suggestions.push({
        key: merged.map((s) => s.id).join("_"),
        stops: merged.map(unpin),
        areas: areasOf(merged),
        slots: [...new Set(merged.map((s) => s.deliveryTimeSlot ?? "No window"))].sort(
          (a, b) => slotRank(a === "No window" ? null : a) - slotRank(b === "No window" ? null : b)
        ),
        farRun: isFar(merged),
        ...price(merged),
      });
    }
  }

  // Biggest saving first — the order they're worth acting on. Lone stops
  // save nothing by definition, so they fall to the bottom.
  return suggestions.sort((a, b) => {
    const savedA = a.soloPayAed - a.estPayAed;
    const savedB = b.soloPayAed - b.estPayAed;
    return savedB - savedA || b.stops.length - a.stops.length;
  });
}

function nullish(w: string) {
  return w === "none" ? null : w;
}

export const SUGGEST_LIMITS = {
  linkM: LINK_M,
  maxStops: MAX_STOPS,
  maxFarStops: MAX_FAR_STOPS,
  rates: DRIVER_RATES,
};
