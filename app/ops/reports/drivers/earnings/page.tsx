import Link from "next/link";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { summarise, formatHours } from "@/lib/earnings";
import { formatAed } from "@/lib/driverPay";
import { addDays, addMonths, startOfDay, startOfMonth, startOfWeek, toDateParam } from "@/lib/date";
import { cn } from "@/lib/cn";

type Period = "day" | "week" | "month";

/**
 * What the fleet earned, and how reliably it delivered.
 *
 * Reads the earnings ledger rather than recomputing anything, so these
 * figures match what each driver sees in their own wallet to the fil.
 */
export default async function DriverEarningsReport(props: PageProps<"/ops/reports/drivers/earnings">) {
  await requireRole("OPERATIONS");
  const searchParams = await props.searchParams;
  const period = (typeof searchParams.period === "string" ? searchParams.period : "month") as Period;

  const today = startOfDay(new Date());
  const { from, to, label } =
    period === "day"
      ? { from: today, to: addDays(today, 1), label: "Today" }
      : period === "week"
        ? { from: startOfWeek(today), to: addDays(startOfWeek(today), 7), label: "This week" }
        : { from: startOfMonth(today), to: addMonths(startOfMonth(today), 1), label: "This month" };

  const [drivers, rows, moves] = await Promise.all([
    db.employee.findMany({ where: { role: "DRIVER" }, orderBy: { name: "asc" }, select: { id: true, name: true, active: true } }),
    db.deliveryEarning.findMany({
      where: { deliveredAt: { gte: from, lt: to } },
      select: {
        driverId: true, amountAed: true, distanceM: true, onTime: true, deliveredAt: true,
        // Without these a corrected amount would read here as the figure it
        // was before the correction, which is the one way this report could
        // disagree with the order it came from.
        adjustments: { select: { amountAed: true } },
      },
    }),
    db.statusEvent.findMany({
      where: {
        toStatus: { in: ["OUT_FOR_DELIVERY", "DELIVERED"] },
        createdAt: { gte: from, lt: to },
        employeeId: { not: null },
      },
      select: { employeeId: true, createdAt: true },
    }),
  ]);

  const dayKey = (d: Date) => toDateParam(d);
  const perDriver = drivers
    .map((d) => ({
      ...d,
      ...summarise(
        rows.filter((r) => r.driverId === d.id),
        moves.filter((m) => m.employeeId === d.id),
        dayKey
      ),
    }))
    .filter((d) => d.active || d.deliveries > 0)
    .sort((a, b) => b.earningsAed - a.earningsAed);

  const fleet = summarise(rows, moves, dayKey);
  const anything = fleet.deliveries > 0;

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="text-sm font-semibold text-foreground">Driver earnings</h3>
        <p className="mt-0.5 text-xs text-muted">
          Straight from the earnings ledger — each delivery recorded when it landed, at the rate in
          force then. The same figures each driver sees in their own app.
        </p>
      </div>

      <div className="flex gap-2">
        {(["day", "week", "month"] as Period[]).map((p) => (
          <Link
            key={p}
            href={`/ops/reports/drivers/earnings?period=${p}`}
            className={cn(
              "rounded-xl border px-3.5 py-2 text-sm font-semibold transition-colors",
              period === p
                ? "border-brand bg-brand-soft text-brand"
                : "border-line text-muted hover:border-brand hover:text-foreground"
            )}
          >
            {p === "day" ? "Today" : p === "week" ? "This week" : "This month"}
          </Link>
        ))}
      </div>

      {!anything ? (
        <div className="rounded-2xl border border-line bg-surface p-4">
          <p className="text-sm text-foreground">Nothing recorded for {label.toLowerCase()} yet.</p>
          <p className="mt-1 text-xs text-muted">
            The ledger starts from the first delivery completed after this was switched on —
            earlier deliveries were paid by hand and aren&apos;t in it.
          </p>
        </div>
      ) : (
        <>
          <div className="rounded-2xl border border-line bg-surface p-4">
            <p className="text-xs font-bold uppercase tracking-wide text-muted">{label}, all drivers</p>
            <p className="mt-0.5 text-2xl font-semibold text-foreground">
              {formatAed(fleet.earningsAed)}
            </p>
            <p className="mt-1 text-xs text-muted">
              {fleet.deliveries} deliveries · {(fleet.distanceM / 1000).toFixed(0)} km ·{" "}
              {fleet.judged > 0
                ? `${Math.round((fleet.onTime / fleet.judged) * 100)}% on time (${fleet.onTime}/${fleet.judged})`
                : "no timed orders"}
            </p>
            {fleet.judged < fleet.deliveries && (
              <p className="mt-1 text-xs text-muted">
                {fleet.deliveries - fleet.judged} had no customer-chosen window, so they sit out of
                the score rather than counting as late.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            {perDriver.map((d) => {
              const pct = d.judged > 0 ? Math.round((d.onTime / d.judged) * 100) : null;
              return (
                <div key={d.id} className="rounded-xl border border-line bg-surface px-4 py-3">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="text-sm font-semibold text-foreground">
                      {d.name}
                      {!d.active && <span className="font-normal text-muted"> · left the team</span>}
                    </p>
                    <p className="text-sm font-semibold text-foreground">
                      {formatAed(d.earningsAed)}
                    </p>
                  </div>
                  <p className="mt-0.5 text-xs text-muted">
                    {d.deliveries} {d.deliveries === 1 ? "delivery" : "deliveries"} ·{" "}
                    {(d.distanceM / 1000).toFixed(0)} km · {formatHours(d.onRoadMs)} on the road
                  </p>
                  {pct !== null && (
                    <div className="mt-1.5 flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-background">
                        <div
                          className={cn(
                            "h-full rounded-full",
                            pct >= 80 ? "bg-emerald-500" : pct >= 60 ? "bg-amber-500" : "bg-red-500"
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="shrink-0 text-xs font-semibold text-foreground">
                        {pct}% on time
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
