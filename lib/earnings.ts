import { db } from "@/lib/db";
import { DRIVER_RATES, priceSolo, paidDistanceM } from "@/lib/driverPay";
import { distanceFromShop, crowDistanceM } from "@/lib/routing";
import { shopLocation } from "@/lib/geocode";
import { DELIVERY_TIME_WINDOWS } from "@/lib/date";

/**
 * Recording and reporting what deliveries cost.
 *
 * The ledger is written once, at delivery — one row per delivered order,
 * whoever carried it. Everything the wallet and the reports show is a sum
 * over those rows, never a recalculation, so a change to the rate card can't
 * move last month's total. Corrections are appended as adjustments for the
 * same reason; nothing already written is edited.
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
 *
 * A slot that isn't one of the five real windows is no window either: a
 * handful of checkouts come through carrying the dropdown's own placeholder
 * ("Please Select Time...") as the chosen value. Treating that as a promise
 * scored those orders against the same noon default, which is the very thing
 * the null case above exists to avoid.
 */
export function judgeOnTime(
  deliveredAt: Date,
  deadlineAt: Date | null,
  deliveryTimeSlot: string | null
): boolean | null {
  if (!deadlineAt || !deliveryTimeSlot) return null;
  if (!DELIVERY_TIME_WINDOWS.some((w) => w.label === deliveryTimeSlot)) return null;
  return deliveredAt <= deadlineAt;
}

/**
 * What a delivery cost, all in: the recorded amount plus every correction
 * appended to it.
 *
 * Null means nobody has recorded an amount yet, which is a different fact
 * from zero and the only one worth chasing. An adjustment on an unpriced
 * delivery still leaves it unpriced — correcting a number that doesn't
 * exist isn't meaningful, and quietly treating the correction as the whole
 * amount would hide the thing we're trying to surface.
 */
export function netAmountAed(row: {
  amountAed: number | null;
  adjustments?: { amountAed: number }[];
}): number | null {
  if (row.amountAed === null) return null;
  const adjusted =
    row.amountAed + (row.adjustments ?? []).reduce((sum, a) => sum + a.amountAed, 0);
  return Math.round(adjusted * 100) / 100;
}

/**
 * How far a lone delivery was from the shop, settled once, for pricing it.
 *
 * Prefers what is already stored, measures when it isn't, and returns null
 * rather than a guess when neither works — because the caller pays money
 * against this number, and a wrong one is worse than a missing one.
 *
 * A stored 0 is treated as unknown: it is what an old failed lookup left
 * behind, and nothing is really at the shop's own door.
 */
async function soloDistance(order: {
  id: string;
  soloDistanceM: number | null;
  latitude: number | null;
  longitude: number | null;
}): Promise<number | null> {
  if (order.soloDistanceM !== null && order.soloDistanceM > 0) return order.soloDistanceM;
  if (order.latitude === null || order.longitude === null) return null;

  const at = { latitude: order.latitude, longitude: order.longitude };
  const measured = await distanceFromShop(at).catch(() => null);
  if (measured !== null && measured > 0) {
    // Worth keeping: every later screen prices this order from it.
    await db.order.update({ where: { id: order.id }, data: { soloDistanceM: measured } })
      .catch(() => undefined);
    return measured;
  }

  // Google didn't answer. Road distance is reliably longer than the straight
  // line, never shorter, so this under-reads rather than over-pays — and it
  // is the difference between an Abu Dhabi drop paying about 110 AED and
  // paying 10.
  const shop = shopLocation();
  if (!shop) return null;
  const crow = crowDistanceM(shop, at);
  return crow < 200 ? null : Math.round(crow * 1.4);
}

/**
 * Writes the ledger row for a delivery that has just landed.
 *
 * One row per delivered order, whoever carried it. This used to return
 * early when there was no team driver, on the reasoning that an outside
 * courier and a Slider rider are "paid by someone else" — which is true of
 * the driver and false of the shop. The shop pays for every one of those
 * deliveries, and the great majority of deliveries are those, so the effect
 * was that the cost of delivering was mostly missing from a system whose
 * job is to know it.
 *
 * A team driver's amount comes from the rate card and is known now. An
 * outside courier's is negotiated per delivery, so the row is written with
 * no amount and shows up as something for Operations to record. Writing it
 * unpriced is the point: a delivery nobody has costed is then impossible to
 * lose, which is what happens when the row simply isn't created.
 *
 * Never throws: a failure to record cost must not undo a delivery that
 * physically happened.
 */
