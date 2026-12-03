-- Material read from the SLT portal's SOD details page (display only; no stock effect)
CREATE TABLE IF NOT EXISTS "SodPortalMaterial" (
    "serviceOrderId" UUID NOT NULL,
    "items" JSONB NOT NULL DEFAULT '[]',
    "readings" JSONB NOT NULL DEFAULT '{}',
    "fetchedAt" TIMESTAMP(3),
    "nextCheckAt" TIMESTAMP(3),
    "checks" INTEGER NOT NULL DEFAULT 0,
    "readAsCompleted" BOOLEAN NOT NULL DEFAULT false,
    "lastError" TEXT,
    CONSTRAINT "SodPortalMaterial_pkey" PRIMARY KEY ("serviceOrderId"),
    CONSTRAINT "SodPortalMaterial_serviceOrderId_fkey" FOREIGN KEY ("serviceOrderId") REFERENCES "ServiceOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "SodPortalMaterial_nextCheckAt_idx" ON "SodPortalMaterial"("nextCheckAt");
