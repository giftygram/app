-- Coordinates for each delivery, so orders can be routed and paid by real
-- distance. Purely additive: every column is nullable and nothing reads them
-- until an order has been located.
ALTER TABLE "Order" ADD COLUMN "latitude" DOUBLE PRECISION;
ALTER TABLE "Order" ADD COLUMN "longitude" DOUBLE PRECISION;
ALTER TABLE "Order" ADD COLUMN "locationSource" TEXT;
ALTER TABLE "Order" ADD COLUMN "locationPrecision" TEXT;
ALTER TABLE "Order" ADD COLUMN "locationLabel" TEXT;
ALTER TABLE "Order" ADD COLUMN "locationAt" TIMESTAMPTZ(3);

-- The route builder's main question is "which of today's orders still have no
-- usable point", so that lookup gets an index.
CREATE INDEX "Order_latitude_longitude_idx" ON "Order"("latitude", "longitude");
