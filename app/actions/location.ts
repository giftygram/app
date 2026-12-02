"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth";
import { parseMapLink } from "@/lib/mapsLink";
import { distanceFromShop } from "@/lib/routing";

/**
 * Letting the driver fix where a delivery actually is.
 *
 * The driver is the only person in the chain who has ever stood at the door.
 * Eleven of today's orders can't be routed or priced because the address is
 * "Dubai" or "Pick up" and a lookup can only place them in the middle of an
 * emirate — and every one of those will be found, by hand, by a driver on a
 * phone call. Recording what they learn costs them one tap and means the
 * next delivery to that customer is already placed.
 *
 * Deliberately narrow: a driver may only touch an order that is theirs, and
 * may only move the pin. The written address is Operations' to change,
 * because it is what the customer told the shop and it belongs on the order
 * as given.
 */

export type PinOutcome = { ok: true; label: string } | { ok: false; error: string };

export async function setOrderPinAction(
  orderId: string,
  formData: FormData
): Promise<PinOutcome> {
  const session = await requireRole("DRIVER");

  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { id: true, driverId: true, deliveryArea: true },
  });
  if (!order) return { ok: false, error: "That order no longer exists." };
  if (order.driverId !== session.employeeId) {
    return { ok: false, error: "That delivery isn't yours." };
  }

  const link = String(formData.get("mapsLink") ?? "").trim();
  const lat = Number(formData.get("latitude"));
  const lng = Number(formData.get("longitude"));
  // The phone's own reading of where it is, to the metre it claims.
  const accuracy = Number(formData.get("accuracy"));

  let point: { latitude: number; longitude: number } | null = null;
  let source = "";
  let label = "";

  if (link) {
    const pin = await parseMapLink(link).catch(() => null);
    if (!pin) {
      return {
        ok: false,
        error: "Couldn't read a location out of that link. Open it in Maps, share it again, and paste the new link.",
      };
    }
    point = { latitude: pin.latitude, longitude: pin.longitude };
    source = "PIN";
    label = `Pin pasted by ${session.name}`;
  } else if (Number.isFinite(lat) && Number.isFinite(lng)) {
    // Sanity-check the handset. A phone with location switched off reports
    // 0,0 as readily as a real fix, and a 0,0 pin on an order is worse than
    // no pin: it looks placed, so nobody fixes it, and it prices every route
    // it joins as a trip to the Gulf of Guinea.
    if (Math.abs(lat) < 0.5 && Math.abs(lng) < 0.5) {
      return { ok: false, error: "Your phone didn't give a real location. Check location is switched on." };
    }
    if (lat < 22 || lat > 27 || lng < 50 || lng > 57) {
      return { ok: false, error: "That location isn't in the UAE — it looks like your phone guessed. Try again outside, or paste the customer's pin." };
    }
    point = { latitude: lat, longitude: lng };
    source = "DRIVER_GPS";
    label = Number.isFinite(accuracy)
      ? `${session.name} was here (±${Math.round(accuracy)} m)`
      : `${session.name} was here`;
  }

  if (!point) return { ok: false, error: "Nothing to save — use your location or paste a link." };

  // Road distance from the shop, which is what the delivery is priced
  // against. Best effort: a pin that can't be measured is still far better
  // than no pin, so a failed lookup leaves the old figure rather than
  // throwing the correction away.
  const soloDistanceM = await distanceFromShop(point).catch(() => null);

  await db.order.update({
    where: { id: orderId },
    data: {
      latitude: point.latitude,
      longitude: point.longitude,
      locationSource: source,
      // A human standing at the address, or one choosing a pin on a map, is
      // the most precise this ever gets — more so than a ROOFTOP geocode,
      // which is a guess about a building from a line of text.
      locationPrecision: "PIN",
      locationLabel: label,
      locationAt: new Date(),
      ...(soloDistanceM !== null ? { soloDistanceM } : {}),
    },
  });

  // Not written to the order's status timeline on purpose. toStatus is
  // typed as a status and is already carrying free-text notes it shouldn't;
  // adding "Radwan was here" to that list makes the audit log less usable,
  // not more. locationLabel and locationAt record who moved the pin and
  // when, on the order, in the fields that mean exactly that.

  revalidatePath(`/driver/orders/${orderId}`);
  revalidatePath("/driver");
  revalidatePath("/ops");
  revalidatePath(`/ops/orders/${orderId}`);
  revalidatePath("/ops/routes");

  return { ok: true, label };
}
