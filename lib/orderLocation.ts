import { db } from "@/lib/db";
import { parseMapLink } from "@/lib/mapsLink";
import { geocodeAddress, isRoutablePrecision } from "@/lib/geocode";
import { distanceFromShop } from "@/lib/routing";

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

  // 2. A map link pasted into the address box by mistake — it happens, and
  //    the coordinates in it are better than anything a lookup would give.
  if (/https?:\/\/\S*(?:google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(order.deliveryAddress)) {
    try {
      const pin = await parseMapLink(order.deliveryAddress);
      if (pin) {
        await save(order.id, {
          latitude: pin.latitude,
          longitude: pin.longitude,
          locationSource: "PIN",
          locationPrecision: "PIN",
          locationLabel: "Pin found in the address field",
        });
        return { located: true, source: "PIN", precision: "PIN", routable: true, label: "Pin found in the address field" };
      }
    } catch {
      // Fall through to the lookup.
    }
  }

  // 3. The written address.
  const outcome = await geocodeAddress(order.deliveryAddress, order.deliveryArea);
  if (!outcome.ok) return { located: false, reason: outcome.reason };

  const { latitude, longitude, precision, label, partialMatch } = outcome.result;
  // Google flags a partial match whenever it couldn't use every part of the
  // address — and on these orders that is almost always the flat or office
  // number ("Office 1201 B", "202W"), which no map has and which a driver
  // doesn't need to find the building. Measured against real addresses, the
  // flag was set on every single one, including correct ROOFTOP matches on
  // the right tower, so treating it as disqualifying would have rejected the
  // good matches along with the bad.
  //
  // Precision is the honest signal instead: it already says whether Google
  // found a building or just the middle of an emirate. The flag is kept in
  // the label so Operations can see it when checking the match.
  const annotated = partialMatch ? `${label} (unit number not matched)` : label;

  await save(order.id, {
    latitude,
    longitude,
    locationSource: "GEOCODE",
    locationPrecision: precision,
    locationLabel: annotated,
  });

  return {
    located: true,
    source: "GEOCODE",
    precision,
    routable: isRoutablePrecision(precision),
    label: annotated,
  };
}

async function save(
  id: string,
  data: {
    latitude: number;
    longitude: number;
    locationSource: string;
    locationPrecision: string;
    locationLabel: string;
  }
) {
  await db.order.update({ where: { id }, data: { ...data, locationAt: new Date() } });

  // Measure the drive from the shop now, while we're already here. Only for
  // points good enough to pay against — measuring from the middle of an
  // emirate would produce a confident, wrong number on an earnings screen.
  if (!isRoutablePrecision(data.locationPrecision)) return;
  const distanceM = await distanceFromShop({ latitude: data.latitude, longitude: data.longitude });
  if (distanceM !== null) {
    await db.order.update({ where: { id }, data: { soloDistanceM: distanceM } });
  }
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
