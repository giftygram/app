import Link from "next/link";
import { db } from "@/lib/db";
import { requireOpsAccess } from "@/lib/auth";
import { isFullOperations } from "@/lib/roles";
import { routeCandidates, FAR_STOP_M, MAX_SLOTS_PER_ROUTE, slotRank } from "@/lib/routes";
import { suggestRoutes } from "@/lib/routeSuggest";
import { buildRouteAction } from "@/app/actions/routes";
import { formatAed, priceSolo } from "@/lib/driverPay";
import { addDays, formatDateLabel, fromDateParam, startOfDay, toDateParam } from "@/lib/date";
import { DateNav } from "@/components/date-nav";
import { RouteBuilder } from "@/components/route-builder";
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

  const [candidates, routes] = await Promise.all([
    routeCandidates(selectedDate, dayEnd),
    db.route.findMany({
      where: { date: { gte: selectedDate, lt: dayEnd } },
      include: {
        driver: { select: { name: true } },
        stops: { include: { order: { select: { orderNumber: true, deliveryArea: true } } }, orderBy: { position: "asc" } },
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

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
            Active orders for this day that are on the map and not yet with a courier. Anything
            still needing a pin is on the{" "}
            <Link href="/ops?status=needspin" className="text-brand hover:underline">
              Needs pin
            </Link>{" "}
            list.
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

      {drivers.length === 0 && (
        <p className={cn("text-xs text-muted")}>
          No active drivers yet — add one under Team before assigning a route.
        </p>
      )}
    </div>
  );
}
