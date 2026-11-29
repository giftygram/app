-- Road distance from the shop to the delivery, so the driver's earning for
-- taking it alone can be shown before anyone is assigned.
ALTER TABLE "Order" ADD COLUMN "soloDistanceM" INTEGER;
