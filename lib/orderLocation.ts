import { db } from "@/lib/db";
import { parseMapLink } from "@/lib/mapsLink";
import { geocodeAddress, isRoutablePrecision } from "@/lib/geocode";

/**
 * Works out where one order actually is, and records it.
 *
 * Order of preference is deliberate: a pasted map link beats a looked-up
 * address every time, because someone chose that pin on purpose — usually the
 * customer, over WhatsApp, after Operations asked for it. The lookup is the
 * fallback that stops us needing a pin on all ~70 orders a day.
 *
 * Never throws and never blocks the order being saved. An order that can't be
 * placed simply has no coordinates, which is exactly the state the route
 * builder needs to be able to show Operations.
 */
export type LocateOutcome =
  | { located: true; source: "PIN" | "GEOCODE"; precision: string; routable: boolean; label: string | null }
  | { located: false; reason: string };

type LocatableOrder = {
  id: string;
  mapsLink: string | null;
  deliveryAddress: string;
  deliveryArea: string | null;
};

export async function locateOrder(order: LocatableOrder): Promise<LocateOutcome> {
  // 1. A pin someone pasted.
  if (order.mapsLink?.trim()) {
    try {
      const pin = await parseMapLink(order.mapsLink);
      if (pin) {
        await save(order.id, {
          latitude: pin.latitude,
          longitude: pin.longitude,
          locationSource: "PIN",
          // The pin parser already distinguishes a shared place from a map
          // viewport; both are a deliberate human choice, so both route.
          locationPrecision: "PIN",
          locationLabel: `Pasted pin (${pin.source})`,
        });
        return { located: true, source: "PIN", precision: "PIN", routable: true, label: `Pasted pin (${pin.source})` };
      }
    } catch {
      // An unreadable link just means we fall through to the address.
    }
  }

  // 2. The written address.
  const outcome = await geocodeAddress(order.deliveryAddress, order.deliveryArea);
  if (!outcome.ok) return { located: false, reason: outcome.reason };

  const { latitude, longitude, precision, label, partialMatch } = outcome.result;
  // Google flags a partial match when it had to throw part of the address
  // away to find anything. Treated as not good enough to route, whatever
  // precision it claims.
  const effective = partialMatch ? "APPROXIMATE" : precision;

  await save(order.id, {
    latitude,
    longitude,
    locationSource: "GEOCODE",
    locationPrecision: effective,
    locationLabel: label,
  });

  return {
    located: true,
    source: "GEOCODE",
    precision: effective,
    routable: isRoutablePrecision(effective),
    label,
  };
}

function save(
  id: string,
  data: {
    latitude: number;
    longitude: number;
    locationSource: string;
    locationPrecision: string;
    locationLabel: string;
  }
) {
  return db.order.update({ where: { id }, data: { ...data, locationAt: new Date() } });
}

/**
 * Fire-and-forget version for the paths that create or edit an order.
 *
 * Locating an order means a network round trip to Google, and an order must
 * never fail to save — or make a person wait — because that was slow. The
 * route builder reads the result later; if it isn't there yet, the order
 * simply shows as not yet placed.
 */
export function locateOrderInBackground(order: LocatableOrder) {
  void locateOrder(order).catch(() => undefined);
}

/** Whether an order can be put on a route and paid for by distance. */
export function isRoutable(order: {
  latitude: number | null;
  longitude: number | null;
  locationPrecision: string | null;
}) {
  return order.latitude !== null && order.longitude !== null && isRoutablePrecision(order.locationPrecision);
}
