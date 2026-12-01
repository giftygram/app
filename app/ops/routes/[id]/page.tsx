import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { requireOpsAccess } from "@/lib/auth";
import { isFullOperations } from "@/lib/roles";
import { assignRouteAction, deleteRouteAction } from "@/app/actions/routes";
import { AssignSelect } from "@/components/assign-select";
import { ConfirmSubmit } from "@/components/confirm-submit";
import { StatusChip } from "@/components/status-chip";
import { paidDistanceM, formatAed } from "@/lib/driverPay";
import { formatDeliveryWindow } from "@/lib/date";
import { type OrderStatus } from "@/lib/status";

export default async function RouteDetailPage(props: PageProps<"/ops/routes/[id]">) {
  const session = await requireOpsAccess();
  const fullOps = isFullOperations(session.role);
  const { id } = await props.params;

  const route = await db.route.findUnique({
    where: { id },
    include: {
      driver: true,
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

  const drivers = await db.employee.findMany({
    where: { role: "DRIVER", active: true },
    orderBy: { name: "asc" },
  });

  const rates = route.rateSnapshot as { perOrderAed: number; perKmRouteAed: number; perKmSoloAed: number };
  const perKm = route.stops.length > 1 ? rates.perKmRouteAed : rates.perKmSoloAed;
  const km = route.totalDistanceM / 1000;
  const drivenKm = (route.totalDistanceM + route.returnDistanceM) / 1000;
  const mins = Math.round(route.durationS / 60);
  const distanceAed = route.stops.reduce((sum, s) => sum + (s.payAed - rates.perOrderAed), 0);
  // What each stop is actually paid for, against what the van drove to reach
  // it. They only differ where the route doubled back past a delivery worth
  // less than the detour — which is Operations' signal that the run is the
  // wrong shape, not the driver's problem and not the customer's.
  const paidKm = route.stops.reduce((sum, s) => sum + paidDistanceM(s.payAed, rates), 0) / 1000;
  const detourKm = Math.max(0, km - paidKm);

  return (
    <div className="flex flex-col gap-6 pb-10">
      <div>
        <Link href="/ops/routes" className="text-sm text-muted hover:text-foreground">
          ← Back to routes
        </Link>
        <div className="mt-2 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-foreground">
              {route.stops.length} {route.stops.length === 1 ? "delivery" : "deliveries"}
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {paidKm.toFixed(1)} km paid · {mins} min · {drivenKm.toFixed(1)} km driven including
              the way back
            </p>
            {detourKm > 1 && (
              <p className="mt-1 text-xs font-semibold text-amber-700">
                {detourKm.toFixed(1)} km of this run doubles back past a delivery worth less than
                the detour, so it isn&apos;t charged to any drop. Splitting it would cost the same
                and arrive sooner.
              </p>
            )}
          </div>
          <span className="shrink-0 rounded-full border border-line px-2.5 py-1 text-xs font-semibold text-muted">
            {route.status === "ASSIGNED" ? "Assigned" : "Draft"}
          </span>
        </div>
      </div>

      <section className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-xs font-bold uppercase tracking-wide text-muted">Driver earns</p>
          <p className="text-2xl font-semibold text-foreground">{formatAed(route.payTotalAed)}</p>
        </div>
        <p className="mt-1 text-xs text-muted">
          {km.toFixed(1)} km × {perKm} AED = {distanceAed.toFixed(1)} AED, plus{" "}
          {route.stops.length} × {rates.perOrderAed} AED a drop ={" "}
          {route.stops.length * rates.perOrderAed} AED.
        </p>
        <p className="mt-1 text-xs text-muted">
          Each stop is paid for the drive that reaches it — the shop to the first stop, then stop
          to stop — so the stops add up to the {km.toFixed(1)} km chain. The drive back is unpaid.
        </p>
        <p className="mt-1 text-xs text-muted">
          Priced at the rates in force when this route was built, so later rate changes
          won&apos;t alter it.
        </p>
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-foreground">Stops, in driving order</h3>
        {route.stops.map((stop) => (
          <div key={stop.id} className="rounded-2xl border border-line bg-surface p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">
                  <span className="text-muted">{stop.position + 1}. </span>
                  <Link href={`/ops/orders/${stop.order.id}`} className="font-mono hover:underline">
                    {stop.order.orderNumber}
                  </Link>
                </p>
                <p className="mt-0.5 truncate text-sm text-foreground">
                  {stop.order.recipientName} — {stop.order.deliveryAddress}
                </p>
                <p className="text-xs text-muted">
                  {stop.order.deliveryArea ?? "—"}
                  {stop.order.deadlineAt &&
                    ` · ${formatDeliveryWindow(stop.order.deadlineAt, stop.order.deliveryTimeSlot)}`}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="text-sm font-semibold text-foreground">{formatAed(stop.payAed)}</p>
                <StopDistance
                  legM={stop.legDistanceM}
                  paidM={paidDistanceM(stop.payAed, rates)}
                  first={stop.position === 0}
                />
                <div className="mt-1">
                  <StatusChip status={stop.order.status as OrderStatus} />
                </div>
              </div>
            </div>
            {stop.order.latitude !== null && (
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${stop.order.latitude},${stop.order.longitude}`}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-block text-xs font-semibold text-brand hover:underline"
              >
                Navigate →
              </a>
            )}
          </div>
        ))}
      </section>

      {fullOps && (
        <section className="rounded-2xl border border-line bg-surface p-4 flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-foreground">
            {route.driver ? "Assigned driver" : "Hand the whole route to a driver"}
          </h3>
          {route.driver && (
            <p className="text-sm text-foreground">
              {route.driver.name}
              {route.assignedAt && (
                <span className="text-muted"> · assigned {route.assignedAt.toLocaleString()}</span>
              )}
            </p>
          )}
          <AssignSelect
            orderId={route.id}
            value={route.driverId}
            options={drivers}
            placeholder="Choose a driver"
            action={assignRouteAction}
          />
          <p className="text-xs text-muted">
            Every order on the route goes to them at once. Orders still with the florist stay
            there — they move to waiting-for-pickup as soon as they&apos;re ready.
          </p>

          {route.status === "DRAFT" && (
            <form action={deleteRouteAction.bind(null, route.id)} className="pt-1">
              <ConfirmSubmit
                confirmText="Break up this route?"
                confirmDetail="The orders go back to the list to be routed again. Nothing else changes."
                confirmLabel="Yes, break it up"
                className="text-xs font-medium text-muted hover:text-red-600"
              >
                Break up this route
              </ConfirmSubmit>
            </form>
          )}
        </section>
      )}
    </div>
  );
}


/**
 * What this stop is paid for, and what the van really drove to get here.
 *
 * Usually one number. Two only when the route doubled back for a delivery
 * that isn't worth the detour, and then it says so plainly rather than
 * quietly showing a figure the pay doesn't match.
 */
function StopDistance({ legM, paidM, first }: { legM: number; paidM: number; first: boolean }) {
  const from = first ? " from the shop" : " from the last stop";
  if (legM - paidM <= 500) {
    return <p className="text-xs text-muted">{(legM / 1000).toFixed(1)} km{from}</p>;
  }
  return (
    <>
      <p className="text-xs text-muted">paid as {(paidM / 1000).toFixed(1)} km</p>
      <p className="text-xs text-amber-700">
        {(legM / 1000).toFixed(1)} km driven{from}
      </p>
    </>
  );
}
