import { priceSolo, DRIVER_RATES, formatAed } from "@/lib/driverPay";
import { cn } from "@/lib/cn";

/**
 * What this delivery pays, shown before anyone is assigned to it.
 *
 * Operations needs it to decide whether an order is worth sending on its own
 * or should wait to be grouped, and the driver needs to see what they're
 * being handed. Both see the same figure, from the same calculation — a
 * driver finding out the number only on payday is how disputes start.
 *
 * This is the price for taking the order *alone*. Grouped into a route it
 * pays less per order in distance but more in total, which is the whole
 * point of grouping; the route builder shows that figure instead.
 */
export function DeliveryEarning({
  soloDistanceM,
  className,
  compact = false,
}: {
  soloDistanceM: number | null;
  className?: string;
  compact?: boolean;
}) {
  if (soloDistanceM === null) {
    return compact ? null : (
      <p className={cn("text-xs text-muted", className)}>
        Earning unknown — this order isn&apos;t on the map yet.
      </p>
    );
  }

  const pay = priceSolo(soloDistanceM);
  const km = (soloDistanceM / 1000).toFixed(1);

  if (compact) {
    return (
      <span className={cn("text-xs font-semibold text-foreground", className)}>
        {formatAed(pay.totalAed)} · {km} km
      </span>
    );
  }

  return (
    <div className={cn("rounded-xl border border-line bg-surface px-3.5 py-3", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-bold uppercase tracking-wide text-muted">
          Driver earns, on its own
        </p>
        <p className="text-lg font-semibold text-foreground">{formatAed(pay.totalAed)}</p>
      </div>
      <p className="mt-1 text-xs text-muted">
        {km} km from the shop × {DRIVER_RATES.perKmSoloAed} AED ={" "}
        {pay.distanceAed.toFixed(1)} AED, plus {DRIVER_RATES.perOrderAed} AED for the drop.
      </p>
      <p className="mt-1 text-xs text-muted">
        Driving {(pay.drivenDistanceM / 1000).toFixed(0)} km there and back, so about{" "}
        {formatAed(pay.fuelAed)} of fuel — they keep{" "}
        <span className="font-semibold text-foreground">{formatAed(pay.netAed)}</span>.
      </p>
      <p className="mt-1.5 text-xs text-muted">
        Grouped onto a route this drops to {DRIVER_RATES.perKmRouteAed} AED/km, and the route total
        is what gets paid.
      </p>
    </div>
  );
}
