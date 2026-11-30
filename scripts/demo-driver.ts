/**
 * Creates (or removes) a demo driver with a few months of earnings, so the
 * wallet and the Operations reports can be looked at before real data exists.
 *
 * Everything it writes is prefixed so it can be removed cleanly:
 *   npx tsx --env-file=.env.local --env-file=.env scripts/demo-driver.ts
 *   npx tsx --env-file=.env.local --env-file=.env scripts/demo-driver.ts --remove
 */
import { db } from "@/lib/db";
import { Prisma } from "@/app/generated/prisma/client";
import { hashPin } from "@/lib/pin";
import { priceSolo, priceRun, DRIVER_RATES } from "@/lib/driverPay";
import { startOfDay, addDays, DELIVERY_TIME_WINDOWS } from "@/lib/date";

const DRIVER_NAME = "ZZ DEMO Driver";
const PREFIX = "#ZZDEMO";

const AREAS: [string, number][] = [
  ["JVC", 1_200], ["Al Barsha", 8_400], ["Business Bay", 14_800], ["Marina", 11_000],
  ["Deira", 24_000], ["Mirdif", 31_500], ["Sharjah", 38_000], ["Jumeirah", 13_200],
  ["Silicon Oasis", 27_000], ["Palm Jumeirah", 22_000],
];

async function remove() {
  const driver = await db.employee.findFirst({ where: { name: DRIVER_NAME } });
  const orders = await db.order.findMany({ where: { orderNumber: { startsWith: PREFIX } }, select: { id: true } });
  const ids = orders.map((o) => o.id);
  await db.deliveryEarning.deleteMany({ where: { orderId: { in: ids } } });
  if (driver) await db.statusEvent.deleteMany({ where: { employeeId: driver.id, orderId: { in: ids } } });
  await db.order.deleteMany({ where: { id: { in: ids } } });
  if (driver) await db.employee.delete({ where: { id: driver.id } });
  console.log(`removed ${ids.length} demo orders and the demo driver`);
}

