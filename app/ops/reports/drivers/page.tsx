import Link from "next/link";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { isOverdue, type OrderStatus } from "@/lib/status";
import { cn } from "@/lib/cn";
import {
  addDays,
  addMonths,
  formatDubaiDate,
  fromDateParam,
  startOfDay,
  startOfMonth,
  startOfWeek,
  toDateParam,
} from "@/lib/date";

const STUCK_STATUSES = ["ASSIGNED_DRIVER", "OUT_FOR_DELIVERY"];
// Below this, one or two orders can swing a percentage from 0% to 100% and
// back — not enough of a pattern yet to flag someone over.
const MIN_ORDERS_FOR_COURIERS = 3;

const DAY_MS = 86_400_000;

type OrderForStats = {
  id: string;
  status: string;
  deadlineAt: Date | null;
  statusEvents: { toStatus: string; employeeId: string | null }[];
};

function computeStats(assigned: OrderForStats[], selfEmployeeId: string | null) {
  const withOfd = assigned.filter((o) => o.statusEvents.some((e) => e.toStatus === "OUT_FOR_DELIVERY"));
  const selfOfd = withOfd.filter(
    (o) => (o.statusEvents.find((e) => e.toStatus === "OUT_FOR_DELIVERY")?.employeeId ?? null) === selfEmployeeId
  );

  const delivered = assigned.filter((o) => o.status === "DELIVERED");
  const selfDelivered = delivered.filter(
    (o) => (o.statusEvents.find((e) => e.toStatus === "DELIVERED")?.employeeId ?? null) === selfEmployeeId
  );

  const stuck = assigned.filter((o) => STUCK_STATUSES.includes(o.status));
  const stuckOverdue = stuck.filter((o) => isOverdue(o.deadlineAt, o.status as OrderStatus));

  return {
    totalAssigned: assigned.length,
    ofdTotal: withOfd.length,
    ofdSelf: selfOfd.length,
    deliveredTotal: delivered.length,
    deliveredSelf: selfDelivered.length,
    deliveredRate: delivered.length > 0 ? selfDelivered.length / delivered.length : null,
    stuckNow: stuck.length,
    stuckOverdueNow: stuckOverdue.length,
  };
}

/* ------------------------------------------------------------------ */
/* Which stretch of time the page is reporting on                      */
/* ------------------------------------------------------------------ */

type Period = { from: Date; to: Date; label: string; preset: string | null };

const PRESETS = ["today", "yesterday", "7d", "30d", "90d", "month", "lastmonth"] as const;
type Preset = (typeof PRESETS)[number];

function isPreset(v: string | undefined): v is Preset {
  return !!v && (PRESETS as readonly string[]).includes(v);
}

/**
 * A delivery belongs to the day it was *due*, not the day a row happened to
 * be written.
 *
 * This used to filter on updatedAt, which moves whenever anything touches an
 * order at all — a repair script that rewrote fifty stored distances pulled
 * fifty deliveries from weeks earlier into "the last 30 days". Keying on
 * deadlineAt also matches how the dispatch board groups a day, so a figure
 * here and the orders on that board are about the same deliveries.
 */
function resolvePeriod(from?: string, to?: string, preset?: string): Period {
  const today = startOfDay(new Date());

  if (from || to) {
    // A hand-picked range. `to` is inclusive on screen, so the query's
    // exclusive end is the morning after.
    const a = fromDateParam(from ?? to);
    const b = fromDateParam(to ?? from);
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    return {
      from: lo,
      to: addDays(hi, 1),
      label:
        lo.getTime() === hi.getTime()
          ? formatDubaiDate(lo)
          : `${formatDubaiDate(lo)} – ${formatDubaiDate(hi)}`,
      preset: null,
    };
  }

  const key: Preset = isPreset(preset) ? preset : "30d";
  switch (key) {
    case "today":
      return { from: today, to: addDays(today, 1), label: "today", preset: key };
    case "yesterday":
      return { from: addDays(today, -1), to: today, label: "yesterday", preset: key };
    case "7d":
      return { from: addDays(today, -6), to: addDays(today, 1), label: "the last 7 days", preset: key };
    case "90d":
      return { from: addDays(today, -89), to: addDays(today, 1), label: "the last 90 days", preset: key };
    case "month": {
      const start = startOfMonth(today);
      return { from: start, to: addDays(today, 1), label: `${formatDubaiDate(start)} to date`, preset: key };
    }
    case "lastmonth": {
      const start = addMonths(startOfMonth(today), -1);
      return { from: start, to: startOfMonth(today), label: `${formatDubaiDate(start)} – ${formatDubaiDate(addDays(startOfMonth(today), -1))}`, preset: key };
    }
    case "30d":
    default:
      return { from: addDays(today, -29), to: addDays(today, 1), label: "the last 30 days", preset: "30d" };
  }
}

