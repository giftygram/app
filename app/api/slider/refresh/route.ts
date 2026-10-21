import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { getSession } from "@/lib/auth";
import { isFullOperations } from "@/lib/roles";
import { isSliderConfigured } from "@/lib/slider";
import { liveSliderSyncWhere, syncAllSliderOrders } from "@/lib/sliderSync";
import { promoteDispatchReadyOrders } from "@/lib/dispatchReady";

/**
 * The ops board's live refresh.
 *
 * A route handler rather than a Server Action, and that is the whole point.
 * Next runs Server Actions one at a time per tab, so while this was an
 * action every save queued behind it — ordering a Slider rider, saving a
 * maps link, editing an order. Measured on the live shop, a refresh took up
 * to 19 seconds and a click made during one waited 18.6 seconds, while the
 * same page fetched directly came back in 270ms. As a plain fetch it shares
 * no queue with anything the person is actually doing.
 *
 * Scope is deliberately only orders still in motion; the two-day chase for a
 * delivery photo belongs to the cron (see liveSliderSyncWhere).
 */
export const dynamic = "force-dynamic";

/** Skip orders checked this recently — a little over one poll interval, so
 *  several open tabs settle into roughly one sync per interval between them,
 *  rather than each re-checking what another just did. */
const FRESH_FOR_MS = 25_000;

/** Hard ceiling on one pass, so a pile-up can't turn into a long request. */
const MAX_PER_PASS = 8;

export async function POST() {
  const session = await getSession();
  if (!session || !isFullOperations(session.role)) {
    return NextResponse.json({ changed: false }, { status: 401 });
  }
  if (!isSliderConfigured()) {
    return NextResponse.json({ changed: false });
  }

  const results = await syncAllSliderOrders({
    maxAgeMs: FRESH_FOR_MS,
    where: liveSliderSyncWhere(),
    limit: MAX_PER_PASS,
  });
  const promoted = await promoteDispatchReadyOrders();
  const changed = results.filter((result) => result.newStatus || result.photoSaved);

  if (changed.length === 0 && promoted.length === 0) {
    return NextResponse.json({ changed: false, checked: results.length });
  }

  revalidatePath("/ops");
  revalidatePath("/driver");
  for (const result of changed) {
    revalidatePath(`/ops/orders/${result.orderId}`);
    revalidatePath(`/deliver/${result.orderId}`);
  }
  for (const id of promoted) {
    revalidatePath(`/ops/orders/${id}`);
  }

  const orders = await db.order.findMany({
    where: { id: { in: [...changed.map((r) => r.orderId), ...promoted] } },
    select: { trackingToken: true },
  });
  for (const order of orders) {
    revalidatePath(`/track/${encodeURIComponent(order.trackingToken)}`);
  }

  return NextResponse.json({ changed: true, checked: results.length });
}