async function main() {
  if (process.argv.includes("--remove")) return remove();
  await remove();

  const driver = await db.employee.create({
    data: { name: DRIVER_NAME, role: "DRIVER", pinHash: hashPin("4321"), active: true, phone: "0500000000" },
  });

  const today = startOfDay(new Date());
  let n = 0;
  let totalPaid = 0;
  const orderRows: Prisma.OrderCreateManyInput[] = [];
  const earningRows: Prisma.DeliveryEarningCreateManyInput[] = [];
  const eventRows: Prisma.StatusEventCreateManyInput[] = [];

  // ~13 weeks back, so daily / weekly / monthly all have something to show.
  for (let back = 90; back >= 0; back--) {
    const day = addDays(today, -back);
    const dow = new Date(day).getUTCDay();
    // Quieter at the weekend, and nothing at all on the odd day off.
    let drops = dow === 5 || dow === 6 ? 4 + (back % 3) : 6 + (back % 6);
    if (back % 11 === 0) drops = 0;
    if (back === 0) drops = Math.min(drops, 3); // today is only part-done

    // Each day is one run: a cluster of stops, priced as a route.
    const picks = Array.from({ length: drops }, (_, i) => AREAS[(back * 3 + i * 7) % AREAS.length]);
    if (picks.length === 0) continue;

    const legs = picks.map(([, m], i) => (i === 0 ? m : Math.max(800, Math.round(m * 0.18))));
    const pay = drops === 1
      ? priceSolo(legs[0])
      : priceRun(legs, { returnDistanceM: picks[picks.length - 1][1] });

    // Out on the road from mid-morning, roughly 25 minutes a drop.
    const startHour = 9 + (back % 2);
    for (const [i, [area, shopM]] of picks.entries()) {
      const slot = DELIVERY_TIME_WINDOWS[Math.min(4, Math.floor((startHour - 9 + i * 0.45) / 3))];
      // `day` is Dubai midnight, so minutes added to it are Dubai wall-clock
      // minutes. Reading getUTCDate() off it would give the previous day —
      // Dubai midnight is 20:00 UTC — which set every deadline a day early
      // and made the whole demo read as 0% on time.
      const deadline = new Date(day.getTime() + slot.endMin * 60_000);
      const deliveredAt = new Date(day.getTime() + (startHour * 60 + i * 25) * 60_000);
      // Most are on time; a few slip, and some had no window chosen at all.
      const hasWindow = (back + i) % 7 !== 0;
      const onTime = hasWindow ? (back + i * 3) % 10 > 2 : null;
      const actuallyAt = onTime === false ? new Date(deadline.getTime() + 40 * 60_000) : deliveredAt;

      n++;
      const id = `zzdemo_${String(n).padStart(4, "0")}`;
      orderRows.push({
        id,
        orderNumber: `${PREFIX}-${String(n).padStart(4, "0")}`,
        trackingToken: `zzdemo${n}${Math.random().toString(36).slice(2, 8)}`,
        source: "WHATSAPP",
        status: "DELIVERED",
        recipientName: `Demo recipient ${n}`,
        recipientPhone: "0500000000",
        deliveryAddress: `Demo address, ${area}`,
        deliveryArea: area,
        soloDistanceM: shopM,
        driverId: driver.id,
        deadlineAt: deadline,
        deliveryTimeSlot: hasWindow ? slot.label : null,
        createdAt: day,
        updatedAt: actuallyAt,
      });
      earningRows.push({
        orderId: id,
        driverId: driver.id,
        source: drops === 1 ? "SOLO" : "ROUTE",
        amountAed: pay.perStop[i].totalAed,
        distanceM: legs[i],
        rates: { ...DRIVER_RATES },
        deliveredAt: actuallyAt,
        onTime,
      });
      totalPaid += pay.perStop[i].totalAed;

      // Pickup and drop, so "on the road" has something to measure.
      if (i === 0) {
        eventRows.push({ orderId: id, fromStatus: "ASSIGNED_DRIVER", toStatus: "OUT_FOR_DELIVERY",
                         employeeId: driver.id, createdAt: new Date(day.getTime() + startHour * 3600_000) });
      }
      eventRows.push({ orderId: id, fromStatus: "OUT_FOR_DELIVERY", toStatus: "DELIVERED",
                       employeeId: driver.id, createdAt: actuallyAt });
    }
  }

  // In chunks: a couple of thousand single inserts over the pooled
  // connection times out before it finishes.
  const chunk = <T,>(a: T[], size: number) =>
    Array.from({ length: Math.ceil(a.length / size) }, (_, i) => a.slice(i * size, i * size + size));
  for (const c of chunk(orderRows, 200)) await db.order.createMany({ data: c });
  for (const c of chunk(earningRows, 200)) await db.deliveryEarning.createMany({ data: c });
  for (const c of chunk(eventRows, 300)) await db.statusEvent.createMany({ data: c });

  // Today is left part-done on purpose, so the Drivers tracking board has a
  // driver mid-round to show: some dropped, one in the van, two not picked
  // up yet, and one already past its window.
  const live: [string, number, string, number][] = [
    ["JVC", 1_200, "DELIVERED", 9],
    ["Al Barsha", 8_400, "DELIVERED", 10],
    ["Business Bay", 14_800, "OUT_FOR_DELIVERY", 11],
    ["Mirdif", 31_500, "ASSIGNED_DRIVER", 12],
    ["Deira", 24_000, "ASSIGNED_DRIVER", 15],
  ];
  const liveOrders: Prisma.OrderCreateManyInput[] = [];
  const liveEarnings: Prisma.DeliveryEarningCreateManyInput[] = [];
  const liveEvents: Prisma.StatusEventCreateManyInput[] = [];

  for (const [i, [area, shopM, status, dueHour]] of live.entries()) {
    n++;
    const id = `zzdemo_live_${i}`;
    const slot = DELIVERY_TIME_WINDOWS.find((w) => w.endMin / 60 === dueHour) ?? DELIVERY_TIME_WINDOWS[0];
    const deadline = new Date(today.getTime() + slot.endMin * 60_000);
    const pay = priceSolo(shopM);
    liveOrders.push({
      id,
      orderNumber: `${PREFIX}-LIVE-${i + 1}`,
      trackingToken: `zzdemolive${i}${Math.random().toString(36).slice(2, 8)}`,
      source: "WHATSAPP",
      status,
      recipientName: `Demo recipient ${area}`,
      recipientPhone: "0500000000",
      deliveryAddress: `Demo address, ${area}`,
      deliveryArea: area,
      soloDistanceM: shopM,
      driverId: driver.id,
      deadlineAt: deadline,
      deliveryTimeSlot: slot.label,
      createdAt: today,
      updatedAt: new Date(today.getTime() + (dueHour - 1) * 3600_000),
    });
    if (status === "DELIVERED") {
      const at = new Date(today.getTime() + (dueHour - 1) * 3600_000);
      liveEarnings.push({
        orderId: id, driverId: driver.id, source: "SOLO",
        amountAed: pay.totalAed, distanceM: shopM, rates: { ...DRIVER_RATES },
        deliveredAt: at, onTime: at <= deadline,
      });
      liveEvents.push({ orderId: id, fromStatus: "OUT_FOR_DELIVERY", toStatus: "DELIVERED", employeeId: driver.id, createdAt: at });
    }
    if (status !== "ASSIGNED_DRIVER") {
      liveEvents.push({
        orderId: id, fromStatus: "ASSIGNED_DRIVER", toStatus: "OUT_FOR_DELIVERY",
        employeeId: driver.id, createdAt: new Date(today.getTime() + 8.5 * 3600_000),
      });
    }
  }
  await db.order.createMany({ data: liveOrders });
  await db.deliveryEarning.createMany({ data: liveEarnings });
  await db.statusEvent.createMany({ data: liveEvents });

  console.log(`created "${DRIVER_NAME}" (PIN 4321)`);
  console.log(`  plus ${live.length} live deliveries today: 2 dropped, 1 on the road, 2 waiting`);
  console.log(`  ${n} deliveries over 90 days, ${Math.round(totalPaid)} AED total`);
}

main().finally(() => db.$disconnect());
