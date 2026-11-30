import Link from "next/link";
import { db } from "@/lib/db";
import { requireOpsAccess } from "@/lib/auth";
import { isFullOperations } from "@/lib/roles";
import {
  routeCandidates,
  unroutedForDay,
  FAR_STOP_M,
  MAX_SLOTS_PER_ROUTE,
  slotRank,
  type Unrouted,
} from "@/lib/routes";
import { suggestRoutes } from "@/lib/routeSuggest";
import { buildRouteAction } from "@/app/actions/routes";
import { formatAed, priceSolo } from "@/lib/driverPay";
import {
  addDays,
  formatDateLabel,
  formatDeliveryWindow,
  fromDateParam,
  startOfDay,
  toDateParam,
} from "@/lib/date";
import { DateNav } from "@/components/date-nav";
import { RouteBuilder } from "@/components/route-builder";
import { StatusChip } from "@/components/status-chip";
import { type OrderStatus } from "@/lib/status";
import { cn } from "@/lib/cn";

export default async function RoutesPage(props: PageProps<"/ops/routes">) {
  const session = await requireOpsAccess();
  const fullOps = isFullOperations(session.role);
  const searchParams = await props.searchParams;

  const selectedDate = fromDateParam(
    typeof searchParams.date === "string" ? searchParams.date : undefined
  );
  const dayEnd = addDays(selectedDate, 1);
  const today = startOfDay(new Date());

  const [candidates, unrouted, routes] = await Promise.all([
    routeCandidates(selectedDate, dayEnd),
    unroutedForDay(selectedDate, dayEnd),
    db.route.findMany({
      where: { date: { gte: selectedDate, lt: dayEnd } },
      include: {
        driver: { select: { name: true } },
        stops: { include: { order: { select: { orderNumber: true, deliveryArea: true } } }, orderBy: { position: "asc" } },
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  // A missing pin is a job for Operations, but only on an order still waiting
  // to go out. One already with a driver isn't waiting to be routed, so it
  // belongs in the second list even without a pin — flagged there, not filed
  // under work that needs doing before the day can be planned.
  const needsPin = unrouted.filter((o) => o.needsPin && o.handledBy === null);
  const elsewhere = unrouted.filter((o) => o.handledBy !== null);

  const drivers = await db.employee.findMany({
    where: { role: "DRIVER", active: true },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href="/ops" className="text-sm text-muted hover:text-foreground">
          ← Back to orders
        </Link>
        <h2 className="mt-2 text-lg font-semibold text-foreground">Routes</h2>
        <p className="mt-1 text-sm text-muted">
          Group a day&apos;s deliveries into runs. Google puts the stops in the best order and the
          pay is worked out from the real driving distance.
        </p>
      </div>

      <DateNav selectedDate={selectedDate} today={today} basePath="/ops/routes" />

      {routes.length > 0 && (
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-foreground">
            Routes for {formatDateLabel(selectedDate, today).toLowerCase()} ({routes.length})
          </h3>
          {routes.map((route) => {
            const areas = [...new Set(route.stops.map((s) => s.order.deliveryArea).filter(Boolean))];
            return (
              <Link
                key={route.id}
                href={`/ops/routes/${route.id}`}
                className="rounded-2xl border border-line bg-surface px-4 py-3 hover:border-brand transition-colors"
              >
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-foreground">
                    {areas.slice(0, 3).join(" · ") || "Route"}
                    {areas.length > 3 && ` +${areas.length - 3}`}
                  </p>
                  <span className="shrink-0 text-sm font-semibold text-foreground">
                    {formatAed(route.payTotalAed)}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  {route.stops.length} {route.stops.length === 1 ? "order" : "orders"} ·{" "}
                  {(route.totalDistanceM / 1000).toFixed(1)} km ·{" "}
                  {route.driver ? `with ${route.driver.name}` : "not assigned yet"}
                </p>
              </Link>
            );
          })}
        </section>
      )}

      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Ready to be routed ({candidates.length})
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            Active orders for this day that are on the map and not yet with a courier. Everything
            else for the day is listed at the bottom of this page.
          </p>
        </div>

        {candidates.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted">
            Nothing waiting to be routed for this day.
          </p>
        ) : !fullOps ? (
          <div className="flex flex-col gap-2">
            {candidates.map((c) => (
              <div key={c.id} className="rounded-xl border border-line bg-surface px-3.5 py-2.5">
                <p className="text-sm font-medium text-foreground">
                  {c.orderNumber}
                  <span className="font-normal text-muted"> · {c.deliveryArea ?? "—"}</span>
                </p>
                {c.soloDistanceM !== null && (
                  <p className="text-xs text-muted">
                    {(c.soloDistanceM / 1000).toFixed(1)} km ·{" "}
                    {formatAed(priceSolo(c.soloDistanceM).totalAed)} on its own
                  </p>
                )}
              </div>
            ))}
            <p className="text-xs text-muted">Building routes is Operations&apos; to do.</p>
          </div>
        ) : (
          <RouteBuilder
            date={toDateParam(selectedDate)}
            action={buildRouteAction}
            farThresholdM={FAR_STOP_M}
            maxSlots={MAX_SLOTS_PER_ROUTE}
            runs={suggestRoutes(candidates).map((s) => ({
              key: s.key,
              orderIds: s.stops.map((st) => st.id),
              areas: s.areas,
              slots: s.slots,
              estDistanceM: s.estDistanceM,
              estPayAed: s.estPayAed,
              soloPayAed: s.soloPayAed,
              farRun: s.farRun,
            }))}
            orders={candidates.map((c) => ({
              id: c.id,
              orderNumber: c.orderNumber,
              recipientName: c.recipientName,
              area: c.deliveryArea,
              address: c.deliveryAddress,
              slot: c.deliveryTimeSlot,
              soloDistanceM: c.soloDistanceM,
              soloPayAed: c.soloDistanceM !== null ? priceSolo(c.soloDistanceM).totalAed : null,
              slotRank: slotRank(c.deliveryTimeSlot),
            }))}
          />
        )}
      </section>

      {needsPin.length > 0 && (
        <section className="flex flex-col gap-3">
          <div>
            <h3 className="text-sm font-semibold text-red-700">
              These orders need a pin location ({needsPin.length})
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              Not on a route and can&apos;t go on one — we couldn&apos;t place these from the written
              address, or only matched the area, so there is no way to work out the driving or the
              pay. Open one and paste the customer&apos;s Google Maps pin into the address box.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            {needsPin.map((o) => (
              <UnroutedRow key={o.id} order={o} />
            ))}
          </div>
        </section>
      )}

      {elsewhere.length > 0 && (
        <section className="flex flex-col gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Not on a route — already with someone ({elsewhere.length})
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              Out of the builder because they&apos;re someone else&apos;s to deliver. Here so the
              day adds up.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            {elsewhere.map((o) => (
              <UnroutedRow key={o.id} order={o} />
            ))}
          </div>
        </section>
      )}

      {drivers.length === 0 && (
        <p className={cn("text-xs text-muted")}>
          No active drivers yet — add one under Team before assigning a route.
        </p>
      )}
    </div>
  );
}

function UnroutedRow({ order: o }: { order: Unrouted }) {
  // Customers sometimes paste a whole Google Maps URL into the address box.
  // Printing 200 unbroken characters tells Operations nothing and stretches
  // the page past the width of a phone; that there is a link is the useful
  // part, because it usually means a pin can be read straight off it.
  const address = o.deliveryAddress.trim();
  const pastedLink = /^https?:\/\//i.test(address);

  return (
    <Link
      href={`/ops/orders/${o.id}`}
      className={cn(
        "block rounded-xl border bg-surface px-3.5 py-2.5 transition-colors hover:border-brand",
        o.needsPin && !o.handledBy ? "border-red-300" : "border-line"
      )}
    >
      <div className="flex items-start justify-between gap-3">
        {/* w-0 flex-1, not min-w-0: a truncated nowrap line still counts at
            its full width when the browser works out how narrow the row may
            be, so one pasted URL in an address stretched the whole page
            wider than a phone. Starting the column at zero and letting it
            grow into the space left is what actually holds the line. */}
        <div className="w-0 flex-1">
          <p className="truncate text-sm font-semibold text-foreground">
            <span className="font-mono">{o.orderNumber}</span>
            <span className="font-normal text-muted"> · {o.deliveryArea ?? "no area"}</span>
          </p>
          <p className="truncate text-xs text-muted">
            {o.recipientName} —{" "}
            {pastedLink ? "a Google Maps link was pasted as the address" : address}
          </p>
          <p className="text-xs text-muted">
            {o.deadlineAt
              ? formatDeliveryWindow(o.deadlineAt, o.deliveryTimeSlot)
              : "No delivery date"}
          </p>
        </div>
        <div className="max-w-[45%] shrink-0 text-right">
          <StatusChip status={o.status as OrderStatus} />
          {o.handledBy ? (
            <p className="mt-1 truncate text-xs text-muted">with {o.handledBy}</p>
          ) : (
            <p className="mt-1 text-xs font-semibold text-red-700">Add a pin →</p>
          )}
          {o.needsPin && o.handledBy && (
            <p className="mt-0.5 text-xs font-semibold text-amber-700">no pin</p>
          )}
        </div>
      </div>
    </Link>
  );
}
