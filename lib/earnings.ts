import { db } from "@/lib/db";
import { DRIVER_RATES, priceSolo, paidDistanceM } from "@/lib/driverPay";

/**
 * Recording and reporting what drivers earn.
 *
 * The ledger is written once, at delivery. Everything the wallet shows is a
 * sum over those rows — never a recalculation — so a change to the rate card
 * can't move last month's total.
 */

/**
 * Did this delivery make its window?
 *
 * Only answerable when the customer actually chose one. Orders with no
 * chosen window get a default deadline of noon, and scoring against that
 * would mark a perfectly good 3pm delivery late: measured over 30 days it
 * dragged the fleet's score from 59% down to 53%, and one driver's from 38%
 * to 31%, for something no driver did. Those return null and sit out of the
 * score entirely.
 */
export function judgeOnTime(
  deliveredAt: Date,
  deadlineAt: Date | null,
  deliveryTimeSlot: string | null
): boolean | null {
  if (!deadlineAt || !deliveryTimeSlot) return null;
  return deliveredAt <= deadlineAt;
}

/**
 * Writes the ledger row for a delivery that has just landed.
 *
 * Never throws: a failure to record pay must not undo a delivery that
 * physically happened. Silently does nothing when there's no driver (an
 * outside courier on their own link, or a Slider rider — both are paid by
 * someone else).
 */
export async function recordDeliveryEarning(orderId: string): Promise<void> {
  try {
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, driverId: true, deadlineAt: true, deliveryTimeSlot: true,
        soloDistanceM: true,
        routeStop: { select: { payAed: true, legDistanceM: true, route: { select: { rateSnapshot: true } } } },
        earning: { select: { id: true } },
      },
    });
    if (!order?.driverId || order.earning) return;

    const deliveredAt = new Date();
    const onTime = judgeOnTime(deliveredAt, order.deadlineAt, order.deliveryTimeSlot);

    // On a route, the stop's own share is already snapshotted — use it rather
    // than pricing the delivery again, so the wallet and the route agree.
    const fromRoute = order.routeStop;
    const amountAed = fromRoute
      ? fromRoute.payAed
      : priceSolo(order.soloDistanceM ?? 0).totalAed;
    // The km recorded beside the money is the km the money was paid for —
    // which on a route is not always the leg that arrives at the stop. A stop
    // is never charged more than the delivery is worth on its own, so where
    // the route doubled back the pay was worked out from less than was
    // driven. Writing the leg here would put a distance in the ledger that
    // the amount beside it can't be reconciled to.
    const distanceM = fromRoute
      ? paidDistanceM(
          fromRoute.payAed,
          { ...DRIVER_RATES, ...(fromRoute.route.rateSnapshot as Partial<typeof DRIVER_RATES>) }
        )
      : (order.soloDistanceM ?? 0);

    await db.deliveryEarning.create({
      data: {
        orderId: order.id,
        driverId: order.driverId,
        source: fromRoute ? "ROUTE" : "SOLO",
        amountAed,
        distanceM,
        rates: (fromRoute?.route.rateSnapshot as object) ?? { ...DRIVER_RATES },
        deliveredAt,
        onTime,
      },
    });
  } catch {
    // The delivery stands regardless.
  }
}

export type Totals = {
  deliveries: number;
  earningsAed: number;
  distanceM: number;
  /** Deliveries that had a real window, and how many made it. */
  judged: number;
  onTime: number;
  /** First pickup to last drop, summed per day — a span, not clocked hours. */
  onRoadMs: number;
};

const empty = (): Totals => ({
  deliveries: 0, earningsAed: 0, distanceM: 0, judged: 0, onTime: 0, onRoadMs: 0,
});

/**
 * Sums the ledger for one driver over a period, bucketed by day.
 *
 * "On the road" is the span from their first pickup to their last drop on
 * each day, added up. It is deliberately not called hours worked: nobody
 * clocks in, and a long gap between two runs sits inside the span.
 */
export async function driverTotals(driverId: string, from: Date, to: Date) {
  const [rows, moves] = await Promise.all([
    db.deliveryEarning.findMany({
      where: { driverId, deliveredAt: { gte: from, lt: to } },
      select: { amountAed: true, distanceM: true, onTime: true, deliveredAt: true },
      orderBy: { deliveredAt: "asc" },
    }),
    // Pickups and drops, for the time on the road.
    db.statusEvent.findMany({
      where: {
        employeeId: driverId,
        toStatus: { in: ["OUT_FOR_DELIVERY", "DELIVERED"] },
        createdAt: { gte: from, lt: to },
      },
      select: { createdAt: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  return { rows, moves };
}

/** Folds ledger rows and movement timestamps into one set of totals. */
export function summarise(
  rows: { amountAed: number; distanceM: number; onTime: boolean | null; deliveredAt: Date }[],
  moves: { createdAt: Date }[],
  dayKey: (d: Date) => string
): Totals {
  const t = empty();
  for (const r of rows) {
    t.deliveries++;
    t.earningsAed += r.amountAed;
    t.distanceM += r.distanceM;
    if (r.onTime !== null) {
      t.judged++;
      if (r.onTime) t.onTime++;
    }
  }

  const byDay = new Map<string, { first: number; last: number }>();
  for (const m of moves) {
    const k = dayKey(m.createdAt);
    const at = m.createdAt.getTime();
    const b = byDay.get(k);
    if (!b) byDay.set(k, { first: at, last: at });
    else { b.first = Math.min(b.first, at); b.last = Math.max(b.last, at); }
  }
  for (const b of byDay.values()) t.onRoadMs += b.last - b.first;

  t.earningsAed = Math.round(t.earningsAed * 100) / 100;
  return t;
}

export function formatHours(ms: number) {
  const mins = Math.round(ms / 60000);
  const h = Math.floor(mins / 60);
  return h > 0 ? `${h}h ${mins % 60}m` : `${mins}m`;
}
