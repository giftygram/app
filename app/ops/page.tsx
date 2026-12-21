import Link from "next/link";
import { db } from "@/lib/db";
import { StatusChip } from "@/components/status-chip";
import { DateNav } from "@/components/date-nav";
import { DayStats } from "@/components/day-stats";
import { TimeSlotFilter } from "@/components/time-slot-filter";
import { ACTIVE_STATUSES, isOverdue, isDueSoon, type OrderStatus } from "@/lib/status";
import { isFarEmirate } from "@/lib/emirates";
import { judgeOnTime } from "@/lib/earnings";
import { phoneSearchKey } from "@/lib/whatsapp";
import { addDays, formatDeliveryWindow, fromDateParam, startOfDay, toDateParam } from "@/lib/date";
import { cn } from "@/lib/cn";

/**
 * What every list on this page needs about an order.
 *
 * Shared because the page feeds the same card from four different queries —
 * today's list, search, and two others — and when one of them was missing
 * the delivery event, three of the four stopped type-checking rather than
 * quietly rendering a card with no on-time badge. Keep it that way.
 */
const ORDER_LIST_INCLUDE = {
  florist: true,
  driver: true,
  // When it actually landed. The first DELIVERED event, not updatedAt —
  // that moves for any later edit to the order.
  statusEvents: {
    where: { toStatus: "DELIVERED" },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { createdAt: true },
  },
} as const;

const FILTERS: { key: string; label: string }[] = [
  { key: "all", label: "All" },
  { key: "not_delivered", label: "Not delivered" },
  { key: "NEW", label: "New" },
  // Sits between New and Needs photo so the chips read in the order an
  // order actually moves through the shop.
  { key: "ASSIGNED_FLORIST", label: "With florist" },
  { key: "AWAITING_PHOTO", label: "Needs photo" },
  { key: "READY", label: "Ready" },
  { key: "ASSIGNED_DRIVER", label: "Waiting for pickup" },
  { key: "OUT_FOR_DELIVERY", label: "Out for delivery" },
  { key: "DELIVERED", label: "Delivered" },
  { key: "FAILED_DELIVERY", label: "Failed" },
  { key: "active", label: "Active" },
  { key: "needspin", label: "Needs pin" },
  { key: "nodate", label: "No date" },
  { key: "pastdue", label: "Past due" },
];

