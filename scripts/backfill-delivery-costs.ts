/**
 * Writes the missing cost rows for deliveries that already happened.
 *
 * DeliveryEarning used to require a team driver, so every delivery done by
 * an outside courier or by Slider — the great majority — has no cost row at
 * all. Those deliveries are real and the shop paid for them; without a row
 * they can't be counted, chased or reported on.
 *
 * A team driver's amount still comes from the rate card, so those can be
 * filled in exactly. A negotiated one can't be: the row is written with no
 * amount, which puts it on Operations' list to record rather than inventing
 * a figure. Guessing here would be worse than the gap, because a guessed
 * number stops looking like a question.
 *
 * Dry by default. Nothing is written without --apply.
 *
 *   npx tsx --env-file=.env.local --env-file=.env scripts/backfill-delivery-costs.ts
 *   npx tsx --env-file=.env.local --env-file=.env scripts/backfill-delivery-costs.ts --apply
 */
import { db } from "@/lib/db";
import { DRIVER_RATES, priceSolo, paidDistanceM } from "@/lib/driverPay";
import { judgeOnTime } from "@/lib/earnings";

const APPLY = process.argv.includes("--apply");

async function main() {
  const orders = await db.order.findMany({
    where: { status: "DELIVERED", earning: null },
    select: {
      id: true, orderNumber: true, driverId: true, deadlineAt: true, deliveryTimeSlot: true,
      soloDistanceM: true, externalDriverName: true, sliderOrderNumber: true, updatedAt: true,
      routeStop: { select: { payAed: true, route: { select: { rateSnapshot: true } } } },
      // When it was actually delivered. updatedAt is not that: it moves on
      // any later edit, and these orders have had distances and pins written
      // to them since, which would file deliveries from October into this
      // month and quietly corrupt every report that groups by date.
      statusEvents: {
        where: { toStatus: "DELIVERED" },
        select: { createdAt: true },
        orderBy: { createdAt: "asc" },
        take: 1,
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const tally = new Map<string, { n: number; aed: number; guessed: number }>();
  const rows = orders.map((o) => {
    const courier = o.externalDriverName?.trim() || null;
    const source = o.driverId
      ? (o.routeStop ? "ROUTE" : "SOLO")
      : o.sliderOrderNumber ? "SLIDER" : courier ? "EXTERNAL" : "UNKNOWN";
    const rates = (o.routeStop?.route.rateSnapshot as object) ?? { ...DRIVER_RATES };
    const amountAed = o.driverId
      ? (o.routeStop ? o.routeStop.payAed : priceSolo(o.soloDistanceM ?? 0).totalAed)
      : null;
    const distanceM = o.driverId && o.routeStop
      ? paidDistanceM(o.routeStop.payAed, {
          ...DRIVER_RATES,
          ...(o.routeStop.route.rateSnapshot as Partial<typeof DRIVER_RATES>),
        })
      : (o.soloDistanceM ?? 0);

    const deliveredAt = o.statusEvents[0]?.createdAt ?? o.updatedAt;

    const t = tally.get(source) ?? { n: 0, aed: 0, guessed: 0 };
    t.n++;
    t.aed += amountAed ?? 0;
    if (!o.statusEvents[0]) t.guessed++;
    tally.set(source, t);

    return {
      orderId: o.id,
      driverId: o.driverId,
      courierName: o.sliderOrderNumber ? "Slider" : courier,
      source,
      amountAed,
      distanceM,
      rates,
      deliveredAt,
      onTime: judgeOnTime(deliveredAt, o.deadlineAt, o.deliveryTimeSlot),
    };
  });

  console.log(`${rows.length} delivered orders have no cost row.\n`);
  for (const [source, t] of [...tally].sort((a, b) => b[1].n - a[1].n)) {
    console.log(
      `  ${String(t.n).padStart(5)}  ${source.padEnd(9)} ` +
        (t.aed > 0 ? `${t.aed.toFixed(2)} AED priced from the rate card` : "no amount — Operations to record") +
        (t.guessed > 0 ? `  (${t.guessed} with no delivery event — dated from the order instead)` : "")
    );
  }

  if (!APPLY) {
    console.log("\nDry run. Add --apply to write these rows.");
    return;
  }

  // In chunks: a couple of thousand single inserts over the pooled
  // connection times out before it finishes.
  const size = 200;
  for (let i = 0; i < rows.length; i += size) {
    await db.deliveryEarning.createMany({ data: rows.slice(i, i + size), skipDuplicates: true });
    console.log(`  wrote ${Math.min(i + size, rows.length)}/${rows.length}`);
  }
  console.log("\nDone.");
}

main().finally(() => db.$disconnect());
