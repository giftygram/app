-- Every delivery gets a cost row, whoever carried it.
--
-- DeliveryEarning required a team driver, so an order delivered by an
-- outside courier or by Slider could not have one at all — which is most of
-- them. driverId becomes optional, courierName carries the other case, and
-- amountAed becomes nullable because a negotiated delivery genuinely has no
-- amount until someone records it. Existing rows are untouched: they all
-- have a driver and an amount already.
ALTER TABLE "DeliveryEarning" ALTER COLUMN "driverId" DROP NOT NULL;
ALTER TABLE "DeliveryEarning" ALTER COLUMN "amountAed" DROP NOT NULL;
ALTER TABLE "DeliveryEarning" ADD COLUMN "courierName" TEXT;
ALTER TABLE "DeliveryEarning" ADD COLUMN "costSetById" TEXT;
ALTER TABLE "DeliveryEarning" ADD COLUMN "costSetAt" TIMESTAMPTZ(3);

CREATE INDEX "DeliveryEarning_courierName_deliveredAt_idx"
  ON "DeliveryEarning"("courierName", "deliveredAt");
CREATE INDEX "DeliveryEarning_deliveredAt_idx"
  ON "DeliveryEarning"("deliveredAt");

-- Corrections to a delivery's cost are appended, never applied in place, so
-- what someone was told they would be paid stays readable afterwards.
CREATE TABLE "DeliveryAdjustment" (
  "id"        TEXT NOT NULL,
  "earningId" TEXT NOT NULL,
  "amountAed" DOUBLE PRECISION NOT NULL,
  "reason"    TEXT NOT NULL,
  "byId"      TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeliveryAdjustment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DeliveryAdjustment_earningId_idx" ON "DeliveryAdjustment"("earningId");

ALTER TABLE "DeliveryAdjustment"
  ADD CONSTRAINT "DeliveryAdjustment_earningId_fkey"
  FOREIGN KEY ("earningId") REFERENCES "DeliveryEarning"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DeliveryAdjustment"
  ADD CONSTRAINT "DeliveryAdjustment_byId_fkey"
  FOREIGN KEY ("byId") REFERENCES "Employee"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
