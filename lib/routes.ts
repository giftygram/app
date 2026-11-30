import { db } from "@/lib/db";
import { ACTIVE_STATUSES } from "@/lib/status";
import { DELIVERY_TIME_WINDOWS } from "@/lib/date";
import { DRIVER_RATES, priceRun } from "@/lib/driverPay";
import { optimiseRoute, distanceBetween } from "@/lib/routing";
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
 * How many different delivery windows may share one route.
 *
 * Two is the limit because a driver can plausibly serve 9-12 and then 12-3.
 * Three means something is going to be late: seven orders split 3/2/2 across
 * 9-12, 12-3 and 3-6 is a nine-hour shape squeezed into one run, and
 * whichever window is served last is the one that misses.
 */
export const MAX_SLOTS_PER_ROUTE = 2;

/** Sort key for a window label, so routes run earliest-first. */
export function slotRank(slot: string | null): number {
  if (!slot) return Number.MAX_SAFE_INTEGER; // no window chosen: serve last
  const i = DELIVERY_TIME_WINDOWS.findIndex((w) => w.label === slot);
  return i === -1 ? Number.MAX_SAFE_INTEGER - 1 : i;
}

export type Candidate = {
  id: string;
  orderNumber: string;
  recipientName: string;
  deliveryArea: string | null;
  deliveryAddress: string;
  deadlineAt: Date | null;
  deliveryTimeSlot: string | null;
  status: string;
  latitude: number;
  longitude: number;
  soloDistanceM: number | null;
};

/**
 * Orders that could go on a route for this day.
 *
 * Deliberately excludes anything already on a route, anything already with a
 * courier, and anything we can't place precisely enough to pay against —
 * putting an order whose pin is the middle of an emirate onto a route would
 * both misroute the driver and mispay them.
 */
export async function routeCandidates(dayStart: Date, dayEnd: Date): Promise<Candidate[]> {
  const orders = await db.order.findMany({
    where: {
      status: { in: ACTIVE_STATUSES },
      routeStop: null,
      driverId: null,
      externalDriverName: null,
      sliderOrderNumber: null,
      latitude: { not: null },
      longitude: { not: null },
      OR: [
        { deadlineAt: { gte: dayStart, lt: dayEnd } },
        { AND: [{ deadlineAt: null }, { createdAt: { gte: dayStart, lt: dayEnd } }] },
      ],
    },
    select: {
      id: true, orderNumber: true, recipientName: true, deliveryArea: true,
      deliveryAddress: true, deadlineAt: true, deliveryTimeSlot: true, status: true,
      latitude: true, longitude: true, soloDistanceM: true, locationPrecision: true,
    },
    orderBy: [{ deadlineAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
    take: 200,
  });

  return orders
    .filter((o) => isRoutablePrecision(o.locationPrecision))
    .map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      recipientName: o.recipientName,
      deliveryArea: o.deliveryArea,
      deliveryAddress: o.deliveryAddress,
      deadlineAt: o.deadlineAt,
      deliveryTimeSlot: o.deliveryTimeSlot,
      status: o.status,
      latitude: o.latitude!,
      longitude: o.longitude!,
      soloDistanceM: o.soloDistanceM,
    }));
}

export type Unrouted = {
  id: string;
  orderNumber: string;
  recipientName: string;
  deliveryArea: string | null;
  deliveryAddress: string;
  deadlineAt: Date | null;
  deliveryTimeSlot: string | null;
  status: string;
  /** Can't be routed: never placed on the map, or only to the nearest emirate. */
  needsPin: boolean;
  /** Already someone's job — a driver by name, an outside courier, or Slider. */
  handledBy: string | null;
};

/**
 * Everything else for the day: active orders that are not on a route and are
 * not in the candidate list either.
 *
 * Without this the Routes page only showed what it could already route, so an
 * order Google couldn't place simply wasn't on the screen — and the day
 * looked finished while it sat there. The common reason is a missing pin,
 * which is fixable from the order; the rest are already with someone.
 */
