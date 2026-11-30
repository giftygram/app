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

/** A run the system is proposing, worked out in lib/routeSuggest. */
export type SuggestedRun = {
  key: string;
  orderIds: string[];
  areas: string[];
  slots: string[];
  estDistanceM: number;
  estPayAed: number;
  soloPayAed: number;
  farRun: boolean;
};

/**
 * Picking the orders that go out together.
 *
 * The list is grouped by *proposed run* — stops that are near each other and
 * share a window — and each group is one click to select. It used to group
 * by delivery window alone, which meant "Select all" on the 9–12 window
 * selected every order in that window across the whole country: Abu Dhabi,
 * Ajman and Al Ain in one run, three directions and 150km apart. The window
 * is a constraint, not a grouping.
 *
 * Each group shows what it would pay as a run against what the same orders
 * cost sent one at a time, so the saving is visible before anything is
 * built. Those are estimates from straight-line distance; the real figures
 * come from Google when the route is built, and are lower than the solo
 * column either way.
 */
export function RouteBuilder({
  orders,
  runs,
  date,
  action,
  farThresholdM,
  maxSlots,
}: {
  orders: BuildableOrder[];
  runs: SuggestedRun[];
  date: string;
  action: (formData: FormData) => void | Promise<void>;
  farThresholdM: number;
  maxSlots: number;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, startTransition] = useTransition();

  const byId = useMemo(() => new Map(orders.map((o) => [o.id, o])), [orders]);

  // Every candidate sits in exactly one proposed run, so the suggestions
  // double as the grouping for the list. Multi-stop runs first — those are
  // the ones with a saving to act on — then the stops that go alone.
  const groups = useMemo(() => {
    const built = runs.map((run) => ({
      run,
      list: run.orderIds
        .map((id) => byId.get(id))
        .filter((o): o is BuildableOrder => !!o)
        .sort((a, b) => a.slotRank - b.slotRank || (a.area ?? "").localeCompare(b.area ?? "")),
    }));
    return built.filter((g) => g.list.length > 0);
  }, [runs, byId]);

  const proposed = groups.filter((g) => g.list.length > 1);
  const alone = groups.filter((g) => g.list.length === 1);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Picking a proposed run replaces the selection rather than adding to it:
  // two runs at once is two different parts of the map, which is the mistake
  // this whole screen exists to prevent.
  const takeRun = (list: BuildableOrder[]) =>
    setSelected((prev) => {
      const allOn = list.length > 0 && list.every((o) => prev.has(o.id));
      return allOn ? new Set() : new Set(list.map((o) => o.id));
    });

  const chosen = orders.filter((o) => selected.has(o.id));
  const soloSum = chosen.reduce((sum, o) => sum + (o.soloPayAed ?? 0), 0);
  // A far stop is only a mistake when it's mixed into a run that is
  // otherwise local — that's the one that adds 100km each way for a single
  // delivery. A run where everything is far is a deliberate trip out there,
  // and warning about it would be telling Operations off for doing it right.
  const farChosen = chosen.filter(
    (o) => o.soloDistanceM !== null && o.soloDistanceM > farThresholdM
  );
  const farMixedIn = farChosen.length > 0 && farChosen.length < chosen.length;
  const chosenSlots = [...new Set(chosen.map((o) => o.slot ?? "No window chosen"))];
  const tooManySlots = chosenSlots.length > maxSlots;

  // Whether what's ticked matches a proposal, so a hand-picked mix can be
  // told apart from an accepted suggestion.
  const matchedRun = groups.find(
    (g) =>
      g.list.length === chosen.length &&
      chosen.length > 0 &&
      g.list.every((o) => selected.has(o.id))
  );

  const totalSaving = proposed.reduce((t, g) => t + (g.run.soloPayAed - g.run.estPayAed), 0);

  return (
    <form
      action={(formData) => {
        formData.set("date", date);
        chosen.forEach((o) => formData.append("orderId", o.id));
        startTransition(() => action(formData));
      }}
      className="flex flex-col gap-4"
    >
      {proposed.length > 0 && (
        <div className="rounded-2xl border border-brand/40 bg-brand-soft/30 px-4 py-3">
          <p className="text-sm font-semibold text-foreground">
            {proposed.length} run{proposed.length === 1 ? "" : "s"} suggested
          </p>
          <p className="mt-0.5 text-xs text-muted">
            Grouped by how close the stops are to each other, not just by window — so a run never
            crosses the country. Around {formatAed(totalSaving)} cheaper in total than sending these
            orders one at a time. Tap a run to select it, then adjust by hand if you need to.
          </p>
        </div>
      )}

      {proposed.map(({ run, list }) => {
        const allOn = list.every((o) => selected.has(o.id));
        const saving = run.soloPayAed - run.estPayAed;
        return (
          <div
            key={run.key}
            className={cn(
              "rounded-2xl border bg-surface",
              allOn ? "border-brand" : "border-line"
            )}
          >
            <button
              type="button"
              onClick={() => takeRun(list)}
              className="flex w-full items-start justify-between gap-3 border-b border-line px-4 py-3 text-left hover:bg-background/50"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-foreground">
                  {list.length} stops · {areaLabel(run.areas)}
                </span>
                <span className="mt-0.5 block text-xs text-muted">
                  {run.slots.join(" then ")} · about {Math.round(run.estDistanceM / 1000)} km
                </span>
                <span className="mt-0.5 block text-xs">
                  <span className="font-semibold text-emerald-700">
                    ~{formatAed(run.estPayAed)} as a run
                  </span>
                  <span className="text-muted">
                    {" "}
                    vs {formatAed(run.soloPayAed)} separately
                    {saving > 0 && ` — saves ~${formatAed(saving)}`}
                  </span>
                </span>
                {run.farRun && (
                  <span className="mt-0.5 block text-xs font-semibold text-amber-700">
                    ⚠ All stops over {farThresholdM / 1000} km out — this is a trip of its own
                  </span>
                )}
              </span>
              <span className="shrink-0 text-xs font-semibold text-brand">
                {allOn ? "Clear" : "Select run"}
              </span>
            </button>
            <div className="flex flex-col">
              {list.map((o) => (
                <OrderRow
                  key={o.id}
                  order={o}
                  on={selected.has(o.id)}
                  onToggle={() => toggle(o.id)}
                  farThresholdM={farThresholdM}
                  // The run heading already says the whole thing is far. Repeating
                  // "its own trip, not a stop" on every row reads as a warning
                  // against a run that is deliberately, correctly, all far stops.
                  quietAboutDistance={run.farRun}
                />
              ))}
            </div>
          </div>
        );
      })}

      {alone.length > 0 && (
        <div className="rounded-2xl border border-line bg-surface">
          <div className="border-b border-line px-4 py-2.5">
            <p className="text-sm font-semibold text-foreground">
              Better on their own ({alone.length})
            </p>
            <p className="mt-0.5 text-xs text-muted">
              Nothing else is going near these, so grouping them would cost more driving than it
              saves. Send each by itself, or tick to add one to a run anyway.
            </p>
          </div>
          <div className="flex flex-col">
            {alone.map(({ list }) => (
              <OrderRow
                key={list[0].id}
                order={list[0]}
                on={selected.has(list[0].id)}
                onToggle={() => toggle(list[0].id)}
                farThresholdM={farThresholdM}
              />
            ))}
          </div>
        </div>
      )}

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
        {farMixedIn && (
          <p className="mb-2 text-xs font-semibold text-amber-700">
            ⚠ {farChosen.length} of these {chosen.length} stops {farChosen.length === 1 ? "is" : "are"}{" "}
            over {farThresholdM / 1000} km out while the rest are local. One far stop can add more
            driving than the whole rest of the run — consider sending{" "}
            {farChosen.map((o) => o.orderNumber).join(", ")} separately or via Slider.
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">
              {chosen.length} {chosen.length === 1 ? "order" : "orders"} selected
            </p>
            <p className="text-xs text-muted">
              {chosen.length === 0
                ? "Pick a suggested run, or tick orders yourself."
                : matchedRun
                  ? `Suggested run · ~${formatAed(matchedRun.run.estPayAed)}, against ${formatAed(
                      soloSum
                    )} sent separately.`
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

function OrderRow({
  order: o,
  on,
  onToggle,
  farThresholdM,
  quietAboutDistance = false,
}: {
  order: BuildableOrder;
  on: boolean;
  onToggle: () => void;
  farThresholdM: number;
  quietAboutDistance?: boolean;
}) {
  const far =
    !quietAboutDistance && o.soloDistanceM !== null && o.soloDistanceM > farThresholdM;
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 border-b border-line px-4 py-2.5 last:border-b-0",
        on && "bg-brand-soft/40"
      )}
    >
      <input
        type="checkbox"
        checked={on}
        onChange={onToggle}
        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand,#e4899a)]"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <span className="font-mono text-sm font-semibold text-foreground">{o.orderNumber}</span>
          {o.soloDistanceM !== null && (
            <span className="shrink-0 text-xs text-muted">
              {(o.soloDistanceM / 1000).toFixed(1)} km · {formatAed(o.soloPayAed ?? 0)} alone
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
}

/**
 * Names the run by its areas.
 *
 * Area text is whatever the customer typed, so it runs from "Dubai" to a
 * pasted Google Maps URL. Long ones are cut and the rest counted, to keep a
 * run's heading readable.
 */
function areaLabel(areas: string[]) {
  const clean = areas
    .filter((a) => !a.includes("http"))
    .map((a) => (a.length > 24 ? `${a.slice(0, 24)}…` : a));
  if (clean.length === 0) return "no area given";
  const shown = clean.slice(0, 3).join(" · ");
  return clean.length > 3 ? `${shown} +${clean.length - 3}` : shown;
}
