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
 * Each stop is paid for the drive that *arrives* at it: the first stop for
 * the run out from the shop, every stop after it for the hop from the one
 * before. 10 AED a drop plus 0.6 per km of that leg. The route total is
 * therefore the chain the van actually drives, and the parts sum to it
 * exactly because they are the parts.
 *
 * This failed once before, for a reason that no longer exists. Routes used
 * to loop back to the shop, which put the nearest stop *last* — so a JVC
 * order 300m away inherited a 17km leg from the far stop before it and cost
 * 20 AED instead of 10. Routes now run outward, shop to the nearest stop
 * and on to the furthest, so the short leg belongs to the near delivery
 * again (see lib/routing.ts).
 *
 * Paying each stop for its own distance from the shop instead was tried in
 * between and double-counts: on three stops 20, 24 and 31km out the van
 * drives one 37km chain, not 76km, so the shop would pay for distance
 * nobody drove.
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
    rates?: Rates;
  } = {}
): RoutePay {
  const rates = options.rates ?? DRIVER_RATES;
  const stopCount = legDistancesM.length;
  const perKmAed = stopCount <= 1 ? rates.perKmSoloAed : rates.perKmRouteAed;
  const perKmM = perKmAed / 1000;

  const totalDistanceM = legDistancesM.reduce((a, b) => a + b, 0);

  const perStop: PayLine[] = legDistancesM.map((distanceM) => {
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