export async function unroutedForDay(dayStart: Date, dayEnd: Date): Promise<Unrouted[]> {
  const orders = await db.order.findMany({
    where: {
      status: { in: ACTIVE_STATUSES },
      routeStop: null,
      OR: [
        { deadlineAt: { gte: dayStart, lt: dayEnd } },
        { AND: [{ deadlineAt: null }, { createdAt: { gte: dayStart, lt: dayEnd } }] },
      ],
    },
    select: {
      id: true, orderNumber: true, recipientName: true, deliveryArea: true,
      deliveryAddress: true, deadlineAt: true, deliveryTimeSlot: true, status: true,
      latitude: true, longitude: true, locationPrecision: true,
      sliderOrderNumber: true, externalDriverName: true,
      driver: { select: { name: true } },
    },
    orderBy: [{ deadlineAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
    take: 200,
  });

  return orders
    .map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      recipientName: o.recipientName,
      deliveryArea: o.deliveryArea,
      deliveryAddress: o.deliveryAddress,
      deadlineAt: o.deadlineAt,
      deliveryTimeSlot: o.deliveryTimeSlot,
      status: o.status,
      needsPin:
        o.latitude === null ||
        o.longitude === null ||
        !isRoutablePrecision(o.locationPrecision),
      handledBy: o.driver?.name
        ? o.driver.name
        : o.externalDriverName?.trim()
          ? o.externalDriverName.trim()
          : o.sliderOrderNumber
            ? "Slider"
            : null,
    }))
    // Anything both placeable and unassigned is already in the builder above;
    // listing it twice would just invite someone to route it from the wrong
    // place.
    .filter((o) => o.needsPin || o.handledBy !== null);
}

export type BuildOutcome =
  | { ok: true; routeId: string }
  | { ok: false; error: string };

/**
 * Turns a set of orders into a priced, ordered route.
 *
 * Google decides the visiting order; we only decide what goes in. The rate
 * card is copied onto the route as it stands right now, so a later change to
 * the rates can't rewrite what this driver was promised.
 */
export async function buildRoute(
  orderIds: string[],
  date: Date,
  allowManySlots = false
): Promise<BuildOutcome> {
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

  // Group by delivery window and serve them in time order. Google optimises
  // for distance alone and will happily make a 9-12 delivery the last stop
  // of the day; chaining the windows is what stops that. Within a window it
  // still picks the best order.
  const slots = [...new Set(orders.map((o) => o.deliveryTimeSlot))].sort(
    (a, b) => slotRank(a) - slotRank(b)
  );
  if (!allowManySlots && slots.length > MAX_SLOTS_PER_ROUTE) {
    return {
      ok: false,
      error: `That mixes ${slots.length} delivery windows. A route can cover ${MAX_SLOTS_PER_ROUTE} at most, or the last window gets served late — split it, or tick "allow more than two windows" if you really mean it.`,
    };
  }

  const shop = shopLocation();
  if (!shop) return { ok: false, error: "The shop's pickup pin isn't configured." };

  const visitOrder: number[] = [];
  const legDistancesM: number[] = [];
  let durationS = 0;
  let cursor = shop;

  for (const slot of slots) {
    const idx = orders.map((o, i) => i).filter((i) => orders[i].deliveryTimeSlot === slot);
    const outcome = await optimiseRoute(
      idx.map((i) => ({ latitude: orders[i].latitude!, longitude: orders[i].longitude! })),
      cursor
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
    outcome.route.order.forEach((local, n) => {
      visitOrder.push(idx[local]);
      legDistancesM.push(outcome.route.legDistancesM[n]);
    });
    durationS += outcome.route.durationS;
    const last = orders[idx[outcome.route.order[outcome.route.order.length - 1]]];
    cursor = { latitude: last.latitude!, longitude: last.longitude! };
  }

  // The unpaid drive home, from wherever the run ends.
  const returnDistanceM = await distanceBetween(cursor, shop);

  // Each stop is paid for the leg that arrives at it — shop to the first,
  // then stop to stop. These are Google's own driving distances in visiting
  // order, so the parts add up to the chain the van drives.
  const pay = priceRun(legDistancesM, { returnDistanceM });

  const route = await db.route.create({
    data: {
      date,
      status: "DRAFT",
      totalDistanceM: pay.totalDistanceM,
      returnDistanceM,
      durationS,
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

  return { ok: true, routeId: route.id };
}
