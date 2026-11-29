import { db } from "@/lib/db";
import { ACTIVE_STATUSES } from "@/lib/status";
import { DRIVER_RATES, priceRun } from "@/lib/driverPay";
import { optimiseRoute } from "@/lib/routing";
import { isRoutablePrecision } from "@/lib/geocode";

/**
 * Building and pricing a day's routes.
 *
 * The pricing itself lives in lib/driverPay; this is the part that decides
 * which orders can go on a route at all, asks Google for the best order to
 * visit them in, and writes the result down.
 */

/** Beyond this, a delivery isn't a stop on a Dubai route — it's its own trip. */
export const FAR_STOP_M = 60_000;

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
export async function buildRoute(orderIds: string[], date: Date): Promise<BuildOutcome> {
  if (orderIds.length === 0) return { ok: false, error: "Pick at least one order." };

  const orders = await db.order.findMany({
    where: { id: { in: orderIds }, routeStop: null },
    select: { id: true, latitude: true, longitude: true, locationPrecision: true },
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

  const outcome = await optimiseRoute(
    orders.map((o) => ({ latitude: o.latitude!, longitude: o.longitude! }))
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

  const { order: visitOrder, legDistancesM, returnDistanceM, durationS } = outcome.route;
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
