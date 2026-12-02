import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { requireOpsAccess } from "@/lib/auth";
import { StatusChip } from "@/components/status-chip";
import { formatAed } from "@/lib/driverPay";
import { formatHours, netAmountAed } from "@/lib/earnings";
import { startOfDay, addDays, formatDeliveryWindow, formatDubaiTime } from "@/lib/date";
import { normalizePhone, whatsappLink, driverDeliveryLinkMessage } from "@/lib/whatsapp";
import { type OrderStatus } from "@/lib/status";
import { SITE_URL } from "@/lib/site";
import { cn } from "@/lib/cn";

/**
 * One driver's day, as Operations sees it.
 *
 * Deliberately the same stops in the same order the driver has on their own
 * screen, so a phone call about "the third one" is about the same delivery
 * for both of them — but read-only, and with the things Operations needs
 * that a driver doesn't: how late each one is, and a way to reach them.
 */
export default async function OpsDriverDayPage(props: PageProps<"/ops/drivers/[id]">) {
  await requireOpsAccess();
  const { id } = await props.params;

  const today = startOfDay(new Date());
  const tomorrow = addDays(today, 1);

  const driver = await db.employee.findUnique({
    where: { id },
    select: {
      id: true, name: true, phone: true, role: true,
      driverOrders: {
        where: {
          OR: [
            { status: { in: ["ASSIGNED_DRIVER", "OUT_FOR_DELIVERY"] } },
            { status: { in: ["DELIVERED", "FAILED_DELIVERY"] }, updatedAt: { gte: today, lt: tomorrow } },
          ],
        },
        select: {
          id: true, orderNumber: true, recipientName: true, recipientPhone: true,
          deliveryAddress: true, deliveryArea: true, deadlineAt: true, deliveryTimeSlot: true,
          status: true, updatedAt: true, deliveryFailureReason: true,
          routeStop: { select: { position: true, payAed: true, routeId: true } },
        },
      },
      earnings: {
        where: { deliveredAt: { gte: today, lt: tomorrow } },
        select: {
          amountAed: true, distanceM: true, onTime: true,
          adjustments: { select: { amountAed: true } },
        },
      },
      statusEvents: {
        where: {
          toStatus: { in: ["OUT_FOR_DELIVERY", "DELIVERED"] },
          createdAt: { gte: today, lt: tomorrow },
        },
        select: { createdAt: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!driver || driver.role !== "DRIVER") notFound();

  // Route order where there is one, otherwise by when it's due.
  const orders = [...driver.driverOrders].sort((a, b) => {
    const ap = a.routeStop?.position;
    const bp = b.routeStop?.position;
    if (ap !== undefined && bp !== undefined) return ap - bp;
    if (ap !== undefined) return -1;
    if (bp !== undefined) return 1;
    return (a.deadlineAt?.getTime() ?? 0) - (b.deadlineAt?.getTime() ?? 0);
  });

  const outstanding = orders.filter(
    (o) => o.status === "ASSIGNED_DRIVER" || o.status === "OUT_FOR_DELIVERY"
  );
  const finished = orders.filter(
    (o) => o.status === "DELIVERED" || o.status === "FAILED_DELIVERY"
  );
  // netAmountAed folds in any correction and returns null for a delivery
  // nobody has costed, which only happens on a negotiated one — a team
  // driver's amount comes from the rate card. Skipped rather than counted
  // as zero so the figure never quietly understates what is owed.
  const earned = driver.earnings.reduce((s, e) => s + (netAmountAed(e) ?? 0), 0);
  const judged = driver.earnings.filter((e) => e.onTime !== null);
  const onTime = judged.filter((e) => e.onTime).length;
  const onRoadMs = driver.statusEvents.length
    ? driver.statusEvents[driver.statusEvents.length - 1].createdAt.getTime() -
      driver.statusEvents[0].createdAt.getTime()
    : 0;

  return (
    <div className="flex flex-col gap-5 pb-10">
      <div>
        <Link href="/ops/drivers" className="text-sm text-muted hover:text-foreground">
          ← All drivers
        </Link>
        <h2 className="mt-2 text-lg font-semibold text-foreground">{driver.name}</h2>
        {driver.phone && (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <a
              href={`tel:+${normalizePhone(driver.phone)}`}
              className="text-sm font-medium text-brand hover:underline"
            >
              📞 {driver.phone}
            </a>
            <a
              href={whatsappLink(driver.phone, "Hello, checking in on today's deliveries.")}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-line px-2.5 py-1 text-xs font-semibold text-foreground hover:border-brand"
            >
              💬 WhatsApp
            </a>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Delivered today" value={`${finished.filter((o) => o.status === "DELIVERED").length}`} />
          <Stat label="Still out" value={`${outstanding.length}`} />
          <Stat label="Earned today" value={formatAed(earned)} />
          <Stat
            label="On time"
            value={judged.length ? `${Math.round((onTime / judged.length) * 100)}%` : "—"}
          />
        </div>
        {onRoadMs > 0 && (
          <p className="mt-2 border-t border-line pt-2 text-xs text-muted">
            On the road {formatHours(onRoadMs)} — first pickup to last drop.
          </p>
        )}
      </div>

      {outstanding.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">
            Still to deliver ({outstanding.length})
          </h3>
          {outstanding.map((o) => (
            <OrderRow key={o.id} order={o} />
          ))}
        </section>
      )}

      {finished.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">
            Done today ({finished.length})
          </h3>
          {finished.map((o) => (
            <OrderRow key={o.id} order={o} done />
          ))}
        </section>
      )}

      {orders.length === 0 && (
        <p className="py-8 text-center text-sm text-muted">
          Nothing assigned to {driver.name} today.
        </p>
      )}

      {outstanding.some((o) => o.routeStop) && (
        <Link
          href={`/ops/routes/${outstanding.find((o) => o.routeStop)!.routeStop!.routeId}`}
          className="text-sm font-medium text-brand hover:underline"
        >
          Open the route they&apos;re on →
        </Link>
      )}
    </div>
  );
}

function OrderRow({
  order,
  done = false,
}: {
  order: {
    id: string; orderNumber: string; recipientName: string; recipientPhone: string;
    deliveryAddress: string; deliveryArea: string | null; deadlineAt: Date | null;
    deliveryTimeSlot: string | null; status: string; updatedAt: Date;
    deliveryFailureReason: string | null;
    routeStop: { position: number; payAed: number; routeId: string } | null;
  };
  done?: boolean;
}) {
  const late = !done && order.deadlineAt && order.deadlineAt < new Date();
  const deliverLink = `${SITE_URL}/deliver/${order.id}`;

  return (
    <div
      className={cn(
        "rounded-xl border bg-surface px-4 py-3",
        late ? "border-red-300" : "border-line",
        done && "bg-surface/60"
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">
            {order.routeStop && <span className="text-muted">{order.routeStop.position + 1}. </span>}
            <Link href={`/ops/orders/${order.id}`} className="font-mono hover:underline">
              {order.orderNumber}
            </Link>
          </p>
          <p className="truncate text-xs text-muted">
            {order.recipientName} — {order.deliveryArea ?? order.deliveryAddress}
          </p>
          {order.deadlineAt && (
            <p className={cn("text-xs", late ? "font-semibold text-red-600" : "text-muted")}>
              {late ? "Past its window — was due " : "Due "}
              {formatDeliveryWindow(order.deadlineAt, order.deliveryTimeSlot)}
            </p>
          )}
          {done && order.status === "DELIVERED" && (
            <p className="text-xs text-muted">Delivered {formatDubaiTime(order.updatedAt)}</p>
          )}
          {order.deliveryFailureReason && (
            <p className="text-xs font-medium text-orange-700">{order.deliveryFailureReason}</p>
          )}
        </div>
        <div className="shrink-0 text-right">
          <StatusChip status={order.status as OrderStatus} />
          {order.routeStop && (
            <p className="mt-1 text-xs text-muted">{formatAed(order.routeStop.payAed)}</p>
          )}
        </div>
      </div>
      {!done && (
        <div className="mt-2 flex flex-wrap gap-2">
          <a
            href={`tel:+${normalizePhone(order.recipientPhone)}`}
            className="rounded-lg border border-line px-2.5 py-1 text-xs font-semibold text-foreground hover:border-brand"
          >
            📞 Customer
          </a>
          <a
            href={whatsappLink(order.recipientPhone, driverDeliveryLinkMessage(deliverLink))}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg border border-line px-2.5 py-1 text-xs font-semibold text-foreground hover:border-brand"
          >
            💬 WhatsApp
          </a>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-muted">{label}</p>
      <p className="text-base font-semibold text-foreground">{value}</p>
    </div>
  );
}
