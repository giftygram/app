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
 * How that total is *split* between stops is a separate question, and the
 * obvious answer is wrong. Charging each stop for its arriving leg made a
 * JVC order 300m from the shop cost 20 AED whenever the route happened to
 * come home through it, and 10 AED when it didn't — the same delivery, the
 * same work, double the price, decided by nothing but visiting order.
 *
 * So when `shopDistancesM` is given, the distance pay is split in proportion
 * to how far each delivery is from the shop. A JVC drop is cheap because it
 * is near, a Mirdif drop dear because it is far, whichever order they happen
 * to be driven in. The pool being split is unchanged, so the route total is
 * identical either way and the parts still sum to it exactly.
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
     * `legDistancesM`. Splits the distance pay by how far away each delivery
     * actually is rather than by where it landed in the driving order.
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
  const poolAed = round(totalDistanceM * perKmM);

  const weights = options.shopDistancesM;
  const weightTotal = weights?.reduce((a, b) => a + b, 0) ?? 0;
  // Fall back to the arriving leg when there is nothing to weigh by — no
  // shop distances, or every stop is at the shop's door.
  const shares =
    weights && weights.length === stopCount && weightTotal > 0
      ? weights.map((w) => (w / weightTotal) * poolAed)
      : legDistancesM.map((d) => d * perKmM);

  const rounded = shares.map(round);
  // Proportional shares don't land on whole fils. Put the difference on the
  // largest share, so the parts still add up to the route total exactly
  // rather than drifting a fil or two away from it.
  const drift = round(poolAed - rounded.reduce((a, b) => a + b, 0));
  if (drift !== 0 && rounded.length > 0) {
    const biggest = rounded.indexOf(Math.max(...rounded));
    rounded[biggest] = round(rounded[biggest] + drift);
  }

  const perStop: PayLine[] = legDistancesM.map((distanceM, i) => ({
    distanceM,
    distanceAed: rounded[i],
    orderAed: rates.perOrderAed,
    totalAed: round(rounded[i] + rates.perOrderAed),
  }));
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