/**
 * How finely to slice the trend.
 *
 * A year of daily bars is 365 rows nobody reads; a week shown as one bar
 * hides the day things went wrong. Pick the grain from the span.
 */
function bucketing(days: number): { grain: "day" | "week" | "month"; label: string } {
  if (days <= 31) return { grain: "day", label: "day by day" };
  if (days <= 120) return { grain: "week", label: "week by week" };
  return { grain: "month", label: "month by month" };
}

function bucketStart(d: Date, grain: "day" | "week" | "month") {
  if (grain === "week") return startOfWeek(d);
  if (grain === "month") return startOfMonth(d);
  return startOfDay(d);
}

/**
 * On-time history, worked out from the orders themselves.
 *
 * The earnings ledger only starts from the day it was switched on, but
 * whether a delivery made its window is recoverable for everything already
 * delivered: the status event says when, the order says when it was due.
 * Only orders where the customer actually chose a window are counted —
 * including the rest would score the noon default and drag the fleet from
 * 59% to 53% for something no driver did.
 */
async function onTimeHistory(period: Period, minPerDriver: number) {
  const delivered = await db.order.findMany({
    where: {
      status: "DELIVERED",
      deliveryTimeSlot: { not: null },
      deadlineAt: { gte: period.from, lt: period.to },
    },
    select: {
      deadlineAt: true,
      driver: { select: { name: true } },
      externalDriverName: true,
      statusEvents: {
        where: { toStatus: "DELIVERED" },
        orderBy: { createdAt: "asc" },
        take: 1,
        select: { createdAt: true },
      },
    },
  });

  const spanDays = Math.max(1, Math.round((period.to.getTime() - period.from.getTime()) / DAY_MS));
  const { grain, label: grainLabel } = bucketing(spanDays);

  const byWho = new Map<string, { n: number; ok: number }>();
  const byBucket = new Map<number, { n: number; ok: number }>();
  let n = 0;
  let ok = 0;

  for (const o of delivered) {
    const at = o.statusEvents[0]?.createdAt;
    if (!at) continue;
    const who = o.driver?.name ?? o.externalDriverName ?? "Unassigned";
    const onTime = at <= o.deadlineAt!;

    const b = byWho.get(who) ?? { n: 0, ok: 0 };
    b.n++;
    if (onTime) b.ok++;
    byWho.set(who, b);

    const slot = bucketStart(o.deadlineAt!, grain).getTime();
    const s = byBucket.get(slot) ?? { n: 0, ok: 0 };
    s.n++;
    if (onTime) s.ok++;
    byBucket.set(slot, s);

    n++;
    if (onTime) ok++;
  }

  return {
    total: n,
    onTime: ok,
    grain,
    grainLabel,
    hidden: [...byWho.values()].filter((b) => b.n < minPerDriver).length,
    rows: [...byWho.entries()]
      .filter(([, b]) => b.n >= minPerDriver)
      .map(([name, b]) => ({ name, ...b, pct: Math.round((b.ok / b.n) * 100) }))
      .sort((a, b) => a.pct - b.pct),
    trend: [...byBucket.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([ms, b]) => ({
        at: new Date(ms),
        ...b,
        pct: Math.round((b.ok / b.n) * 100),
      })),
  };
}

