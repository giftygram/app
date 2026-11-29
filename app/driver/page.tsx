import Link from "next/link";
import Image from "next/image";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { StatusChip } from "@/components/status-chip";
import { isOverdue, isDueSoon, type OrderStatus } from "@/lib/status";
import { formatDeliveryWindow, startOfDay } from "@/lib/date";
import { cn } from "@/lib/cn";
import { DeliveryEarning } from "@/components/delivery-earning";
import { priceSolo, formatAed } from "@/lib/driverPay";

export default async function DriverQueuePage() {
  const session = await requireRole("DRIVER");

  const [routes, toDo, doneToday] = await Promise.all([
    db.route.findMany({
      where: { driverId: session.employeeId, status: "ASSIGNED", date: { gte: startOfDay(new Date()) } },
      include: { stops: { select: { payAed: true, order: { select: { status: true } } } } },
      orderBy: { date: "asc" },
    }),
    db.order.findMany({
      where: { driverId: session.employeeId, status: { in: ["ASSIGNED_DRIVER", "OUT_FOR_DELIVERY"] } },
      include: {
        photos: { where: { type: "BOUQUET" }, orderBy: { createdAt: "desc" }, take: 1 },
        routeStop: { select: { routeId: true, payAed: true } },
      },
      orderBy: [{ deadlineAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
    }),
    db.order.findMany({
      where: { driverId: session.employeeId, status: "DELIVERED", updatedAt: { gte: startOfDay(new Date()) } },
      orderBy: { updatedAt: "desc" },
      take: 20,
    }),
  ]);

  // What the loose work is worth — orders not on a route, each priced alone.
  // Anything on a route is deliberately left out: the route card above
  // already shows what that pays, and showing a solo price for the same
  // deliveries would put two different numbers for one job on one screen.
  const loose = toDo.filter((o) => !o.routeStop && o.soloDistanceM !== null);
  const assignedPay = loose.length
    ? loose.reduce((sum, o) => sum + priceSolo(o.soloDistanceM!).totalAed, 0)
    : null;

  return (
    <div className="flex flex-col gap-8">
      <Link
        href="/driver/earnings"
        className="rounded-2xl border border-line bg-surface px-4 py-3 hover:border-brand transition-colors"
      >
        <p className="text-sm font-semibold text-foreground">My earnings →</p>
        <p className="mt-0.5 text-xs text-muted">
          This month&apos;s total, distance, time on the road and on-time score.
        </p>
      </Link>

      {routes.map((route) => {
        const done = route.stops.filter((s) => s.order.status === "DELIVERED").length;
        return (
          <Link
            key={route.id}
            href={`/driver/routes/${route.id}`}
            className="rounded-2xl border border-brand bg-brand-soft/30 px-4 py-3 hover:opacity-90"
          >
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm font-semibold text-foreground">
                Your route — {route.stops.length} stops
              </p>
              <span className="shrink-0 text-base font-semibold text-foreground">
                {formatAed(route.payTotalAed)}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted">
              {(route.totalDistanceM / 1000).toFixed(1)} km ·{" "}
              {done > 0 ? `${done} of ${route.stops.length} delivered` : "not started"} · tap for the
              stop order
            </p>
          </Link>
        );
      })}

      {assignedPay !== null && (
        <div className="rounded-2xl border border-line bg-surface px-4 py-3">
          <p className="text-xs text-muted">Assigned to you right now</p>
          <p className="text-lg font-semibold text-foreground">
            {formatAed(assignedPay)}
            <span className="ml-2 text-sm font-normal text-muted">
              across {loose.length} {loose.length === 1 ? "delivery" : "deliveries"}
            </span>
          </p>
          <p className="mt-0.5 text-xs text-muted">
            Not on a route — each priced on its own. Put them on a route together and the
            total comes down.
          </p>
        </div>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">
          To deliver ({toDo.length})
        </h2>
        {toDo.length === 0 ? (
          <p className="text-sm text-muted py-8 text-center">No deliveries waiting on you 🚗</p>
        ) : (
          toDo.map((order) => {
            const status = order.status as OrderStatus;
            const overdue = isOverdue(order.deadlineAt, status);
            const dueSoon = isDueSoon(order.deadlineAt, status);
            const bouquetPhoto = order.photos[0];
            return (
              <Link
                key={order.id}
                href={`/driver/orders/${order.id}`}
                className={cn(
                  "flex gap-3 rounded-2xl border bg-surface px-4 py-4 hover:border-brand transition-colors",
                  overdue ? "border-red-300" : "border-line"
                )}
              >
                {bouquetPhoto ? (
                  <div className="relative h-16 w-16 shrink-0 rounded-xl overflow-hidden border border-line">
                    <Image src={bouquetPhoto.url} alt="" fill className="object-cover" />
                  </div>
                ) : (
                  <div className="h-16 w-16 shrink-0 rounded-xl border border-dashed border-line flex items-center justify-center text-xl">
                    💐
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sm font-semibold text-foreground">
                      {order.orderNumber}
                    </span>
                    <StatusChip status={status} />
                  </div>
                  <p className="text-sm text-foreground mt-1 truncate">{order.recipientName}</p>
                  {order.bouquetName && (
                    <p className="text-sm font-medium text-brand truncate">{order.bouquetName}</p>
                  )}
                  <p className="text-xs text-muted mt-0.5 truncate">
                    {order.deliveryArea ? `${order.deliveryArea} — ` : ""}
                    {order.deliveryAddress}
                  </p>
                  {order.deadlineAt && (
                    <p className={cn("text-xs mt-1", overdue ? "text-red-600 font-semibold" : "text-muted")}>
                      {overdue ? "Overdue — was due " : "Deliver by "}
                      {formatDeliveryWindow(order.deadlineAt, order.deliveryTimeSlot)}
                    </p>
                  )}
                  {!overdue && dueSoon && (
                    <p className="text-xs font-semibold text-amber-600 mt-1">Due soon</p>
                  )}
                  {order.routeStop ? (
                    <p className="mt-1 text-xs font-semibold text-emerald-700">
                      {formatAed(order.routeStop.payAed)} · on your route
                    </p>
                  ) : (
                    order.soloDistanceM !== null && (
                      <p className="mt-1 text-xs font-semibold text-emerald-700">
                        <DeliveryEarning soloDistanceM={order.soloDistanceM} compact />
                      </p>
                    )
                  )}
                </div>
              </Link>
            );
          })
        )}
      </section>

      {doneToday.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">Delivered today</h2>
          {doneToday.map((order) => (
            <div
              key={order.id}
              className="rounded-2xl border border-line bg-surface/60 px-4 py-3 flex items-center justify-between"
            >
              <span className="font-mono text-sm text-muted">{order.orderNumber}</span>
              <span className="text-xs text-muted">Delivered ✓</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
