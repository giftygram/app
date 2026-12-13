import { db } from "@/lib/db";
import { DELIVERY_TIME_WINDOWS } from "@/lib/date";
import { DRIVER_RATES, priceRun } from "@/lib/driverPay";
import { optimiseRoute, distanceBetween, crowDistanceM } from "@/lib/routing";
import { isRoutablePrecision, shopLocation } from "@/lib/geocode";

/**
 * Building and pricing a day's routes.
 *
 * The pricing itself lives in lib/driverPay; this is the part that decides
 * which orders can go on a route at all, asks Google for the best order to
 * visit them in, and writes the result down.
 */

/** Beyond this, a delivery isn't a stop on a Dubai route — it's its own trip. */
export const FAR_STOP_M = 60_000;

/**
 * How many different delivery windows may share one route: one.
 *
 * Two was allowed for a while, on the reasoning that a driver can plausibly
 * serve 9-12 and then 12-3. In practice it is what wrecked both the shape of
 * the runs and the pay. A route covering two windows is really two runs
 * stitched together, and the second one starts from wherever the first ended
 * rather than from the shop — so a 9-12 sweep that finished 23km out was
 * followed by a 12-3 window containing a JVC delivery 900 metres from the
 * shop, and the van drove 41km back for it. Every doubling-back in the
 * routes built so far came from this.
 *
 * One window per route means every run starts at the shop and goes outward,
 * which is the shape the pricing assumes and the shape a delivery day
 * actually has. A selection spanning several windows is not refused; it is
 * split into one route per window, which is what Operations meant anyway.
 */
export const MAX_SLOTS_PER_ROUTE = 1;

/** Sort key for a window label, so routes run earliest-first. */
export function slotRank(slot: string | null): number {
  if (!slot) return Number.MAX_SAFE_INTEGER; // no window chosen: serve last
  const i = DELIVERY_TIME_WINDOWS.findIndex((w) => w.label === slot);
  return i === -1 ? Number.MAX_SAFE_INTEGER - 1 : i;
}

/*
 * routeCandidates() and unroutedForDay() used to live here: one listed what
 * could be routed, the other what else was active. Both are gone, replaced
 * by lib/dispatch's dayDispatch(), which returns every order for the day in
 * exactly one bucket. Two overlapping queries with slightly different
 * filters are how a 32-order day came to show 9 orders and no hint that the
 * other 23 existed; one query that has to account for all of them can't do
 * that.
 */

export type BuildOutcome =
  | { ok: true; routeIds: string[] }
  | { ok: false; error: string };

/**
 * Turns a set of orders into priced, ordered routes — one per delivery
 * window.
 *
 * Google decides the visiting order within a window; we only decide what goes
 * in. Each route starts at the shop and runs outward, so the first stop is
 * the nearest one and every leg after it is a hop onward. The rate card is
 * copied onto each route as it stands right now, so a later change to the
 * rates can't rewrite what a driver was promised.
 */