export default async function DriverReliabilityReportPage(
  props: PageProps<"/ops/reports/drivers">
) {
  await requireRole("OPERATIONS");
  const searchParams = await props.searchParams;
  const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);

  const period = resolvePeriod(str(searchParams.from), str(searchParams.to), str(searchParams.period));
  const spanDays = Math.max(1, Math.round((period.to.getTime() - period.from.getTime()) / DAY_MS));

  // A single day will never give anyone ten deliveries, and demanding them
  // would show an empty report for a day that plainly had work in it. Ask
  // for enough to mean something at the span being looked at, no more.
  const minPerDriver = spanDays <= 2 ? 1 : spanDays <= 14 ? 3 : 10;
  const history = await onTimeHistory(period, minPerDriver);

  const orderSelect = {
    id: true,
    status: true,
    deadlineAt: true,
    statusEvents: {
      where: { toStatus: { in: ["OUT_FOR_DELIVERY", "DELIVERED"] } },
      orderBy: { createdAt: "asc" as const },
      select: { toStatus: true, employeeId: true },
    },
  };

  // Orders belonging to this stretch: by the day they were due, falling back
  // to when they were taken for the few that never got a delivery date.
  const inPeriod = {
    OR: [
      { deadlineAt: { gte: period.from, lt: period.to } },
      { deadlineAt: null, createdAt: { gte: period.from, lt: period.to } },
    ],
  };

  const [drivers, teamOrders, courierOrders] = await Promise.all([
    db.employee.findMany({ where: { role: "DRIVER" }, orderBy: { name: "asc" } }),
    db.order.findMany({
      where: { driverId: { not: null }, ...inPeriod },
      select: { driverId: true, ...orderSelect },
    }),
    db.order.findMany({
      where: { externalDriverName: { not: null }, ...inPeriod },
      select: { externalDriverName: true, ...orderSelect },
    }),
  ]);

  const teamRows = drivers
    .map((driver) => ({
      name: driver.name,
      ...computeStats(
        teamOrders.filter((o) => o.driverId === driver.id),
        driver.id
      ),
    }))
    // A driver who carried nothing in this stretch isn't a reliability
    // problem, and a wall of empty cards buries the ones who are.
    .filter((row) => row.totalAssigned > 0);

  const courierNames = [...new Set(courierOrders.map((o) => o.externalDriverName!.trim()))];
  const courierRows = courierNames
    .map((name) => ({
      name,
      // Outside couriers have no login — a status change made from their own
      // shareable /deliver link is recorded with no employee attached at
      // all, so "no one" here means "the courier, via their own link".
      ...computeStats(
        courierOrders.filter((o) => o.externalDriverName!.trim() === name),
        null
      ),
    }))
    .filter((row) => row.totalAssigned >= MIN_ORDERS_FOR_COURIERS);

  const sortByRate = <T extends { deliveredRate: number | null }>(rows: T[]) =>
    [...rows].sort((a, b) => (a.deliveredRate ?? 2) - (b.deliveredRate ?? 2));

  const sortedTeam = sortByRate(teamRows);
  const sortedCouriers = sortByRate(courierRows);
  const hiddenCourierCount = courierNames.length - courierRows.length;

  const worstDay = [...history.trend].sort((a, b) => a.pct - b.pct)[0];
  const bestDay = [...history.trend].sort((a, b) => b.pct - a.pct)[0];

  return (
    <div className="flex flex-col gap-6">
      <PeriodPicker period={period} />

      {history.total === 0 ? (
        <div className="rounded-2xl border border-line bg-surface p-6 text-center">
          <p className="text-sm font-medium text-foreground">
            No deliveries with a chosen window in {period.label}.
          </p>
          <p className="mt-1 text-xs text-muted">
            Either nothing was delivered in this stretch, or every order took the default noon
            deadline — which isn&rsquo;t a window anyone promised, so it isn&rsquo;t scored.
          </p>
        </div>
      ) : (
        <section className="flex flex-col gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">On-time, {period.label}</h3>
            <p className="mt-0.5 text-xs text-muted">
              Delivered within the window the customer chose, counted against the day the delivery
              was due. Orders where nobody picked a window are left out — they default to a noon
              deadline, and counting them would mark a perfectly good afternoon delivery late.
            </p>
          </div>

          <div className="rounded-2xl border border-line bg-surface p-4">
            <p className="text-2xl font-semibold text-foreground">
              {Math.round((history.onTime / history.total) * 100)}%
              <span className="ml-2 text-sm font-normal text-muted">
                {history.onTime} of {history.total} deliveries
              </span>
            </p>
            {history.trend.length > 1 && worstDay && bestDay && (
              <p className="mt-1 text-xs text-muted">
                Best {bestDay.pct}% on {formatDubaiDate(bestDay.at)} · worst {worstDay.pct}% on{" "}
                {formatDubaiDate(worstDay.at)}
              </p>
            )}
          </div>

          {history.trend.length > 1 && (
            <div className="flex flex-col gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
                On-time, {history.grainLabel}
              </h4>
              <div className="rounded-2xl border border-line bg-surface divide-y divide-line">
                {history.trend.map((t) => (
                  <div key={t.at.toISOString()} className="flex items-center gap-3 px-4 py-2">
                    <Link
                      href={`/ops/reports/drivers?from=${toDateParam(t.at)}&to=${toDateParam(
                        history.grain === "day"
                          ? t.at
                          : addDays(
                              history.grain === "week" ? addDays(t.at, 7) : addMonths(t.at, 1),
                              -1
                            )
                      )}`}
                      className="w-28 shrink-0 text-xs text-muted hover:text-foreground hover:underline"
                    >
                      {formatDubaiDate(t.at)}
                    </Link>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-background">
                      <div
                        className={cn(
                          "h-full rounded-full",
                          t.pct >= 80 ? "bg-emerald-500" : t.pct >= 60 ? "bg-amber-500" : "bg-red-500"
                        )}
                        style={{ width: `${t.pct}%` }}
                      />
                    </div>
                    <p className="w-24 shrink-0 text-right text-xs text-muted">
                      <span className="font-semibold text-foreground">{t.pct}%</span> · {t.n}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              By driver
              {history.hidden > 0 && (
                <span className="ml-2 font-normal normal-case tracking-normal">
                  — {history.hidden} with fewer than {minPerDriver}{" "}
                  {minPerDriver === 1 ? "delivery" : "deliveries"} hidden
                </span>
              )}
            </h4>
            {history.rows.map((r) => (
              <div key={r.name} className="rounded-xl border border-line bg-surface px-4 py-3">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="text-sm font-semibold text-foreground">{r.name}</p>
                  <p className="text-sm text-muted">
                    <span className="font-semibold text-foreground">{r.pct}%</span> · {r.n}{" "}
                    deliveries
                  </p>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-background">
                  <div
                    className={cn(
                      "h-full rounded-full",
                      r.pct >= 80 ? "bg-emerald-500" : r.pct >= 60 ? "bg-amber-500" : "bg-red-500"
                    )}
                    style={{ width: `${r.pct}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <div>
        <h3 className="text-sm font-semibold text-foreground">Driver reliability</h3>
        <p className="text-xs text-muted mt-0.5">
          How often each driver updates their own delivery status, versus Operations having to do it
          for them. Counting orders due in {period.label}.
        </p>
      </div>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-foreground">Outside couriers</h3>
        <p className="text-xs text-muted -mt-2">
          Couriers have no login — &ldquo;self&rdquo; here means the status was changed from their own
          delivery link, not by someone opening the dashboard. Grouped by the exact name text on the
          order, so inconsistent spelling (e.g. &ldquo;Zyad&rdquo; vs &ldquo;Zeyad&rdquo;) shows up as
          separate rows.
          {hiddenCourierCount > 0 &&
            ` ${hiddenCourierCount} name${hiddenCourierCount === 1 ? "" : "s"} with fewer than ${MIN_ORDERS_FOR_COURIERS} orders are hidden as too little data to judge.`}
        </p>
        {sortedCouriers.length === 0 ? (
          <p className="text-sm text-muted text-center py-8">
            No outside courier deliveries in {period.label}.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {sortedCouriers.map((row) => (
              <DriverCard key={row.name} {...row} />
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-foreground">Team drivers</h3>
        {sortedTeam.length === 0 ? (
          <p className="text-sm text-muted text-center py-8">
            No team driver deliveries in {period.label}.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {sortedTeam.map((row) => (
              <DriverCard key={row.name} {...row} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function PeriodPicker({ period }: { period: Period }) {
  const options: { key: Preset; label: string }[] = [
    { key: "today", label: "Today" },
    { key: "yesterday", label: "Yesterday" },
    { key: "7d", label: "7 days" },
    { key: "30d", label: "30 days" },
    { key: "90d", label: "90 days" },
    { key: "month", label: "This month" },
    { key: "lastmonth", label: "Last month" },
  ];

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <Link
            key={o.key}
            href={`/ops/reports/drivers?period=${o.key}`}
            className={cn(
              "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
              period.preset === o.key
                ? "border-foreground bg-foreground text-background"
                : "border-line text-muted hover:text-foreground"
            )}
          >
            {o.label}
          </Link>
        ))}
      </div>

      {/* A plain GET form: no JavaScript needed, and the resulting URL is
          shareable, which is how one of these gets pasted to a driver. */}
      <form action="/ops/reports/drivers" className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-muted">From</span>
          <input
            type="date"
            name="from"
            defaultValue={toDateParam(period.from)}
            className="rounded-lg border border-line bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-muted">To</span>
          <input
            type="date"
            name="to"
            defaultValue={toDateParam(addDays(period.to, -1))}
            className="rounded-lg border border-line bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <button
          type="submit"
          className="rounded-lg border border-foreground bg-foreground px-3 py-1.5 text-xs font-semibold text-background"
        >
          Show
        </button>
        {period.preset === null && (
          <span className="py-1.5 text-xs text-muted">Showing {period.label}</span>
        )}
      </form>
    </div>
  );
}

function DriverCard({
  name,
  totalAssigned,
  ofdTotal,
  ofdSelf,
  deliveredTotal,
  deliveredSelf,
  deliveredRate,
  stuckNow,
  stuckOverdueNow,
}: {
  name: string;
  totalAssigned: number;
  ofdTotal: number;
  ofdSelf: number;
  deliveredTotal: number;
  deliveredSelf: number;
  deliveredRate: number | null;
  stuckNow: number;
  stuckOverdueNow: number;
}) {
  const flagged = deliveredRate !== null && deliveredRate < 0.5;

  return (
    <div
      className={cn(
        "rounded-2xl border bg-surface p-4 flex flex-col gap-3",
        flagged ? "border-red-300" : "border-line"
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-semibold text-foreground">{name}</p>
        {deliveredRate !== null ? (
          <span
            className={cn(
              "text-xs font-semibold rounded-full px-2.5 py-1",
              flagged ? "bg-red-50 text-red-600" : "bg-emerald-50 text-emerald-700"
            )}
          >
            {Math.round(deliveredRate * 100)}% self-updated
          </span>
        ) : (
          <span className="text-xs font-medium text-muted rounded-full px-2.5 py-1 bg-background border border-line">
            No deliveries yet
          </span>
        )}
      </div>

      {totalAssigned === 0 ? (
        <p className="text-sm text-muted">No orders assigned yet.</p>
      ) : (
        <div className="grid grid-cols-2 gap-3 text-sm">
          <Stat
            label="Marked out for delivery"
            value={ofdTotal > 0 ? `${ofdSelf} / ${ofdTotal} themselves` : "—"}
          />
          <Stat
            label="Marked delivered"
            value={deliveredTotal > 0 ? `${deliveredSelf} / ${deliveredTotal} themselves` : "—"}
          />
        </div>
      )}

      {stuckNow > 0 && (
        <p className={cn("text-xs font-medium", stuckOverdueNow > 0 ? "text-red-600" : "text-amber-600")}>
          {stuckNow} order{stuckNow === 1 ? "" : "s"} currently waiting on them right now
          {stuckOverdueNow > 0 && ` — ${stuckOverdueNow} already overdue`}
        </p>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-muted">{label}</p>
      <p className="font-medium text-foreground">{value}</p>
    </div>
  );
}
