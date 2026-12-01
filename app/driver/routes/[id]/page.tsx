import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { paidDistanceM, formatAed, DRIVER_RATES } from "@/lib/driverPay";
import { formatDeliveryWindow } from "@/lib/date";
import { StatusChip } from "@/components/status-chip";
import { normalizePhone } from "@/lib/whatsapp";
import { type OrderStatus } from "@/lib/status";
import { cn } from "@/lib/cn";

/**
 * The driver's own view of a run.
 *
 * Stops in the order they should be driven, what each one pays, and what the
 * whole run is worth — the same figures Operations sees, from the same
 * calculation, so nothing is a surprise at the end of the week. Deliveries
 * already done drop to the bottom so the next one is always at the top.
 */
export default async function DriverRoutePage(props: PageProps<"/driver/routes/[id]">) {
  const session = await requireRole("DRIVER");
  const { id } = await props.params;

  const route = await db.route.findUnique({
    where: { id },
    include: {
      stops: {
        orderBy: { position: "asc" },
        include: {
          order: {
            select: {
              id: true, orderNumber: true, recipientName: true, recipientPhone: true,
              deliveryAddress: true, deliveryArea: true, deadlineAt: true,
              deliveryTimeSlot: true, status: true, latitude: true, longitude: true,
            },
          },
        },
      },
    },
  });
  if (!route) notFound();
  if (route.driverId !== session.employeeId) redirect("/driver");

  // The rate card as it stood when this route was built, so a stop's paid
  // distance reads back the same months later even if the rates have moved.
  const rates = { ...DRIVER_RATES, ...(route.rateSnapshot as Partial<typeof DRIVER_RATES>) };
  const done = route.stops.filter((s) => s.order.status === "DELIVERED");
  const remaining = route.stops.filter((s) => s.order.status !== "DELIVERED");
  const earned = done.reduce((sum, s) => sum + s.payAed, 0);
  const km = route.totalDistanceM / 1000;


  return (
    <div className="flex flex-col gap-5">
      <Link href="/driver" className="text-sm text-muted hover:text-foreground">
        ← Back to my deliveries
      </Link>

      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-xs font-bold uppercase tracking-wide text-muted">This run pays</p>
          <p className="text-2xl font-semibold text-foreground">{formatAed(route.payTotalAed)}</p>
        </div>
        <p className="mt-1 text-sm text-muted">
          {route.stops.length} {route.stops.length === 1 ? "stop" : "stops"} · {km.toFixed(1)} km ·{" "}
          about {Math.round(route.durationS / 60)} min of driving
        </p>
        {done.length > 0 && (
          <div className="mt-3 border-t border-line pt-2.5">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-foreground">
                {done.length} of {route.stops.length} delivered
              </p>
              <p className="text-sm font-semibold text-emerald-700">
                {formatAed(earned)} earned so far
              </p>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-background">
              <div
                className="h-full rounded-full bg-emerald-500"
                style={{ width: `${(done.length / route.stops.length) * 100}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {remaining.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">
            Next ({remaining.length})
          </h2>
          {remaining.map((stop, i) => (
            <StopCard key={stop.id} stop={stop} rates={rates} highlight={i === 0} />
          ))}
        </section>
      )}

      {done.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">Done</h2>
          {done.map((stop) => (
            <div
              key={stop.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface/60 px-4 py-2.5"
            >
              <span className="font-mono text-sm text-muted">{stop.order.orderNumber}</span>
              <span className="text-xs text-muted">{formatAed(stop.payAed)} ✓</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

function StopCard({
  stop,
  rates,
  highlight,
}: {
  rates: typeof DRIVER_RATES;
  stop: {
    position: number;
    payAed: number;
    legDistanceM: number;
    order: {
      id: string; orderNumber: string; recipientName: string; recipientPhone: string;
      deliveryAddress: string; deliveryArea: string | null; deadlineAt: Date | null;
      deliveryTimeSlot: string | null; status: string; latitude: number | null; longitude: number | null;
    };
  };
  highlight: boolean;
}) {
  const o = stop.order;
  return (
    <div
      className={cn(
        "rounded-2xl border bg-surface p-4",
        highlight ? "border-brand" : "border-line"
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-sm font-semibold text-foreground">
            <span className="text-muted">{stop.position + 1}. </span>
            {o.orderNumber}
          </p>
          <p className="mt-0.5 text-sm text-foreground">{o.recipientName}</p>
          <p className="text-xs text-muted">{o.deliveryAddress}</p>
          {o.deadlineAt && (
            <p className="mt-1 text-xs font-medium text-foreground">
              {formatDeliveryWindow(o.deadlineAt, o.deliveryTimeSlot)}
            </p>
          )}
        </div>
        <div className="shrink-0 text-right">
          <p className="text-base font-semibold text-foreground">{formatAed(stop.payAed)}</p>
          <StopDistance
            legM={stop.legDistanceM}
            paidM={paidDistanceM(stop.payAed, rates)}
            first={stop.position === 0}
          />
          <div className="mt-1">
            <StatusChip status={o.status as OrderStatus} />
          </div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {o.latitude !== null && (
          <a
            href={`https://www.google.com/maps/dir/?api=1&destination=${o.latitude},${o.longitude}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg bg-brand px-3 py-2 text-xs font-semibold text-brand-ink hover:opacity-90"
          >
            🧭 Navigate
          </a>
        )}
        <a
          href={`tel:+${normalizePhone(o.recipientPhone)}`}
          className="rounded-lg border border-line px-3 py-2 text-xs font-semibold text-foreground hover:border-brand"
        >
          📞 Call
        </a>
        <Link
          href={`/driver/orders/${o.id}`}
          className="rounded-lg border border-line px-3 py-2 text-xs font-semibold text-foreground hover:border-brand"
        >
          Open order
        </Link>
      </div>
    </div>
  );
}


/**
 * What this stop pays for, against what you actually drive to reach it.
 *
 * One number on a run that goes outward from the shop, which is nearly all
 * of them. Two when the route doubles back for a drop that costs less to
 * deliver on its own than the detour to reach it: a delivery is never worth
 * more than its own trip from the shop, so the extra isn't charged here.
 * Shown rather than hidden, because a figure that doesn't match the driving
 * is worth querying with Operations — the route is the wrong shape.
 */
function StopDistance({ legM, paidM, first }: { legM: number; paidM: number; first: boolean }) {
  const from = first ? " from the shop" : " from the last stop";
  if (legM - paidM <= 500) {
    return <p className="text-xs text-muted">{(legM / 1000).toFixed(1)} km{from}</p>;
  }
  return (
    <>
      <p className="text-xs text-muted">paid as {(paidM / 1000).toFixed(1)} km</p>
      <p className="text-xs text-amber-700">{(legM / 1000).toFixed(1)} km driven{from}</p>
    </>
  );
}