export async function buildRoute(orderIds: string[], date: Date): Promise<BuildOutcome> {
  if (orderIds.length === 0) return { ok: false, error: "Pick at least one order." };

  const orders = await db.order.findMany({
    where: { id: { in: orderIds }, routeStop: null },
    select: {
      id: true, latitude: true, longitude: true, locationPrecision: true,
      deliveryTimeSlot: true, soloDistanceM: true,
    },
  });
  if (orders.length !== orderIds.length) {
    return { ok: false, error: "Some of those orders are already on a route — reload and try again." };
  }
  const unplaceable = orders.filter(
    (o) => o.latitude === null || o.longitude === null || !isRoutablePrecision(o.locationPrecision)
  );
  if (unplaceable.length > 0) {
    return { ok: false, error: `${unplaceable.length} of those orders still need a pin.` };
  }

  const shop = shopLocation();
  if (!shop) return { ok: false, error: "The shop's pickup pin isn't configured." };

  // What each stop would have cost on its own. This is the ceiling on what it
  // can be paid for on a route — see priceRun — so it has to be a real
  // number, not whatever happens to be stored: soloDistanceM is missing on
  // most orders, and a stored 0 means an old lookup failed rather than that
  // the delivery is at the shop. Anything doubtful is measured now and kept,
  // because getting this wrong costs the shop money in one direction and the
  // driver money in the other.
  const soloM = await Promise.all(
    orders.map(async (o) => {
      const at = { latitude: o.latitude!, longitude: o.longitude! };
      const crow = crowDistanceM(shop, at);
      if (o.soloDistanceM !== null && o.soloDistanceM > 0) return o.soloDistanceM;
      const measured = await distanceBetween(shop, at);
      // A zero is believable only on the shop's own doorstep; null means
      // Google never answered. Either way, don't peg this stop's ceiling at
      // nothing.
      if (measured !== null && (measured > 0 || crow < 200)) return measured;
      // No answer from Google: road distance is reliably longer than the
      // straight line, never shorter, so a generous factor keeps this a
      // ceiling rather than a pay cut.
      return Math.round(crow * 1.4);
    })
  );
  // Worth keeping: it is what the Routes page prices a lone delivery with,
  // and measuring it again on the next route build would be a wasted call.
  await Promise.all(
    orders.map((o, i) =>
      o.soloDistanceM === soloM[i]
        ? null
        : db.order.update({ where: { id: o.id }, data: { soloDistanceM: soloM[i] } })
    )
  );

  // One route per delivery window, earliest first. They are separate runs:
  // separate drivers can take them, and each one leaves the shop fresh.
  const slots = [...new Set(orders.map((o) => o.deliveryTimeSlot))].sort(
    (a, b) => slotRank(a) - slotRank(b)
  );

  const routeIds: string[] = [];
  for (const slot of slots) {
    const idx = orders.map((_, i) => i).filter((i) => orders[i].deliveryTimeSlot === slot);
    const outcome = await optimiseRoute(
      idx.map((i) => ({ latitude: orders[i].latitude!, longitude: orders[i].longitude! }))
    );
    if (!outcome.ok) {
      return {
        ok: false,
        error:
          outcome.reason === "no-key"
            ? "Google Maps isn't configured."
            : `Couldn't work out the route (${outcome.detail ?? outcome.reason}).`,
      };
    }

    const visitOrder = outcome.route.order.map((local) => idx[local]);
    const legDistancesM = outcome.route.legDistancesM;
    const last = orders[visitOrder[visitOrder.length - 1]];
    // The drive home, which the driver isn't paid for but does burn fuel on.
    // If Google won't say, estimate it rather than booking it as nought: the
    // fuel is spent either way, and a zero would flatter the route's cost.
    const lastAt = { latitude: last.latitude!, longitude: last.longitude! };
    const returnDistanceM =
      (await distanceBetween(lastAt, shop)) ?? Math.round(crowDistanceM(lastAt, shop) * 1.4);

    // Each stop is paid for the leg that arrives at it — shop to the first,
    // then stop to stop — but never for more than that delivery is worth on
    // its own. These are Google's own driving distances in visiting order.
    const pay = priceRun(legDistancesM, {
      returnDistanceM,
      soloDistancesM: visitOrder.map((orderIndex) => soloM[orderIndex]),
    });

    const route = await db.route.create({
      data: {
        date,
        status: "DRAFT",
        totalDistanceM: pay.totalDistanceM,
        returnDistanceM,
        durationS: outcome.route.durationS,
        payTotalAed: pay.totalAed,
        rateSnapshot: { ...DRIVER_RATES },
        stops: {
          create: visitOrder.map((orderIndex, position) => ({
            orderId: orders[orderIndex].id,
            position,
            legDistanceM: legDistancesM[position],
            payAed: pay.perStop[position].totalAed,
          })),
        },
      },
    });
    routeIds.push(route.id);
  }

  return { ok: true, routeIds };
}
