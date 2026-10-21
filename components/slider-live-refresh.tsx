"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

/**
 * Keeps Slider-linked orders fresh while someone is actually looking at the
 * screen.
 *
 * The cron is the safety net — it catches deliveries that finish while nobody
 * is at a screen, so the customer's "delivered" email still goes out. This is
 * what keeps the board live in between.
 *
 * It posts to a route handler, not a Server Action, on purpose: actions run
 * one at a time per tab, so as an action this sat in front of every save the
 * person made. A plain fetch shares no queue with anything they're doing.
 * The server skips orders it checked seconds ago, so several people with the
 * board open don't multiply into a burst of calls for the same order.
 *
 * Renders nothing.
 */
// Longer than it used to be (20s) because the refresh no longer blocks
// anything, so there's nothing to win by being twitchy — and in-motion
// orders are usually none at all, which makes most ticks a no-op.
const INTERVAL_MS = 30_000;

/** Never let one tick hang around — the next one is 30s away regardless. */
const REQUEST_TIMEOUT_MS = 15_000;

export function SliderLiveRefresh() {
  const router = useRouter();
  // A slow sync must not overlap with the next tick.
  const running = useRef(false);

  useEffect(() => {
    let cancelled = false;

    async function tick() {
      // A backgrounded tab shouldn't poll — phones leave the ops board open
      // all day.
      if (running.current || document.visibilityState !== "visible") return;
      running.current = true;
      try {
        const res = await fetch("/api/slider/refresh", {
          method: "POST",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return;
        const { changed } = (await res.json()) as { changed: boolean };
        if (changed && !cancelled) router.refresh();
      } catch {
        // Not worth putting an error in Operations' face: the cron is still
        // running and the next tick tries again.
      } finally {
        running.current = false;
      }
    }

    tick();
    const interval = setInterval(tick, INTERVAL_MS);
    // Coming back to the tab should show the truth immediately.
    document.addEventListener("visibilitychange", tick);

    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [router]);

  return null;
}