export async function recordDeliveryEarning(orderId: string): Promise<void> {
  try {
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, driverId: true, deadlineAt: true, deliveryTimeSlot: true,
        soloDistanceM: true, externalDriverName: true, sliderOrderNumber: true,
        latitude: true, longitude: true,
        routeStop: { select: { payAed: true, legDistanceM: true, route: { select: { rateSnapshot: true } } } },
        earning: { select: { id: true } },
      },
    });
    if (!order || order.earning) return;

    const deliveredAt = new Date();
    const onTime = judgeOnTime(deliveredAt, order.deadlineAt, order.deliveryTimeSlot);
    const fromRoute = order.routeStop;
    const courier = order.externalDriverName?.trim() || null;

    // How far this delivery actually was, for a lone drop off the rate card.
    //
    // soloDistanceM is null on most orders and stored as 0 where an old
    // lookup failed, and `?? 0` turned both into "zero kilometres" — so the
    // rate card paid a flat 10 AED. Fourteen of the last thirty-four solo
    // deliveries went out that way, five of them to Abu Dhabi: a 125km drive
    // worth 110 AED, paid as 10. Measure it instead, and if it can't be
    // measured leave the delivery unpriced for Operations rather than paying
    // a number that is confidently wrong. A missing amount gets chased; a
    // plausible one never does.
    const soloM = order.driverId && !fromRoute ? await soloDistance(order) : null;

    // Who carried it decides how the amount is arrived at — not whether a
    // row is written.
    const { source, amountAed, courierName, distanceM, rates } = order.driverId
      ? {
          // One of ours: the rate card answers this, as long as we know how
          // far it was.
          source: fromRoute ? "ROUTE" : "SOLO",
          amountAed: fromRoute
            ? fromRoute.payAed
            : soloM === null
              ? null
              : priceSolo(soloM).totalAed,
          courierName: null,
          // The km recorded beside the money is the km the money was paid
          // for — which on a route is not always the leg that arrives at the
          // stop. A stop is never charged more than the delivery is worth on
          // its own, so where the route doubled back the pay was worked out
          // from less than was driven. Writing the leg here would put a
          // distance in the ledger that the amount beside it can't be
          // reconciled to.
          distanceM: fromRoute
            ? paidDistanceM(fromRoute.payAed, {
                ...DRIVER_RATES,
                ...(fromRoute.route.rateSnapshot as Partial<typeof DRIVER_RATES>),
              })
            : (soloM ?? 0),
          rates: (fromRoute?.route.rateSnapshot as object) ?? { ...DRIVER_RATES },
        }
      : {
          // Negotiated, so there is no amount to compute. The distance is
          // still worth recording: it is what makes a typed-in figure
          // checkable against what the same drop costs us in-house.
          source: order.sliderOrderNumber ? "SLIDER" : courier ? "EXTERNAL" : "UNKNOWN",
          amountAed: null,
          courierName: order.sliderOrderNumber ? "Slider" : courier,
          distanceM: order.soloDistanceM ?? 0,
          rates: { ...DRIVER_RATES },
        };

    await db.deliveryEarning.create({
      data: {
        orderId: order.id,
        driverId: order.driverId,
        courierName,
        source,
        amountAed,
        distanceM,
        rates,
        deliveredAt,
        onTime,
      },
    });
  } catch {
    // The delivery stands regardless.
  }
}

/**
 * Records what a negotiated delivery cost, or corrects one already priced.
 *
 * The first amount on an unpriced delivery is the amount: there is nothing
 * to correct yet, so it is written straight in along with who recorded it.
 * Every change after that is appended as an adjustment instead, because the
 * original figure is what someone was told they would be paid and must stay
 * readable. See the DeliveryAdjustment model for why that matters.
 */
export async function setDeliveryCost(
  orderId: string,
  amountAed: number,
  byEmployeeId: string,
  reason?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!Number.isFinite(amountAed)) return { ok: false, error: "Enter an amount." };
  if (amountAed < 0) return { ok: false, error: "An amount can't be negative." };

  const earning = await db.deliveryEarning.findUnique({
    where: { orderId },
    select: { id: true, amountAed: true, adjustments: { select: { amountAed: true } } },
  });
  if (!earning) {
    return { ok: false, error: "This delivery has no cost record yet — it hasn't landed." };
  }

  if (earning.amountAed === null) {
    await db.deliveryEarning.update({
      where: { id: earning.id },
      data: { amountAed, costSetById: byEmployeeId, costSetAt: new Date() },
    });
    return { ok: true };
  }

  // Already priced: the difference becomes a correction, not an overwrite.
  const current = netAmountAed(earning)!;
  const delta = Math.round((amountAed - current) * 100) / 100;
  if (delta === 0) return { ok: true };
  if (!reason?.trim()) {
    return { ok: false, error: "Say why the amount is changing — it goes on the record." };
  }
  await db.deliveryAdjustment.create({
    data: { earningId: earning.id, amountAed: delta, reason: reason.trim(), byId: byEmployeeId },
  });
  return { ok: true };
}

export type Totals = {
  deliveries: number;
  earningsAed: number;
  /** Deliveries counted here that nobody has recorded a cost for yet. */
  unpriced: number;
  distanceM: number;
  /** Deliveries that had a real window, and how many made it. */
  judged: number;
  onTime: number;
  /** First pickup to last drop, summed per day — a span, not clocked hours. */
  onRoadMs: number;
};

const empty = (): Totals => ({
  deliveries: 0, earningsAed: 0, unpriced: 0, distanceM: 0, judged: 0, onTime: 0, onRoadMs: 0,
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
      select: {
        amountAed: true, distanceM: true, onTime: true, deliveredAt: true,
        adjustments: { select: { amountAed: true } },
      },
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

/**
 * Folds ledger rows and movement timestamps into one set of totals.
 *
 * A delivery nobody has costed yet counts as a delivery and adds nothing to
 * the money. Counting it as zero would be the same arithmetic but a worse
 * answer, because `unpriced` is what tells the reader the money figure is
 * incomplete rather than low.
 */
export function summarise(
  rows: {
    amountAed: number | null;
    distanceM: number;
    onTime: boolean | null;
    deliveredAt: Date;
    adjustments?: { amountAed: number }[];
  }[],
  moves: { createdAt: Date }[],
  dayKey: (d: Date) => string
): Totals {
  const t = empty();
  for (const r of rows) {
    t.deliveries++;
    const net = netAmountAed(r);
    if (net === null) t.unpriced++;
    else t.earningsAed += net;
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
