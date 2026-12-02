import Link from "next/link";
import { db } from "@/lib/db";
import { netAmountAed } from "@/lib/earnings";
import { requireOpsAccess } from "@/lib/auth";
import { formatAed } from "@/lib/driverPay";
import { startOfDay, addDays, formatDubaiTime } from "@/lib/date";
import { cn } from "@/lib/cn";

/**
 * Where every driver is up to, right now.
 *
 * Operations needed this without signing out of their own account and into
 * the driver's — which is the only way they could see a driver's screen
 * before, and meant nobody could watch the board while they did it.
 */
export default async function OpsDriversPage() {
  await requireOpsAccess();

  const today = startOfDay(new Date());
  const tomorrow = addDays(today, 1);

  const drivers = await db.employee.findMany({
    where: { role: "DRIVER", active: true },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      phone: true,
      driverOrders: {
        where: {
          OR: [
            { status: { in: ["ASSIGNED_DRIVER", "OUT_FOR_DELIVERY"] } },
            { status: "DELIVERED", updatedAt: { gte: today, lt: tomorrow } },
            { status: "FAILED_DELIVERY", updatedAt: { gte: today, lt: tomorrow } },
          ],
        },
        select: { id: true, status: true, deadlineAt: true, updatedAt: true, deliveryArea: true },
      },
      earnings: {
        where: { deliveredAt: { gte: today, lt: tomorrow } },
        select: {
          amountAed: true, distanceM: true, onTime: true,
          adjustments: { select: { amountAed: true } },
        },
      },
      driverRoutes: {
        where: { date: { gte: today, lt: tomorrow }, status: "ASSIGNED" },
        select: { id: true, payTotalAed: true, stops: { select: { id: true } } },
      },
    },
  });

  const busy = drivers.filter((d) => d.driverOrders.length > 0);
  const idle = drivers.filter((d) => d.driverOrders.length === 0);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href="/ops" className="text-sm text-muted hover:text-foreground">
          ← Back to orders
        </Link>
        <h2 className="mt-2 text-lg font-semibold text-foreground">Drivers today</h2>
        <p className="mt-1 text-sm text-muted">
          What each driver is carrying, what they&apos;ve dropped, and what&apos;s still out.
        </p>
      </div>

      {busy.length === 0 && (
        <p className="py-8 text-center text-sm text-muted">No driver has anything assigned today.</p>
      )}

      {busy.map((d) => {
        const delivered = d.driverOrders.filter((o) => o.status === "DELIVERED");
        const failed = d.driverOrders.filter((o) => o.status === "FAILED_DELIVERY");
        const onRoad = d.driverOrders.filter((o) => o.status === "OUT_FOR_DELIVERY");
        const waiting = d.driverOrders.filter((o) => o.status === "ASSIGNED_DRIVER");
        const total = d.driverOrders.length;
        // netAmountAed folds in any correction and returns null for a delivery
        // nobody has costed, which only happens on a negotiated one — a team
        // driver's amount comes from the rate card. Skipped rather than counted
        // as zero so the figure never quietly understates what is owed.
        const earned = d.earnings.reduce((s, e) => s + (netAmountAed(e) ?? 0), 0);
        const judged = d.earnings.filter((e) => e.onTime !== null);
        const onTime = judged.filter((e) => e.onTime).length;
        const last = delivered.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
        // Still to deliver and already past its window — the thing worth
        // chasing, rather than a count that looks fine on average.
        const late = [...onRoad, ...waiting].filter(
          (o) => o.deadlineAt && o.deadlineAt < new Date()
        );

        return (
          <Link
            key={d.id}
            href={`/ops/drivers/${d.id}`}
            className="rounded-2xl border border-line bg-surface p-4 hover:border-brand transition-colors"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">{d.name}</p>
                <p className="mt-0.5 text-xs text-muted">
                  {delivered.length} of {total} delivered
                  {onRoad.length > 0 && ` · ${onRoad.length} on the road`}
                  {waiting.length > 0 && ` · ${waiting.length} not picked up`}
                  {failed.length > 0 && ` · ${failed.length} failed`}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="text-sm font-semibold text-foreground">{formatAed(earned)}</p>
                <p className="text-xs text-muted">
                  {judged.length > 0
                    ? `${Math.round((onTime / judged.length) * 100)}% on time`
                    : "today"}
                </p>
              </div>
            </div>

            <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-background">
              <div className="bg-emerald-500" style={{ width: `${(delivered.length / total) * 100}%` }} />
              <div className="bg-amber-400" style={{ width: `${(onRoad.length / total) * 100}%` }} />
              <div className="bg-red-400" style={{ width: `${(failed.length / total) * 100}%` }} />
            </div>

            <p className="mt-2 text-xs text-muted">
              {d.driverRoutes.length > 0 &&
                `On a route of ${d.driverRoutes[0].stops.length} stops · ${formatAed(d.driverRoutes[0].payTotalAed)}. `}
              {last && `Last drop ${formatDubaiTime(last.updatedAt)}. `}
              {late.length > 0 && (
                <span className="font-semibold text-red-600">
                  {late.length} past its window.
                </span>
              )}
            </p>
          </Link>
        );
      })}

      {idle.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">
            Nothing assigned
          </h3>
          <div className="flex flex-wrap gap-2">
            {idle.map((d) => (
              <span
                key={d.id}
                className={cn(
                  "rounded-full border border-line px-3 py-1.5 text-xs font-medium text-muted"
                )}
              >
                {d.name}
              </span>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
