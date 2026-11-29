-- A batch of deliveries one driver takes out together, with its stops in
-- visiting order and the pay worked out from real road distances.
CREATE TABLE "Route" (
    "id" TEXT NOT NULL,
    "date" TIMESTAMPTZ(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "driverId" TEXT,
    "totalDistanceM" INTEGER NOT NULL,
    "returnDistanceM" INTEGER NOT NULL DEFAULT 0,
    "durationS" INTEGER NOT NULL DEFAULT 0,
    "payTotalAed" DOUBLE PRECISION NOT NULL,
    "rateSnapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assignedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Route_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Route_date_idx" ON "Route"("date");
CREATE INDEX "Route_driverId_idx" ON "Route"("driverId");

ALTER TABLE "Route" ADD CONSTRAINT "Route_driverId_fkey"
    FOREIGN KEY ("driverId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "RouteStop" (
    "id" TEXT NOT NULL,
    "routeId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "legDistanceM" INTEGER NOT NULL,
    "payAed" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "RouteStop_pkey" PRIMARY KEY ("id")
);

-- One order can sit on at most one route, so it can never be paid twice.
CREATE UNIQUE INDEX "RouteStop_orderId_key" ON "RouteStop"("orderId");
CREATE UNIQUE INDEX "RouteStop_routeId_position_key" ON "RouteStop"("routeId", "position");
CREATE INDEX "RouteStop_routeId_idx" ON "RouteStop"("routeId");

ALTER TABLE "RouteStop" ADD CONSTRAINT "RouteStop_routeId_fkey"
    FOREIGN KEY ("routeId") REFERENCES "Route"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RouteStop" ADD CONSTRAINT "RouteStop_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
