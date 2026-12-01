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
  /** How far the van actually drove to arrive at this stop. */
  drivenM: number;
  /** The distance this stop is paid for: the leg, held down to its own worth. */
  distanceM: number;
  /** Driving the route charged to this stop that its own worth won't carry. */
  unpaidM: number;
  distanceAed: number;
  orderAed: number;
  totalAed: number;
};

export type RoutePay = {
  stopCount: number;
  /** The chain the van drives between stops: every leg, added up. */
  totalDistanceM: number;
  /** The part of that chain the shop pays for, once each stop is held down. */
  paidDistanceM: number;
  /** Back-tracking the route drives that no single drop is worth. */
  unpaidDetourM: number;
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
 * *arrives* at that stop. Each stop is paid for that leg — the first for the
 * run out from the shop, every one after it for the hop from the one before.
 * 10 AED a drop plus 0.6 per km.
 *
 * ## No stop ever costs more than it would on its own
 *
 * `soloDistancesM` is each stop's own driving distance from the shop, in the
 * same order, and it is a ceiling on what that stop can be paid for. This is
 * the whole point of routing: putting a delivery on a run is supposed to make
 * it cheaper, so if the arithmetic ever makes it dearer, the arithmetic is
 * wrong and not the price.
 *
 * It is wrong for a specific, real reason. A leg belongs to two stops — it is
 * the drive *away from* one and *towards* the next — but only the second one
 * gets charged for it. That is fine while a route runs outward in a sweep,
 * because then each leg is a short hop and roughly the work that drop added.
 * The moment a route doubles back, it stops being fine: a real route sent a
 * van 33km out to Al Qusais and then 41km back to a JVC delivery 900 metres
 * from the shop, and this function charged all 41km to that delivery. It paid
 * 35 AED for a drop worth 11.
 *
 * Holding each stop down to its own distance from the shop fixes it at the
 * root, whatever shape the route is. Driving above that ceiling is the
 * route's, not the drop's: it is reported as `unpaidDetourM` so a badly
 * shaped route is visible as the planning mistake it is, rather than being
 * quietly billed to whichever delivery happened to come after the detour.
 *
 * Without `soloDistancesM` nothing is held down, which is only right when
 * there is nothing to hold down to — a single stop, or an estimate made
 * before the real distances are known.
 *
 * Paying every stop for its own distance from the shop *instead of* the leg
 * was tried once and double-counts: on three stops 20, 24 and 31km out the
 * van drives one 37km chain, not 76km, so the shop would pay for distance
 * nobody drove. The leg is the right measure; it just needs a ceiling.
 */
export function priceRun(
  legDistancesM: number[],
  options: {
    /**
     * Each stop's own driving distance from the shop, in visiting order. The
     * most that stop may be paid for. A null entry means we couldn't measure
     * it, so that stop is left uncapped rather than guessed at and underpaid.
     */
    soloDistancesM?: (number | null)[];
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

  const perStop: PayLine[] = legDistancesM.map((drivenM, i) => {
    const ceiling = options.soloDistancesM?.[i];
    const distanceM =
      ceiling !== null && ceiling !== undefined ? Math.min(drivenM, ceiling) : drivenM;
    const distanceAed = round(distanceM * perKmM);
    return {
      drivenM,
      distanceM,
      unpaidM: drivenM - distanceM,
      distanceAed,
      orderAed: rates.perOrderAed,
      totalAed: round(distanceAed + rates.perOrderAed),
    };
  });

  const returnDistanceM =
    options.returnDistanceM ?? (stopCount === 1 ? legDistancesM[0] : 0);
  const paidDistanceM = perStop.reduce((a, l) => a + l.distanceM, 0);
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
    paidDistanceM,
    unpaidDetourM: totalDistanceM - paidDistanceM,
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

/**
 * The distance a stop's pay was actually worked out from.
 *
 * A stop's pay is 10 AED plus its paid distance, so the distance comes back
 * out by subtracting the one and dividing by the other. Worth doing rather
 * than storing, because the paid distance only differs from the distance
 * driven on a route that doubled back, and a stored column would have to be
 * migrated onto the live database before the code that writes it could ship.
 *
 * Pass the route's own `rateSnapshot`, never today's rates, or an old route
 * built on a different rate card will read back a distance nobody drove.
 */
export function paidDistanceM(
  payAed: number,
  // Structural, not `Rates`: this is nearly always called with a route's
  // stored rateSnapshot, whose numbers are plain numbers and not the literal
  // types the live rate card is frozen to.
  rates: { perOrderAed: number; perKmRouteAed: number } = DRIVER_RATES
): number {
  return Math.max(0, Math.round(((payAed - rates.perOrderAed) / rates.perKmRouteAed) * 1000));
}

/** "36 AED" — for buttons and chips. */
export function formatAed(amount: number) {
  return `${Math.round(amount)} AED`;
}
