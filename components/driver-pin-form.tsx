"use client";

import { useState, useTransition } from "react";
import type { PinOutcome } from "@/app/actions/location";

/**
 * The driver correcting where a delivery is, from the doorstep.
 *
 * Two ways in, in the order they're actually useful. Standing at the door,
 * the phone's own position is both the most accurate thing available and the
 * one that needs no typing, so it leads. Pasting a pin the customer sent on
 * WhatsApp is the other half: it works from anywhere, including before
 * setting off, which is when a driver usually discovers the address is
 * "Dubai".
 *
 * Kept closed until asked for. Most deliveries have a perfectly good pin and
 * the last thing a driver holding a bouquet needs is another open form.
 */
export function DriverPinForm({
  orderId,
  action,
  hasPin,
  pinLabel,
}: {
  orderId: string;
  action: (orderId: string, formData: FormData) => Promise<PinOutcome>;
  hasPin: boolean;
  pinLabel: string | null;
}) {
  const [open, setOpen] = useState(!hasPin);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);

  const send = (formData: FormData) => {
    setError(null);
    startTransition(async () => {
      const outcome = await action(orderId, formData);
      if (outcome.ok) {
        setDone(outcome.label);
        setOpen(false);
      } else {
        setError(outcome.error);
      }
    });
  };

  const useMyLocation = () => {
    setError(null);
    if (!("geolocation" in navigator)) {
      setError("This phone can't share its location. Paste the customer's pin instead.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        const formData = new FormData();
        formData.set("latitude", String(pos.coords.latitude));
        formData.set("longitude", String(pos.coords.longitude));
        formData.set("accuracy", String(pos.coords.accuracy));
        send(formData);
      },
      (err) => {
        setLocating(false);
        setError(
          err.code === err.PERMISSION_DENIED
            ? "Location is blocked for this site. Allow it in your browser settings, or paste the customer's pin."
            : "Couldn't get a location fix. Try again outside, or paste the customer's pin."
        );
      },
      // A delivery address needs the real thing, not the cell-tower estimate.
      // 20 seconds is long for a form and short for a GPS lock behind a
      // building; maximumAge 0 because a fix from the last address is
      // precisely the wrong answer here.
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 0 }
    );
  };

  const busy = pending || locating;

  if (!open) {
    return (
      <div className="rounded-2xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="w-0 flex-1">
            <p className="text-sm font-semibold text-foreground">
              {done ? "Pin updated" : "Location"}
            </p>
            <p className="truncate text-xs text-muted">{done ?? pinLabel ?? "On the map"}</p>
          </div>
          <button
            type="button"
            onClick={() => { setDone(null); setOpen(true); }}
            className="shrink-0 rounded-xl border border-line px-3 py-2 text-xs font-semibold text-foreground hover:border-brand transition-colors"
          >
            Fix the pin
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-brand bg-surface p-4 flex flex-col gap-3">
      <div>
        <p className="text-sm font-semibold text-foreground">
          {hasPin ? "Fix this delivery's pin" : "This delivery has no pin"}
        </p>
        <p className="mt-0.5 text-xs text-muted">
          {hasPin
            ? "Only if the pin is wrong — what you save here is what the next driver gets."
            : "Nobody could place this address on the map. Setting it here means it's found next time, and the run can be priced properly."}
        </p>
      </div>

      <button
        type="button"
        onClick={useMyLocation}
        disabled={busy}
        className="w-full rounded-xl bg-brand py-3.5 text-sm font-semibold text-brand-ink transition hover:opacity-90 disabled:opacity-60"
      >
        {locating ? "Finding you…" : pending ? "Saving…" : "📍 I'm at the door — use my location"}
      </button>

      <form action={send} className="flex flex-col gap-2">
        <label htmlFor={`pin-${orderId}`} className="text-xs font-medium text-muted">
          Or paste the pin the customer sent you
        </label>
        <input
          id={`pin-${orderId}`}
          name="mapsLink"
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://maps.app.goo.gl/…"
          className="w-full rounded-xl border border-line bg-background px-3 py-2.5 text-sm text-foreground"
        />
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-xl border border-line py-2.5 text-sm font-semibold text-foreground transition-colors hover:border-brand disabled:opacity-60"
        >
          Save that pin
        </button>
      </form>

      {error && <p className="text-xs font-semibold text-red-700">{error}</p>}

      {hasPin && (
        <button
          type="button"
          onClick={() => setOpen(false)}
          disabled={busy}
          className="text-xs font-medium text-muted hover:text-foreground"
        >
          Leave it as it is
        </button>
      )}
    </div>
  );
}
