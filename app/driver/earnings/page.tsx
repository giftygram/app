import Link from "next/link";
import { requireRole } from "@/lib/auth";
import { driverTotals, summarise, formatHours } from "@/lib/earnings";
import { formatAed } from "@/lib/driverPay";
import {
  addDays, addMonths, startOfDay, startOfMonth, startOfWeek, toDateParam, formatDubaiDate,
} from "@/lib/date";
import { cn } from "@/lib/cn";

type Period = "day" | "week" | "month";

export default async function DriverEarningsPage(props: PageProps<"/driver/earnings">) {
  const session = await requireRole("DRIVER");
  const searchParams = await props.searchParams;
  const period = (typeof searchParams.period === "string" ? searchParams.period : "month") as Period;

  const now = new Date();
  const today = startOfDay(now);

  const { from, to, label, buckets } =
    period === "day"
      ? {
          from: addDays(today, -13),
          to: addDays(today, 1),
          label: "Last 14 days",
          buckets: Array.from({ length: 14 }, (_, i) => {
            const d = addDays(today, -13 + i);
            return { start: d, end: addDays(d, 1), name: formatDubaiDate(d) };
          }),
        }
      : period === "week"
        ? {
            from: addDays(startOfWeek(today), -7 * 7),
            to: addDays(startOfWeek(today), 7),
            label: "Last 8 weeks",
            buckets: Array.from({ length: 8 }, (_, i) => {
              const d = addDays(startOfWeek(today), -7 * (7 - i));
              return { start: d, end: addDays(d, 7), name: `Week of ${formatDubaiDate(d)}` };
            }),
          }
        : {
            from: addMonths(startOfMonth(today), -5),
            to: addMonths(startOfMonth(today), 1),
            label: "Last 6 months",
            buckets: Array.from({ length: 6 }, (_, i) => {
              const d = addMonths(startOfMonth(today), -(5 - i));
              return {
                start: d,
                end: addMonths(d, 1),
                name: d.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "Asia/Dubai" }),
              };
            }),
          };

  const { rows, moves } = await driverTotals(session.employeeId, from, to);
  const dayKey = (d: Date) => toDateParam(d);

  // This month is the headline, whichever breakdown is being looked at.
  const monthStart = startOfMonth(today);
  const month = summarise(
    rows.filter((r) => r.deliveredAt >= monthStart),
    moves.filter((m) => m.createdAt >= monthStart),
    dayKey
  );

  const perBucket = buckets
    .map((b) => ({
      name: b.name,
      ...summarise(
        rows.filter((r) => r.deliveredAt >= b.start && r.deliveredAt < b.end),
        moves.filter((m) => m.createdAt >= b.start && m.createdAt < b.end),
        dayKey
      ),
    }))
    .reverse();

  const best = Math.max(1, ...perBucket.map((b) => b.earningsAed));

  return (
    <div className="flex flex-col gap-5">
      <Link href="/driver" className="text-sm text-muted hover:text-foreground">
        ← Back to my deliveries
      </Link>

      <div className="rounded-2xl border border-line bg-surface p-4">
        <p className="text-xs font-bold uppercase tracking-wide text-muted">
          {monthStart.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "Asia/Dubai" })}
        </p>
        <p className="mt-0.5 text-3xl font-semibold text-foreground">
          {formatAed(month.earningsAed)}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 border-t border-line pt-3 sm:grid-cols-4">
          <Stat label="Deliveries" value={String(month.deliveries)} />
          <Stat label="Distance" value={`${(month.distanceM / 1000).toFixed(0)} km`} />
          <Stat label="On the road" value={formatHours(month.onRoadMs)} />
          <Stat
            label="On time"
            value={month.judged > 0 ? `${Math.round((month.onTime / month.judged) * 100)}%` : "—"}
            hint={month.judged > 0 ? `${month.onTime} of ${month.judged}` : "no timed orders"}
          />
        </div>
        {month.judged < month.deliveries && (
          <p className="mt-2 text-xs text-muted">
            {month.deliveries - month.judged} of these had no delivery window chosen by the
            customer, so they aren&apos;t counted in the on-time score either way.
          </p>
        )}
      </div>

      <div className="flex gap-2">
        {(["day", "week", "month"] as Period[]).map((p) => (
          <Link
            key={p}
            href={`/driver/earnings?period=${p}`}
            className={cn(
              "rounded-xl border px-3.5 py-2 text-sm font-semibold transition-colors",
              period === p
                ? "border-brand bg-brand-soft text-brand"
                : "border-line text-muted hover:border-brand hover:text-foreground"
            )}
          >
            {p === "day" ? "Daily" : p === "week" ? "Weekly" : "Monthly"}
          </Link>
        ))}
      </div>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">{label}</h2>
        {perBucket.every((b) => b.deliveries === 0) ? (
          <p className="py-8 text-center text-sm text-muted">
            Nothing recorded yet. Earnings start counting from your next delivery.
          </p>
        ) : (
          perBucket.map((b) => (
            <div key={b.name} className="rounded-xl border border-line bg-surface px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <p className="text-sm font-medium text-foreground">{b.name}</p>
                <p className="text-sm font-semibold text-foreground">{formatAed(b.earningsAed)}</p>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-background">
                <div
                  className="h-full rounded-full bg-brand"
                  style={{ width: `${(b.earningsAed / best) * 100}%` }}
                />
              </div>
              <p className="mt-1.5 text-xs text-muted">
                {b.deliveries} {b.deliveries === 1 ? "delivery" : "deliveries"} ·{" "}
                {(b.distanceM / 1000).toFixed(0)} km · {formatHours(b.onRoadMs)} on the road
                {b.judged > 0 && ` · ${Math.round((b.onTime / b.judged) * 100)}% on time`}
              </p>
            </div>
          ))
        )}
      </section>

      <p className="text-xs text-muted">
        Each delivery is recorded the moment it lands, at the rate in force then — so these totals
        never change afterwards. &ldquo;On the road&rdquo; is from your first pickup to your last
        drop each day, so it includes any waiting in between.
      </p>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <p className="text-xs text-muted">{label}</p>
      <p className="text-base font-semibold text-foreground">{value}</p>
      {hint && <p className="text-xs text-muted">{hint}</p>}
    </div>
  );
}
