"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { fromDateParam } from "@/lib/date";
import { buildRoute } from "@/lib/routes";
import { logStatus } from "@/lib/statusLog";
import { shouldPromoteOnAttach, assertCanAttachCourier } from "@/lib/dispatchReady";

/**
 * Building a route and handing it to a driver.
 *
 * Operations-only throughout: this commits money. Service & sales can see
 * routes but not create or assign them.
 */

export async function buildRouteAction(formData: FormData) {
  await requireRole("OPERATIONS");

  const orderIds = formData.getAll("orderId").map(String).filter(Boolean);
  const dateParam = String(formData.get("date") ?? "") || undefined;
  const date = fromDateParam(dateParam);

  const outcome = await buildRoute(orderIds, date);
  if (!outcome.ok) throw new Error(outcome.error);

  revalidatePath("/ops/routes");
  // A selection spanning two windows becomes two routes, so there is no one
  // route to open — back to the day, where both are now listed.
  redirect(
    outcome.routeIds.length === 1
      ? `/ops/routes/${outcome.routeIds[0]}`
      : `/ops/routes${dateParam ? `?date=${dateParam}` : ""}`
  );
}

/**
 * Hands a whole route to one driver.
 *
 * Attaching a courier deliberately does not move an order that isn't ready
 * yet — the florist's screen is keyed on its status, and promoting early
 * would take it off their list before the bouquet exists. Orders already at
 * READY go straight to waiting-for-pickup, which is the same rule
 * assignDriverAction follows for a single order.
 */
export async function assignRouteAction(routeId: string, driverId: string) {
  const session = await requireRole("OPERATIONS");
  if (!driverId) throw new Error("Choose a driver.");

  const route = await db.route.findUniqueOrThrow({
    where: { id: routeId },
    include: { stops: { include: { order: true }, orderBy: { position: "asc" } } },
  });

  for (const stop of route.stops) assertCanAttachCourier(stop.order);

  await db.$transaction([
    db.order.updateMany({
      where: { id: { in: route.stops.map((s) => s.orderId) } },
      data: { driverId, externalDriverName: null, externalDriverPhone: null },
    }),
    db.route.update({
      where: { id: routeId },
      data: { driverId, status: "ASSIGNED", assignedAt: new Date() },
    }),
  ]);

  // Promote the ones that were only waiting on a courier, and log each so the
  // order's own timeline shows how it moved.
  for (const stop of route.stops) {
    if (!shouldPromoteOnAttach(stop.order)) continue;
    await db.order.update({ where: { id: stop.orderId }, data: { status: "ASSIGNED_DRIVER" } });
    await logStatus(stop.orderId, "READY", "ASSIGNED_DRIVER", session.employeeId);
  }

  revalidatePath("/ops");
  revalidatePath("/ops/routes");
  revalidatePath(`/ops/routes/${routeId}`);
  revalidatePath("/driver");
  for (const stop of route.stops) revalidatePath(`/ops/orders/${stop.orderId}`);
}

/**
 * Breaks a route up again.
 *
 * Only before it's been handed over — once a driver is carrying it, pulling
 * it apart underneath them would change what they were told they'd earn.
 */
export async function deleteRouteAction(routeId: string) {
  await requireRole("OPERATIONS");

  const route = await db.route.findUniqueOrThrow({ where: { id: routeId } });
  if (route.status !== "DRAFT") {
    throw new Error("This route is already with a driver. Unassign the orders instead.");
  }

  await db.route.delete({ where: { id: routeId } });

  revalidatePath("/ops/routes");
  redirect("/ops/routes");
}
