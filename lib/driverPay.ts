/**
 * What a driver earns for a delivery.
 *
 * Two rates, because one order is not the same job as nine. On a route the
 * driver is paid for the chain — shop to the first stop, then stop to stop —
 * and the drive home is unpaid but short relative to the work. On a single
 * order that drive home is half the trip, so the per-km rate is higher to
 * cover it rather than the distance being doubled. That matches what the
 * shop already pays by hand: JVC to Mirdif is ~32km, which comes out at 36
 * AED against the 30-35 paid today.
 *
 * Distance is always the real driving distance from Google, never a straight
 * line — see lib/routing.ts.
 */

/**
 * Current rates. Snapshotted onto a route when it's created, so changing
 * these never rewrites what someone was already paid.
 */
export const DRIVER_RATES = {
  /** Flat, per delivery, on top of distance. */
  perOrderAed: 10,
  /** A route of two or more stops: paid along the chain, return unpaid. */
  perKmRouteAed: 0.6,
  /** A lone delivery: higher, because the unpaid drive back is half the trip. */
  perKmSoloAed: 0.8,
  /** Roughly 40 AED per 100km — only used to show the driver what they keep. */
  fuelCostPerKmAed: 0.4,
} as const;

export type Rates = typeof DRIVER_RATES;

export type PayLine = {
  /** Driving distance this line is paid for, in metres. */
  distanceM: number;
  distanceAed: number;
  orderAed: number;
  totalAed: number;
};

export type RoutePay = {
  stopCount: number;
  totalDistanceM: number;
  /** The rate actually applied — 0.8 for a lone delivery, 0.6 on a route. */
  perKmAed: number;
  distanceAed: number;
  orderAed: number;
  totalAed: number;
  /** Everything the driver drives, including the unpaid leg home. */
  drivenDistanceM: number;
  /** What the driver spends on fuel across all of it, and keeps after it. */
  fuelAed: number;
  netAed: number;
  /** One line per stop, in visiting order. These sum to the total exactly. */
  perStop: PayLine[];
};

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Prices a run.
 *
 * `legDistancesM` is one distance per stop, in visiting order: the drive that
 * *arrives* at that stop. Those set the route's total distance, and so the
 * total pay.
 *
 * What each *stop* is paid is a separate question, and two earlier answers
 * were wrong.
 *
 * Charging each stop for its arriving leg made a JVC order 300m from the
 * shop cost 20 AED whenever the route happened to come home through it and
 * 10 AED when it didn't — the same delivery, the same work, double the
 * price, decided by nothing but visiting order.
 *
 * Sharing out a pool of the chain distance fixed that but underpaid
 * everything: a 31km delivery came to 22 AED, because the pool was the
 * chain the van drove and three deliveries had to divide it. The driver
 * still took that order 31km across Dubai.
 *
 * So when `shopDistancesM` is given, each stop is simply paid for its own
 * distance from the shop: 10 AED plus 0.6 per km to that customer. A 31km
 * drop is 29 AED on a route of three or a route of nine, and a JVC drop is
 * 10 AED either way. The driver can check their own pay against a map, and
 * the route total is the sum of the deliveries rather than a figure that
 * moves with who else happens to be on the van.
 *
 * `legDistancesM` still sets `totalDistanceM` and the fuel estimate, which
 * are about the driving rather than the pay.
 */
export function priceRun(
  legDistancesM: number[],
  options: {
    /**
     * The unpaid drive back from the last stop. Not paid for, but the driver
     * burns fuel on it, so leaving it out would overstate what they keep. For
     * a lone delivery it defaults to the outbound distance, which is what the
     * drive home actually is.
     */
    returnDistanceM?: number;
    /**
     * Each stop's own road distance from the shop, in the same order as
     * `legDistancesM`. Pays each delivery for how far away it actually is,
     * rather than for where it landed in the driving order.
     */
    shopDistancesM?: number[];
    rates?: Rates;
  } = {}
): RoutePay {
  const rates = options.rates ?? DRIVER_RATES;
  const stopCount = legDistancesM.length;
  const perKmAed = stopCount <= 1 ? rates.perKmSoloAed : rates.perKmRouteAed;
  const perKmM = perKmAed / 1000;

  const totalDistanceM = legDistancesM.reduce((a, b) => a + b, 0);

  // The distance each stop is paid for: its own run out from the shop where
  // that is known, otherwise the leg that arrives at it.
  const shop = options.shopDistancesM;
  const paidDistancesM =
    shop && shop.length === stopCount && shop.some((d) => d > 0) ? shop : legDistancesM;

  const perStop: PayLine[] = paidDistancesM.map((distanceM) => {
    const distanceAed = round(distanceM * perKmM);
    return {
      distanceM,
      distanceAed,
      orderAed: rates.perOrderAed,
      totalAed: round(distanceAed + rates.perOrderAed),
    };
  });
  const returnDistanceM =
    options.returnDistanceM ?? (stopCount === 1 ? legDistancesM[0] : 0);
  // Summed from the lines rather than recomputed, so the figure the driver
  // sees per stop and the figure on the route can never disagree by a fil.
  const distanceAed = round(perStop.reduce((a, l) => a + l.distanceAed, 0));
  const orderAed = rates.perOrderAed * stopCount;
  const totalAed = round(distanceAed + orderAed);
  // Fuel is charged on everything the driver actually drives, paid or not.
  const drivenM = totalDistanceM + returnDistanceM;
  const fuelAed = round((drivenM / 1000) * rates.fuelCostPerKmAed);

  return {
    stopCount,
    totalDistanceM,
    drivenDistanceM: drivenM,
    perKmAed,
    distanceAed,
    orderAed,
    totalAed,
    fuelAed,
    netAed: round(totalAed - fuelAed),
    perStop,
  };
}

/** What one order pays if the driver takes it on its own. */
export function priceSolo(distanceM: number, rates: Rates = DRIVER_RATES): RoutePay {
  return priceRun([distanceM], { rates });
}

/** "36 AED" — for buttons and chips. */
export function formatAed(amount: number) {
  return `${Math.round(amount)} AED`;
}
