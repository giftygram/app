/**
 * Places existing orders on the map.
 *
 * Run with no flags for a dry run: it reports how many orders Google can
 * place precisely enough to route and pay against, without writing anything.
 * That hit rate is the number the whole routing plan depends on — if most
 * addresses only match to "Dubai", distance-based pay can't be trusted and
 * the plan needs rethinking before any more is built.
 *
 *   npx tsx --env-file=.env.local --env-file=.env scripts/locate-orders.ts
 *   npx tsx --env-file=.env.local --env-file=.env scripts/locate-orders.ts --apply
 *   ... --days 60      how far back to go (default 30)
 *   ... --limit 100    stop after this many (useful for a first look)
 */
import { db } from "@/lib/db";
import { parseMapLinkSync } from "@/lib/mapsLink";
import { geocodeAddress } from "@/lib/geocode";
import { locateOrder } from "@/lib/orderLocation";

function arg(name: string, fallback: number) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) || fallback : fallback;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const days = arg("days", 30);
  const limit = arg("limit", 0);

  if (!process.env.GOOGLE_MAPS_API_KEY) {
    console.log("GOOGLE_MAPS_API_KEY is not set — nothing to do.\n");
    console.log("Add it to .env (and to Vercel) and run this again.");
    return;
  }

  const orders = await db.order.findMany({
    where: { createdAt: { gte: new Date(Date.now() - days * 86400000) }, latitude: null },
    select: { id: true, orderNumber: true, mapsLink: true, deliveryAddress: true, deliveryArea: true },
    orderBy: { createdAt: "desc" },
    ...(limit ? { take: limit } : {}),
  });

  console.log(`${apply ? "PLACING" : "DRY RUN —"} ${orders.length} orders from the last ${days} days\n`);

  const tally = { pin: 0, rooftop: 0, interpolated: 0, street: 0, city: 0, noMatch: 0, error: 0 };
  const examples: string[] = [];

  for (const [i, order] of orders.entries()) {
    // A pin costs nothing to read and always wins.
    if (order.mapsLink?.trim() && parseMapLinkSync(order.mapsLink)) {
      tally.pin++;
      if (apply) await locateOrder(order);
      continue;
    }

    const outcome = await geocodeAddress(order.deliveryAddress, order.deliveryArea);
    if (!outcome.ok) {
      if (outcome.reason === "no-match" || outcome.reason === "outside-uae") tally.noMatch++;
      else tally.error++;
      if (examples.length < 10) examples.push(`  ✗ ${order.orderNumber}  "${order.deliveryAddress.slice(0, 50)}"  (${outcome.reason})`);
    } else {
      const p = outcome.result.precision;
      if (p === "ROOFTOP") tally.rooftop++;
      else if (p === "RANGE_INTERPOLATED") tally.interpolated++;
      else if (p === "GEOMETRIC_CENTER") tally.street++;
      else {
        tally.city++;
        if (examples.length < 10) examples.push(`  ~ ${order.orderNumber}  "${order.deliveryAddress.slice(0, 40)}" -> ${outcome.result.label.slice(0, 40)} (${p})`);
      }
      if (apply) await locateOrder(order);
    }

    // Stay well inside Google's rate limits and leave headroom for live traffic.
    await new Promise((r) => setTimeout(r, 60));
    if ((i + 1) % 100 === 0) console.log(`  …${i + 1}/${orders.length}`);
  }

  const exact = tally.pin + tally.rooftop + tally.interpolated;
  const routable = exact + tally.street;
  const pct = (n: number) => (orders.length ? Math.round((n / orders.length) * 100) : 0);
  console.log(`\nRESULT`);
  console.log(`  pasted pin (always routable) : ${tally.pin}`);
  console.log(`  ROOFTOP  (a building)        : ${tally.rooftop}`);
  console.log(`  INTERPOLATED (a street)      : ${tally.interpolated}`);
  console.log(`  ------------------------------`);
  console.log(`  GEOMETRIC_CENTER (a street)  : ${tally.street}`);
  console.log(`  ------------------------------`);
  console.log(`  exact (building)             : ${exact}  (${pct(exact)}%)`);
  console.log(`  good enough for distance     : ${routable}  (${pct(routable)}%)   <- incl. street-level`);
  console.log(`  city centre only, unusable   : ${tally.city}  (${pct(tally.city)}%)`);
  console.log(`  no match at all              : ${tally.noMatch}  (${pct(tally.noMatch)}%)`);
  console.log(`  lookup errors                : ${tally.error}`);
  if (examples.length) console.log(`\nexamples needing a human:\n${examples.join("\n")}`);
  console.log(apply ? "\nWritten to the database." : "\nDry run — nothing written. Re-run with --apply.");
}

main().finally(() => db.$disconnect());