export default async function OpsBoardPage(props: PageProps<"/ops">) {
  const searchParams = await props.searchParams;
  const q = typeof searchParams.q === "string" ? searchParams.q.trim() : "";

  if (q) {
    // Phone numbers are stored however whoever typed them wrote them —
    // "0559154842", "+971559154842", "971554480541" are all the same line —
    // so a plain text match only finds orders that happen to share the
    // searcher's format. Reduce both sides to the national digits and
    // compare from the right, which also lets a partial number match.
    const phoneKey = phoneSearchKey(q);
    const phoneMatchIds =
      phoneKey.length >= 6
        ? (
            await db.$queryRaw<{ id: string }[]>`
              SELECT id FROM "Order"
              WHERE right(regexp_replace(COALESCE("recipientPhone", ''), '[^0-9]', '', 'g'), ${phoneKey.length}) = ${phoneKey}
                 OR right(regexp_replace(COALESCE("senderPhone", ''), '[^0-9]', '', 'g'), ${phoneKey.length}) = ${phoneKey}
              LIMIT 100
            `
          ).map((row) => row.id)
        : [];

    const results = await db.order.findMany({
      where: {
        OR: [
          { orderNumber: { contains: q } },
          { recipientName: { contains: q, mode: "insensitive" } },
          { senderName: { contains: q, mode: "insensitive" } },
          ...(phoneMatchIds.length > 0 ? [{ id: { in: phoneMatchIds } }] : []),
        ],
      },
      include: ORDER_LIST_INCLUDE,
      orderBy: [{ createdAt: "desc" }],
      take: 100,
    });
    return (
      <div className="flex flex-col gap-5">
        <SearchBar q={q} />
        <p className="text-sm text-muted">
          {results.length} result{results.length === 1 ? "" : "s"} for &ldquo;{q}&rdquo; ·{" "}
          <Link href="/ops" className="text-brand hover:underline">
            Clear search
          </Link>
        </p>
        <OrderList orders={results} emptyMessage="No orders match that search." />
      </div>
    );
  }

  const filter = typeof searchParams.status === "string" ? searchParams.status : "all";

  // Orders with no deadline at all (express checkout skips the delivery-date
  // picker entirely) don't belong to any particular day, so this bypasses
  // the day filter completely instead of only showing up under whichever
  // day they happened to be created — that's exactly how they went unseen.
  if (filter === "nodate") {
    const orders = await db.order.findMany({
      where: { deadlineAt: null, status: { in: ACTIVE_STATUSES } },
      include: ORDER_LIST_INCLUDE,
      orderBy: { createdAt: "asc" },
      take: 200,
    });
    return (
      <div className="flex flex-col gap-5">
        <SearchBar q={q} />
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">
            No delivery date chosen ({orders.length})
          </h2>
          <Link href="/ops" className="text-sm text-brand hover:underline">
            Back to today
          </Link>
        </div>
        <p className="text-sm text-muted -mt-3">
          Usually express checkout (Apple Pay, etc.) — call the customer to confirm a date, then use
          Reschedule delivery on the order.
        </p>
        <OrderList orders={orders} emptyMessage="Nothing waiting on a delivery date 🎉" />
      </div>
    );
  }

  // Orders we can't put on a route because we don't know where they are:
  // either nothing matched, or only the area did. Bypasses the day filter —
  // these need chasing with the customer before the delivery day, not on it.
  if (filter === "needspin") {
    const orders = await db.order.findMany({
      where: {
        status: { in: ACTIVE_STATUSES },
        OR: [
          { latitude: null },
          { locationPrecision: { notIn: ["PIN", "ROOFTOP", "RANGE_INTERPOLATED", "GEOMETRIC_CENTER"] } },
        ],
      },
      include: ORDER_LIST_INCLUDE,
      orderBy: [{ deadlineAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
      take: 200,
    });
    return (
      <div className="flex flex-col gap-5">
        <SearchBar q={q} />
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">
            Need a pin before they can be routed ({orders.length})
          </h2>
          <Link href="/ops" className="text-sm text-brand hover:underline">
            Back to today
          </Link>
        </div>
        <p className="text-sm text-muted -mt-3">
          We couldn&apos;t place these from the written address, or only matched the area. Open one
          and paste the customer&apos;s pin into Google Maps link.
        </p>
        <OrderList orders={orders} emptyMessage="Every active order is on the map 🎉" />
      </div>
    );
  }

  // Delivery date's calendar day (Dubai) has already passed while the order
  // is still active — a stale/failed delivery that needs re-dispatch, not
  // just the same-day "Overdue" chip a card already shows.
  if (filter === "pastdue") {
    const todayStart = startOfDay(new Date());
    const orders = await db.order.findMany({
      where: { deadlineAt: { lt: todayStart }, status: { in: ACTIVE_STATUSES } },
      include: ORDER_LIST_INCLUDE,
      orderBy: { deadlineAt: "asc" },
      take: 200,
    });
    return (
      <div className="flex flex-col gap-5">
        <SearchBar q={q} />
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">
            Past their delivery date ({orders.length})
          </h2>
          <Link href="/ops" className="text-sm text-brand hover:underline">
            Back to today
          </Link>
        </div>
        <p className="text-sm text-muted -mt-3">
          Delivery date has passed and the order still isn&apos;t delivered — resolve it or use
          Reschedule delivery to give it a new date.
        </p>
        <OrderList orders={orders} emptyMessage="Nothing overdue 🎉" />
      </div>
    );
  }

  const today = startOfDay(new Date());
  const selectedDate = fromDateParam(typeof searchParams.date === "string" ? searchParams.date : undefined);
  const dayStart = selectedDate;
  const dayEnd = addDays(selectedDate, 1);
  const slot = typeof searchParams.slot === "string" ? searchParams.slot : "";

  const dateWhere = {
    OR: [
      { deadlineAt: { gte: dayStart, lt: dayEnd } },
      { AND: [{ deadlineAt: null }, { createdAt: { gte: dayStart, lt: dayEnd } }] },
    ],
  };

  let statusWhere: Record<string, unknown> = {};
  if (filter === "active") {
    statusWhere = { status: { in: ACTIVE_STATUSES } };
  } else if (filter === "not_delivered") {
    statusWhere = { status: { not: "DELIVERED" } };
  } else if (filter !== "all") {
    statusWhere = { status: filter };
  }

  const slotWhere: Record<string, unknown> = slot ? { deliveryTimeSlot: slot } : {};

  const [dayOrders, orders] = await Promise.all([
    db.order.findMany({ where: dateWhere, select: { status: true } }),
    db.order.findMany({
      where: { AND: [dateWhere, statusWhere, slotWhere] },
      include: ORDER_LIST_INCLUDE,
      // Explicit nulls placement — Prisma's default for an unqualified "asc"
      // is not guaranteed to match Postgres's own NULLS LAST default, and an
      // order with no deadline jumping to the front of a time-sorted list is
      // exactly the "doesn't look sorted" symptom this was reported as.
      orderBy: [{ deadlineAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
      take: 200,
    }),
  ]);

  const counts: Record<string, number> = {};
  for (const o of dayOrders) counts[o.status] = (counts[o.status] ?? 0) + 1;

  return (
    <div className="flex flex-col gap-5">
      <SearchBar q={q} />

      <div className="flex flex-col gap-2">
        <DateNav selectedDate={selectedDate} today={today} basePath="/ops" />
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <DayStats counts={counts} total={dayOrders.length} />
          {/* Carries whichever day, status and slot are on screen, so this
              prints the run being looked at rather than a fixed "today". */}
          {dayOrders.length > 0 && (
            <Link
              href={`/print/day?date=${toDateParam(selectedDate)}${filter !== "all" ? `&status=${filter}` : ""}${slot ? `&slot=${encodeURIComponent(slot)}` : ""}`}
              target="_blank"
              className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-xs font-semibold text-foreground hover:border-brand transition-colors"
            >
              🖨️ Print all cards
            </Link>
          )}
        </div>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
        {FILTERS.map((f) => (
          <Link
            key={f.key}
            href={`/ops?date=${toDateParam(selectedDate)}&status=${f.key}${slot ? `&slot=${encodeURIComponent(slot)}` : ""}`}
            className={cn(
              "shrink-0 rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors",
              filter === f.key
                ? "bg-brand text-brand-ink border-brand"
                : "border-line text-muted hover:text-foreground"
            )}
          >
            {f.label}
          </Link>
        ))}
      </div>

      <TimeSlotFilter value={slot} />

      <OrderList orders={orders} emptyMessage="No orders on this day." />
    </div>
  );
}

function SearchBar({ q }: { q: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <form className="flex-1">
        <input
          type="search"
          name="q"
          defaultValue={q}
          placeholder="Search order #, name, or phone"
          className="w-full rounded-xl border border-line bg-surface px-4 py-2.5 text-sm placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
        />
      </form>
      <Link
        href="/ops/new"
        className="shrink-0 rounded-xl bg-brand text-brand-ink px-4 py-2.5 text-sm font-semibold shadow-sm hover:opacity-90 transition"
      >
        + New order
      </Link>
    </div>
  );
}

type OrderRow = Awaited<
  ReturnType<typeof db.order.findMany<{ include: typeof ORDER_LIST_INCLUDE }>>
>[number];

/**
 * Did this delivery make the window the customer picked?
 *
 * null for anything not delivered yet, and for a delivery nobody chose a
 * window for — those carry a noon default that was never promised to
 * anyone, so marking one "delayed" would be inventing a broken promise.
 * Same rule as the reliability report and the earnings ledger, from the
 * same function, so the badge here and the percentage there can never
 * disagree.
 */
function deliveryTiming(order: OrderRow) {
  if (order.status !== "DELIVERED") return null;
  const landed = order.statusEvents[0]?.createdAt;
  if (!landed) return null;
  const onTime = judgeOnTime(landed, order.deadlineAt, order.deliveryTimeSlot);
  if (onTime === null) return null;
  return { onTime, lateByMs: onTime ? 0 : landed.getTime() - order.deadlineAt!.getTime() };
}

/** "3h 10m", "45m", "2 days" — how far past the window it went. */
function lateness(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m late`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m late` : `${hours}h late`;
  }
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} late`;
}

function OrderList({ orders, emptyMessage }: { orders: OrderRow[]; emptyMessage: string }) {
  // Overdue and due-soon orders float to the top so ops never miss them.
  const sorted = [...orders].sort((a, b) => {
    const score = (o: OrderRow) => {
      const status = o.status as OrderStatus;
      if (isOverdue(o.deadlineAt, status)) return 0;
      if (isDueSoon(o.deadlineAt, status)) return 1;
      return 2;
    };
    return score(a) - score(b);
  });

  if (sorted.length === 0) {
    return (
      <div className="text-center py-16 text-muted">
        <p className="text-3xl mb-2">🌿</p>
        <p>{emptyMessage}</p>
      </div>
    );
  }

  return (
    <ul className="flex flex-col gap-2.5">
      {sorted.map((order) => {
        const status = order.status as OrderStatus;
        const overdue = isOverdue(order.deadlineAt, status);
        const dueSoon = isDueSoon(order.deadlineAt, status);
        const timing = deliveryTiming(order);
        return (
          <li key={order.id}>
            <Link
              href={`/ops/orders/${order.id}`}
              className={cn(
                "block rounded-xl border bg-surface px-4 py-3.5 hover:border-brand transition-colors",
                overdue ? "border-red-300" : "border-line"
              )}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-sm font-semibold text-foreground">
                      {order.orderNumber}
                    </span>
                    <span className="text-[11px] uppercase tracking-wide text-muted border border-line rounded px-1.5 py-0.5">
                      {order.source === "SHOPIFY" ? "Shopify" : "WhatsApp"}
                    </span>
                    {overdue && <span className="text-[11px] font-semibold text-red-600">Overdue</span>}
                    {!overdue && dueSoon && (
                      <span className="text-[11px] font-semibold text-amber-600">Due soon</span>
                    )}
                  </div>
                  <p className="text-sm text-foreground mt-1 truncate">{order.recipientName}</p>
                  {order.bouquetName && (
                    <p className="text-sm font-medium text-brand truncate">{order.bouquetName}</p>
                  )}
                  {order.deadlineAt && (
                    <p className={cn("text-xs mt-0.5 font-medium", overdue ? "text-red-600" : "text-muted")}>
                      {formatDeliveryWindow(order.deadlineAt, order.deliveryTimeSlot)}
                    </p>
                  )}
                  <p className="text-xs text-muted mt-0.5">
                    {order.florist ? `Florist: ${order.florist.name}` : "No florist yet"}
                    {order.driver ? ` · Driver: ${order.driver.name}` : ""}
                    {!order.driver && order.externalDriverName ? ` · Driver: ${order.externalDriverName}` : ""}
                  </p>
                </div>
                <div className="flex flex-col items-end gap-1.5 shrink-0">
                  {order.deliveryArea && (
                    <span
                      className={cn(
                        "text-[11px] font-semibold rounded-full px-2 py-0.5 whitespace-nowrap",
                        isFarEmirate(order.deliveryArea)
                          ? "bg-red-50 text-red-600 border border-red-200"
                          : "bg-background text-muted border border-line"
                      )}
                    >
                      {isFarEmirate(order.deliveryArea) && "🚗 "}
                      {order.deliveryArea}
                    </span>
                  )}
                  <StatusChip status={status} />
                  {timing && (
                    <span
                      className={cn(
                        "text-[11px] font-semibold rounded-full px-2 py-0.5 whitespace-nowrap border",
                        timing.onTime
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                          : "bg-red-50 text-red-600 border-red-200"
                      )}
                    >
                      {timing.onTime ? "On time" : lateness(timing.lateByMs)}
                    </span>
                  )}
                </div>
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
