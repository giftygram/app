"use client";

import { useState, useTransition } from "react";
import type { CostOutcome } from "@/app/actions/cost";

export type CostView = {
  source: string;
  amountAed: number | null;
  netAed: number | null;
  courierName: string | null;
  driverName: string | null;
  distanceM: number;
  costSetBy: string | null;
  adjustments: { id: string; amountAed: number; reason: string; by: string | null; at: string }[];
};

const SOURCE_LABEL: Record<string, string> = {
  ROUTE: "Priced as part of a route",
  SOLO: "Priced from the rate card, delivered on its own",
  EXTERNAL: "Outside courier — agreed per delivery",
  SLIDER: "Slider — agreed per delivery",
  UNKNOWN: "Nobody was recorded as carrying this",
};

/**
 * What this delivery cost, and the controls to put that right.
 *
 * Two different jobs behind one card. A negotiated delivery has no amount
 * until someone types one, so the card asks for it outright and says
 * plainly that the figure is missing — an unpriced delivery is the single
 * thing most worth chasing, because it is a cost the shop has incurred and
 * cannot see.
 *
 * A delivery that is already priced can still be wrong, and then the
 * original figure is kept and a correction is appended beneath it with a
 * reason. That is deliberately more work than editing a number: what a
 * driver was told they would earn has to stay readable afterwards, or
 * nobody can explain why a month's total moved.
 */
export function DeliveryCostCard({
  orderId,
  cost,
  action,
  canEdit,
}: {
  orderId: string;
  cost: CostView;
  action: (orderId: string, formData: FormData) => Promise<CostOutcome>;
  canEdit: boolean;
}) {
  const unpriced = cost.amountAed === null;
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const send = (formData: FormData) => {
    setError(null);
    startTransition(async () => {
      const outcome = await action(orderId, formData);
      if (outcome.ok) setOpen(false);
      else setError(outcome.error);
    });
  };

  const who = cost.driverName ?? cost.courierName ?? "nobody recorded";
  const km = (cost.distanceM / 1000).toFixed(1);

  return (
    <div
      className={
        "mb-3 rounded-xl border p-3.5 " +
        (unpriced ? "border-amber-300 bg-amber-50" : "border-line bg-background")
      }
    >
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-bold uppercase tracking-wide text-muted">
          What this delivery cost
        </p>
        <p
          className={
            "text-lg font-semibold " + (unpriced ? "text-amber-900" : "text-foreground")
          }
        >
          {unpriced ? "Not recorded" : `${Math.round(cost.netAed!)} AED`}
        </p>
      </div>

      <p className="mt-1 text-xs text-muted">
        {who} · {SOURCE_LABEL[cost.source] ?? cost.source}
        {cost.distanceM > 0 && ` · ${km} km`}
      </p>

      {unpriced ? (
        <p className="mt-1.5 text-xs font-medium text-amber-900">
          This delivery happened and the shop owes for it, but no amount has been entered — so it
          is missing from every total.
        </p>
      ) : (
        <>
          {cost.adjustments.length > 0 && (
            <div className="mt-2 flex flex-col gap-1 border-t border-line pt-2">
              <p className="text-xs text-muted">
                {Math.round(cost.amountAed!)} AED originally
                {cost.costSetBy && `, entered by ${cost.costSetBy}`}
              </p>
              {cost.adjustments.map((a) => (
                <p key={a.id} className="text-xs text-muted">
                  <span className="font-semibold text-foreground">
                    {a.amountAed > 0 ? "+" : ""}
                    {a.amountAed} AED
                  </span>{" "}
                  — {a.reason}
                  <span className="text-muted">
                    {" "}
                    ({a.by ?? "unknown"}, {a.at})
                  </span>
                </p>
              ))}
            </div>
          )}
          {cost.adjustments.length === 0 && cost.costSetBy && (
            <p className="mt-1 text-xs text-muted">Entered by {cost.costSetBy}</p>
          )}
        </>
      )}

      {!canEdit ? null : open ? (
        <form action={send} className="mt-3 flex flex-col gap-2">
          <label className="text-xs font-medium text-muted" htmlFor={`amt-${orderId}`}>
            {unpriced ? "What was agreed for this delivery?" : "What should it be?"}
          </label>
          <input
            id={`amt-${orderId}`}
            name="amountAed"
            type="number"
            step="0.01"
            min="0"
            inputMode="decimal"
            required
            defaultValue={unpriced ? "" : String(cost.netAed ?? "")}
            className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-sm text-foreground"
          />
          {!unpriced && (
            <>
              <label className="text-xs font-medium text-muted" htmlFor={`why-${orderId}`}>
                Why it&apos;s changing — this is kept on the record
              </label>
              <input
                id={`why-${orderId}`}
                name="reason"
                required
                placeholder="Three attempts, customer not answering"
                className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-sm text-foreground"
              />
            </>
          )}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={pending}
              className="flex-1 rounded-xl bg-brand py-2.5 text-sm font-semibold text-brand-ink transition hover:opacity-90 disabled:opacity-60"
            >
              {pending ? "Saving…" : unpriced ? "Record it" : "Post the correction"}
            </button>
            <button
              type="button"
              onClick={() => { setOpen(false); setError(null); }}
              disabled={pending}
              className="rounded-xl border border-line px-3 py-2.5 text-sm font-semibold text-foreground"
            >
              Cancel
            </button>
          </div>
          {error && <p className="text-xs font-semibold text-red-700">{error}</p>}
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={
            "mt-2.5 w-full rounded-xl py-2.5 text-sm font-semibold transition-colors " +
            (unpriced
              ? "bg-amber-900 text-white hover:opacity-90"
              : "border border-line text-foreground hover:border-brand")
          }
        >
          {unpriced ? "Record what it cost" : "Correct this amount"}
        </button>
      )}
    </div>
  );
}
