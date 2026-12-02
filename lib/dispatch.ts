import { db } from "@/lib/db";
import { ACTIVE_STATUSES } from "@/lib/status";
import { isRoutablePrecision } from "@/lib/geocode";
import { netAmountAed } from "@/lib/earnings";

/**
 * One day's deliveries, all of them, bucketed by what Operations has to do.
 *
 * The Routes page used to ask two narrow questions — "what can I route?" and
 * "what else is active?" — and showed only the answers. On a 32-order day
 * that meant 9 orders on screen: delivered ones were filtered out for not
 * being active, and routed ones disappeared into a route card. Operations
 * had no way to tell, from the page whose job is dispatch, whether the day
 * was covered.
 *
 * So this returns every order for the day and sorts it into exactly one
 * bucket each. The buckets add up to the total by construction, which is the
 * point: a number that always reconciles is what makes "where are the other
 * thirteen?" an answerable question instead of a guess.
 *
 * A day is an order's delivery day — its deadline — falling back to when it
 * was created for orders nobody has given a date yet, which is the same rule
 * the rest of the app uses so an order can't be on the board twice.
 */

export type Carrier =
  | { kind: "DRIVER"; name: string }
  | { kind: "EXTERNAL"; name: string }
  | { kind: "SLIDER"; name: string }
  | { kind: "NONE"; name: null };

export type DispatchOrder = {
  id: string;
  orderNumber: string;
  recipientName: string;
  deliveryArea: string | null;
  deliveryAddress: string;
  deadlineAt: Date | null;
  deliveryTimeSlot: string | null;
  status: string;
  latitude: number | null;
  longitude: number | null;
  soloDistanceM: number | null;
  /** Placed too vaguely to drive or price against — or not placed at all. */
  needsPin: boolean;
  carrier: Carrier;
  routeId: string | null;
  /** What it cost, with corrections folded in. Null when nobody has said. */
  costAed: number | null;
  /** A cost row exists at all. False on deliveries that predate the ledger. */
  costRecorded: boolean;
};

export type DayDispatch = {
  total: number;
  /** Blocked: can't be routed until someone finds out where it goes. */
  needsPin: DispatchOrder[];
  /** Nobody is carrying it and it could go on a route. */
  unassigned: DispatchOrder[];
  /** On one of the day's routes, still to be delivered. */
  onRoute: DispatchOrder[];
  /** With a courier directly, no route. */
  withCourier: DispatchOrder[];
  /** Delivered, failed or cancelled. */
  done: DispatchOrder[];
  /** Finished deliveries with no amount against them, whichever bucket. */
  unpriced: DispatchOrder[];
  /** Everything recorded for the day so far. */
  costAed: number;
};

const FINISHED = ["DELIVERED", "FAILED_DELIVERY", "CANCELLED"];

export async function dayDispatch(dayStart: Date, dayEnd: Date): Promise<DayDispatch> {
  const rows = await db.order.findMany({
    where: {
      OR: [
        { deadlineAt: { gte: dayStart, lt: dayEnd } },
        { AND: [{ deadlineAt: null }, { createdAt: { gte: dayStart, lt: dayEnd } }] },
      ],
    },
    select: {
      id: true, orderNumber: true, recipientName: true, deliveryArea: true,
      deliveryAddress: true, deadlineAt: true, deliveryTimeSlot: true, status: true,
      latitude: true, longitude: true, soloDistanceM: true, locationPrecision: true,
      externalDriverName: true, sliderOrderNumber: true,
      driver: { select: { name: true } },
      routeStop: { select: { routeId: true } },
      earning: { select: { amountAed: true, adjustments: { select: { amountAed: true } } } },
    },
    orderBy: [{ deadlineAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
  });

  const out: DayDispatch = {
    total: rows.length,
    needsPin: [], unassigned: [], onRoute: [], withCourier: [], done: [], unpriced: [],
    costAed: 0,
  };

  for (const r of rows) {
    const carrier: Carrier = r.driver?.name
      ? { kind: "DRIVER", name: r.driver.name }
      : r.externalDriverName?.trim()
        ? { kind: "EXTERNAL", name: r.externalDriverName.trim() }
        : r.sliderOrderNumber
          ? { kind: "SLIDER", name: "Slider" }
          : { kind: "NONE", name: null };

    const order: DispatchOrder = {
      id: r.id,
      orderNumber: r.orderNumber,
      recipientName: r.recipientName,
      deliveryArea: r.deliveryArea,
      deliveryAddress: r.deliveryAddress,
      deadlineAt: r.deadlineAt,
      deliveryTimeSlot: r.deliveryTimeSlot,
      status: r.status,
      latitude: r.latitude,
      longitude: r.longitude,
      soloDistanceM: r.soloDistanceM,
      needsPin:
        r.latitude === null || r.longitude === null || !isRoutablePrecision(r.locationPrecision),
      carrier,
      routeId: r.routeStop?.routeId ?? null,
      costAed: r.earning ? netAmountAed(r.earning) : null,
      costRecorded: r.earning !== null,
    };

    if (order.costAed !== null) out.costAed += order.costAed;

    // Exactly one bucket each, checked in the order Operations would ask:
    // is it finished, is it moving, is it blocked, is it waiting.
    if (FINISHED.includes(r.status)) out.done.push(order);
    else if (order.routeId) out.onRoute.push(order);
    else if (carrier.kind !== "NONE") out.withCourier.push(order);
    else if (order.needsPin) out.needsPin.push(order);
    else out.unassigned.push(order);

    // A delivery that landed and has no amount against it is a cost the shop
    // has incurred and can't see. Cross-cuts the buckets on purpose: it's a
    // list to work through, not a stage of the day.
    if (r.status === "DELIVERED" && order.costAed === null) out.unpriced.push(order);
  }

  out.costAed = Math.round(out.costAed * 100) / 100;
  return out;
}

/** The ones the route builder can actually work with. */
export const buildable = (d: DayDispatch) =>
  d.unassigned.filter(
    (o): o is DispatchOrder & { latitude: number; longitude: number } =>
      !o.needsPin &&
      o.latitude !== null &&
      o.longitude !== null &&
      (ACTIVE_STATUSES as readonly string[]).includes(o.status)
  );
