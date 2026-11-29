"use client";

import { useMemo, useState, useTransition } from "react";
import { formatAed } from "@/lib/driverPay";
import { cn } from "@/lib/cn";

export type BuildableOrder = {
  id: string;
  orderNumber: string;
  recipientName: string;
  area: string | null;
  address: string;
  slot: string | null;
  soloDistanceM: number | null;
  soloPayAed: number | null;
  /** Position of this order's window in the day, for sorting. */
  slotRank: number;
};

/**
 * Picking the orders that go out together.
 *
 * Grouped by area because that is how the decision is actually made — "the
 * Mirdif ones" — and because mixing emirates is the one mistake that wrecks
 * a route: a single Abu Dhabi stop dropped into a Dubai run adds well over
 * 100km each way. Far stops are therefore flagged rather than hidden, since
 * sometimes one genuinely is the job.
 *
 * The running total is the sum of each order priced *alone*. The real route
 * price is lower, because grouped stops are paid along the chain at the
 * lower rate — so this is deliberately labelled as what it is, rather than
 * being passed off as the route total before Google has ordered the stops.
 */
export function RouteBuilder({
  orders,
  date,
  action,
  farThresholdM,
  maxSlots,
}: {
  orders: BuildableOrder[];
  date: string;
  action: (formData: FormData) => void | Promise<void>;
  farThresholdM: number;
  maxSlots: number;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, startTransition] = useTransition();

  // Grouped by delivery window, then by area inside it. The window comes
  // first because it is the hard constraint: two of them in a run is the
  // limit, and mixing three guarantees one is served late.
  const groups = useMemo(() => {
    const bySlot = new Map<string, BuildableOrder[]>();
    for (const o of orders) {
      const key = o.slot ?? "No window chosen";
      bySlot.set(key, [...(bySlot.get(key) ?? []), o]);
    }
    return [...bySlot.entries()]
      .sort((a, b) => (a[1][0].slotRank ?? 99) - (b[1][0].slotRank ?? 99))
      .map(([slot, list]) => [
        slot,
        [...list].sort((a, b) => (a.area ?? "").localeCompare(b.area ?? "")),
      ] as const);
  }, [orders]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleArea = (list: BuildableOrder[]) =>
    setSelected((prev) => {
      const next = new Set(prev);
      const allOn = list.every((o) => next.has(o.id));
      list.forEach((o) => (allOn ? next.delete(o.id) : next.add(o.id)));
      return next;
    });

  const chosen = orders.filter((o) => selected.has(o.id));
  const soloSum = chosen.reduce((sum, o) => sum + (o.soloPayAed ?? 0), 0);
  const farChosen = chosen.filter(
    (o) => o.soloDistanceM !== null && o.soloDistanceM > farThresholdM
  );
  const chosenSlots = [...new Set(chosen.map((o) => o.slot ?? "No window chosen"))];
  const tooManySlots = chosenSlots.length > maxSlots;

  return (
    <form
      action={(formData) => {
        formData.set("date", date);
        chosen.forEach((o) => formData.append("orderId", o.id));
        startTransition(() => action(formData));
      }}
      className="flex flex-col gap-4"
    >
      {groups.map(([area, list]) => {
        const allOn = list.every((o) => selected.has(o.id));
        return (
          <div key={area} className="rounded-2xl border border-line bg-surface">
            <button
              type="button"
              onClick={() => toggleArea(list)}
              className="flex w-full items-center justify-between gap-3 border-b border-line px-4 py-2.5 text-left hover:bg-background/50"
            >
              <span className="text-sm font-semibold text-foreground">
                {area}{" "}
                <span className="font-normal text-muted">
                  ({list.length} {list.length === 1 ? "order" : "orders"}
                  {[...new Set(list.map((o) => o.area).filter(Boolean))].length > 0 &&
                    ` · ${[...new Set(list.map((o) => o.area).filter(Boolean))].slice(0, 3).join(", ")}`}
                  )
                </span>
              </span>
              <span className="shrink-0 text-xs font-semibold text-brand">
                {allOn ? "Clear" : "Select all"}
              </span>
            </button>
            <div className="flex flex-col">
              {list.map((o) => {
                const on = selected.has(o.id);
                const far = o.soloDistanceM !== null && o.soloDistanceM > farThresholdM;
                return (
                  <label
                    key={o.id}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 border-b border-line px-4 py-2.5 last:border-b-0",
                      on && "bg-brand-soft/40"
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => toggle(o.id)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand,#e4899a)]"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="font-mono text-sm font-semibold text-foreground">
                          {o.orderNumber}
                        </span>
                        {o.soloDistanceM !== null && (
                          <span className="shrink-0 text-xs text-muted">
                            {(o.soloDistanceM / 1000).toFixed(1)} km ·{" "}
                            {formatAed(o.soloPayAed ?? 0)} alone
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-xs text-muted">
                        {o.recipientName} — {o.address}
                      </span>
                      {o.slot && <span className="block text-xs text-muted">{o.slot}</span>}
                      {far && (
                        <span className="mt-0.5 block text-xs font-semibold text-amber-700">
                          ⚠ {(o.soloDistanceM! / 1000).toFixed(0)} km out — its own trip, not a stop
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}

      <div className="sticky bottom-3 rounded-2xl border border-line bg-surface p-4 shadow-lg">
        {tooManySlots && (
          <div className="mb-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2">
            <p className="text-xs font-semibold text-amber-900">
              ⚠ {chosenSlots.length} delivery windows selected — {chosenSlots.join(", ")}
            </p>
            <p className="mt-0.5 text-xs text-amber-900">
              One of them will be served late. Split the run, or tick below if this one genuinely
              works.
            </p>
            <label className="mt-1.5 flex items-center gap-2 text-xs font-medium text-amber-900">
              <input type="checkbox" name="allowManySlots" className="h-3.5 w-3.5" />
              Build it anyway
            </label>
          </div>
        )}
        {farChosen.length > 0 && (
          <p className="mb-2 text-xs font-semibold text-amber-700">
            ⚠ {farChosen.length} stop{farChosen.length === 1 ? " is" : "s are"} over{" "}
            {farThresholdM / 1000} km away. One far stop can add more driving than the whole rest of
            the run — consider sending those separately or via Slider.
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">
              {chosen.length} {chosen.length === 1 ? "order" : "orders"} selected
            </p>
            <p className="text-xs text-muted">
              {chosen.length === 0
                ? "Pick the orders that should go out together."
                : `${formatAed(soloSum)} if sent separately — the route will cost less.${
                    chosenSlots.length > 1 ? ` ${chosenSlots.length} windows, served in order.` : ""
                  }`}
            </p>
          </div>
          <button
            type="submit"
            disabled={chosen.length === 0 || pending}
            className="shrink-0 rounded-xl bg-brand px-4 py-2.5 text-sm font-semibold text-brand-ink transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {pending ? "Working out the route…" : "Build route"}
          </button>
        </div>
      </div>
    </form>
  );
}
