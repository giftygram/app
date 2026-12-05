import { isExactPrecision, isRoutablePrecision } from "@/lib/geocode";
import { cn } from "@/lib/cn";

/**
 * Says whether we actually know where this order goes.
 *
 * Deliberately shows the address Google matched, not just a tick. A lookup
 * that is confident and wrong is the dangerous case — "Villa 18, 25b Street"
 * exists in several places — and the only way anyone catches it is by reading
 * what was matched against what the customer wrote.
 */
export function LocationStatus({
  latitude,
  longitude,
  locationSource,
  locationPrecision,
  locationLabel,
}: {
  latitude: number | null;
  longitude: number | null;
  locationSource: string | null;
  locationPrecision: string | null;
  locationLabel: string | null;
}) {
  const placed = latitude !== null && longitude !== null;
  const routable = placed && isRoutablePrecision(locationPrecision);
  // A driver standing at the door is the best source there is, better than
  // any pasted pin and far better than a lookup. It needs saying separately:
  // treated as a plain geocode it read as "Found — exact building", which
  // credits Google for something a person actually went and confirmed, and
  // printed "Matched: Ali qaiser was here (±4 m)" underneath it.
  const fromDriver = locationSource === "DRIVER_GPS";
  const fromPin = locationSource === "PIN" || fromDriver;

  const tone = routable
    ? "border-emerald-200 bg-emerald-50 text-emerald-800"
    : "border-amber-300 bg-amber-50 text-amber-900";

  const exact = placed && isExactPrecision(locationPrecision);
  const headline = !placed
    ? "Not on the map yet"
    : fromDriver
      ? "Pin set at the door"
      : fromPin
        ? "Pin confirmed"
        : exact
          ? "Found — exact building"
          : routable
            ? "Found — street level"
            : "Only matched the emirate";

  const detail = !placed
    ? "We couldn't place this address. Ask the customer for their pin and paste it above."
    : fromDriver
      ? `${locationLabel ?? "A driver"} — set from the doorstep, so this is the real address.`
      : fromPin
        ? "Someone pasted this pin, so it's taken as correct."
        : exact
          ? "Matched to a building — check it looks right."
          : routable
            ? "Matched to the right street, not the exact door. Fine for routing; the driver has the address and phone for the last bit."
            : "Only matched the middle of the emirate, which could be 10km out. Ask the customer for their pin before this goes on a route.";

  return (
    <div className={cn("rounded-xl border px-3 py-2.5", tone)}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-bold uppercase tracking-wide">
          {routable ? "📍" : "⚠"} {headline}
        </p>
        {placed && (
          <span className="shrink-0 font-mono text-[10px] opacity-70">
            {latitude!.toFixed(5)}, {longitude!.toFixed(5)}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs">{detail}</p>
      {locationLabel && !fromPin && (
        <p className="mt-1 text-xs font-medium">Matched: {locationLabel}</p>
      )}
    </div>
  );
}
