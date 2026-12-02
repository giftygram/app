import Link from "next/link";
import { db } from "@/lib/db";
import { requireOpsAccess } from "@/lib/auth";
import { isFullOperations } from "@/lib/roles";
import { FAR_STOP_M, MAX_SLOTS_PER_ROUTE, slotRank } from "@/lib/routes";
import { dayDispatch, buildable, type DispatchOrder, type DayDispatch } from "@/lib/dispatch";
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

/**
 * Dispatch for one day.
 *
 * Every order for the day is on this page, in exactly one place, and the
 * counts across the top add up to the total. That is the whole design brief:
 * the previous version showed what was left to route and nothing else, so on
 * a 32-order day it displayed 9 and gave Operations no way to see whether
 * the rest were covered, late, or simply forgotten.
 */
export default async function RoutesPage(props: PageProps<"/ops/routes">) {
  const session = await requireOpsAccess();
  const fullOps = isFullOperations(session.role);
  const searchParams = await props.searchParams;

  const selectedDate = fromDateParam(
    typeof searchParams.date === "string" ? searchParams.date : undefined
  );
  const dayEnd = addDays(selectedDate, 1);
  const today = startOfDay(new Date());

  const [day, routes] = await Promise.all([
    dayDispatch(selectedDate, dayEnd),
    db.route.findMany({
      where: { date: { gte: selectedDate, lt: dayEnd } },
      include: {
        driver: { select: { name: true } },
        stops: {
          include: { order: { select: { orderNumber: true, deliveryArea: true, status: true } } },
          orderBy: { position: "asc" },
        },
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const candidates = buildable(day);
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
        <h2 className="mt-2 text-lg font-semibold text-foreground">
          Dispatch — {formatDateLabel(selectedDate, today).toLowerCase()}
        </h2>
        <p className="mt-1 text-sm text-muted">
          Every order for this day and who is carrying it. Group what&apos;s unassigned into runs;
          Google puts the stops in order and the pay comes from the real driving distance.
        </p>
      </div>

      <DateNav selectedDate={selectedDate} today={today} basePath="/ops/routes" />

      <DayTally day={day} />

      {day.unpriced.length > 0 && (
        <section className="rounded-2xl border border-amber-300 bg-amber-50 p-4">
          <h3 className="text-sm font-semibold text-amber-900">
            {day.unpriced.length} delivered with no cost recorded
          </h3>
          <p className="mt-0.5 text-xs text-amber-900">
            These landed and the shop owes for them, but nobody has entered what was agreed — so
            they are missing from every total. Open one and record it.
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {day.unpriced.map((o) => (
              <Link
                key={o.id}
                href={`/ops/orders/${o.id}`}
                className="rounded-lg border border-amber-300 bg-surface px-2 py-1 font-mono text-xs font-semibold text-amber-900 hover:border-amber-500"
              >
                {o.orderNumber}
                {o.carrier.name && <span className="font-sans font-normal"> · {o.carrier.name}</span>}
              </Link>
            ))}
          </div>
        </section>
      )}

      {day.needsPin.length > 0 && (
        <Section
          tone="blocked"
          title={`Needs a pin before it can go anywhere (${day.needsPin.length})`}
          note="We couldn't place these from the written address, or only matched the area, so there's no way to work out the driving or the pay. Open one and paste the customer's pin — or send it to a driver, who can now set the pin from the door."
          orders={day.needsPin}
        />
      )}

      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Not assigned yet ({day.unassigned.length})
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            Nobody is carrying these. Group them into runs, or hand them to a courier from the
            order itself.
          </p>
        </div>

        {candidates.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">
            {day.unassigned.length === 0
              ? "Everything for this day is with someone."
              : "Nothing here can be routed yet."}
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

      {routes.length > 0 && (
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-foreground">
            On a route ({day.onRoute.length} in {routes.length}{" "}
            {routes.length === 1 ? "run" : "runs"})
          </h3>
          {routes.map((route) => {
            const areas = [...new Set(route.stops.map((s) => s.order.deliveryArea).filter(Boolean))];
            const dropped = route.stops.filter((s) => s.order.status === "DELIVERED").length;
            return (
              <Link
                key={route.id}
                href={`/ops/routes/${route.id}`}
                className="rounded-2xl border border-line bg-surface px-4 py-3 transition-colors hover:border-brand"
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
                  {dropped > 0 && ` · ${dropped} delivered`}
                </p>
              </Link>
            );
          })}
        </section>
      )}

      {day.withCourier.length > 0 && (
        <Section
          tone="plain"
          title={`With a courier (${day.withCourier.length})`}
          note="Handed over directly rather than put on one of our runs."
          orders={day.withCourier}
        />
      )}

      {day.done.length > 0 && (
        <Section
          tone="plain"
          title={`Finished (${day.done.length})`}
          note="Delivered, failed or cancelled. Shown so the day adds up — and so a delivery with no cost against it can't quietly disappear."
          orders={day.done}
        />
      )}

      {drivers.length === 0 && (
        <p className="text-xs text-muted">
          No active drivers yet — add one under Team before assigning a route.
        </p>
      )}
    </div>
  );
}

/**
 * The day in numbers, reconciling to the total.
 *
 * Deliberately shows the sum: "32 orders" beside buckets that add to 32 is
 * what makes a missing order visible. The old page could show nine of
 * thirty-two with nothing on screen admitting it.
 */
function DayTally({ day }: { day: DayDispatch }) {
  const cells: { label: string; value: number; tone?: "blocked" | "warn" }[] = [
    { label: "Needs a pin", value: day.needsPin.length, tone: "blocked" },
    { label: "Not assigned", value: day.unassigned.length, tone: day.unassigned.length > 0 ? "warn" : undefined },
    { label: "On a route", value: day.onRoute.length },
    { label: "With a courier", value: day.withCourier.length },
    { label: "Finished", value: day.done.length },
  ];

  return (
    <section className="rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm font-semibold text-foreground">
          {day.total} {day.total === 1 ? "order" : "orders"} this day
        </p>
        <p className="text-sm text-muted">
          {day.costAed > 0 ? `${formatAed(day.costAed)} of delivery recorded` : "nothing costed yet"}
        </p>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5">
        {cells.map((c) => (
          <div
            key={c.label}
            className={cn(
              "rounded-xl border px-2.5 py-2",
              c.value === 0
                ? "border-line bg-background"
                : c.tone === "blocked"
                  ? "border-red-300 bg-red-50"
                  : c.tone === "warn"
                    ? "border-amber-300 bg-amber-50"
                    : "border-line bg-background"
            )}
          >
            <p
              className={cn(
                "text-lg font-semibold",
                c.value > 0 && c.tone === "blocked"
                  ? "text-red-700"
                  : c.value > 0 && c.tone === "warn"
                    ? "text-amber-800"
                    : "text-foreground"
              )}
            >
              {c.value}
            </p>
            <p className="text-xs leading-tight text-muted">{c.label}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function Section({
  title,
  note,
  orders,
  tone,
}: {
  title: string;
  note: string;
  orders: DispatchOrder[];
  tone: "blocked" | "plain";
}) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3
          className={cn(
            "text-sm font-semibold",
            tone === "blocked" ? "text-red-700" : "text-foreground"
          )}
        >
          {title}
        </h3>
        <p className="mt-0.5 text-xs text-muted">{note}</p>
      </div>
      <div className="flex flex-col gap-2">
        {orders.map((o) => (
          <OrderRow key={o.id} order={o} blocked={tone === "blocked"} />
        ))}
      </div>
    </section>
  );
}

function OrderRow({ order: o, blocked }: { order: DispatchOrder; blocked: boolean }) {
  // Customers sometimes paste a whole Google Maps URL into the address box.
  // Printing 200 unbroken characters tells Operations nothing and stretches
  // the page past the width of a phone; that there is a link is the useful
  // part, because it usually means a pin can be read straight off it.
  const address = o.deliveryAddress.trim();
  const pastedLink = /^https?:\/\//i.test(address);
  const finished = o.status === "DELIVERED";
  const needsCost = finished && o.costAed === null;

  return (
    <Link
      href={`/ops/orders/${o.id}`}
      className={cn(
        "block rounded-xl border bg-surface px-3.5 py-2.5 transition-colors hover:border-brand",
        blocked ? "border-red-300" : needsCost ? "border-amber-300" : "border-line"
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
            {o.carrier.name && ` · ${o.carrier.name}`}
          </p>
        </div>
        <div className="max-w-[45%] shrink-0 text-right">
          <StatusChip status={o.status as OrderStatus} />
          {needsCost ? (
            <p className="mt-1 text-xs font-semibold text-amber-800">Cost not recorded →</p>
          ) : o.costAed !== null ? (
            <p className="mt-1 text-xs font-semibold text-foreground">{formatAed(o.costAed)}</p>
          ) : blocked ? (
            <p className="mt-1 text-xs font-semibold text-red-700">Add a pin →</p>
          ) : null}
          {o.needsPin && !blocked && (
            <p className="mt-0.5 text-xs font-semibold text-amber-700">no pin</p>
          )}
        </div>
      </div>
    </Link>
  );
}
