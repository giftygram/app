-- A ledger row per delivery: what the driver earned, recorded when it
-- happened, so later rate changes can never rewrite past pay.
CREATE TABLE "DeliveryEarning" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "amountAed" DOUBLE PRECISION NOT NULL,
    "distanceM" INTEGER NOT NULL,
    "rates" JSONB NOT NULL,
    "deliveredAt" TIMESTAMPTZ(3) NOT NULL,
    "onTime" BOOLEAN,

    CONSTRAINT "DeliveryEarning_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeliveryEarning_orderId_key" ON "DeliveryEarning"("orderId");
CREATE INDEX "DeliveryEarning_driverId_deliveredAt_idx" ON "DeliveryEarning"("driverId", "deliveredAt");

ALTER TABLE "DeliveryEarning" ADD CONSTRAINT "DeliveryEarning_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DeliveryEarning" ADD CONSTRAINT "DeliveryEarning_driverId_fkey"
    FOREIGN KEY ("driverId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
