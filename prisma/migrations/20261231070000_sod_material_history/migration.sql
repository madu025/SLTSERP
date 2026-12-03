-- Material history: what i-Shamp showed each time it changed, and what each person saved in the ERP. Rows are only added.
CREATE TABLE IF NOT EXISTS "SodPortalMaterialVersion" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "serviceOrderId" UUID NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "items" JSONB NOT NULL,
    CONSTRAINT "SodPortalMaterialVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SodPortalMaterialVersion_serviceOrderId_idx" ON "SodPortalMaterialVersion"("serviceOrderId");

CREATE TABLE IF NOT EXISTS "SodErpMaterialVersion" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "serviceOrderId" UUID NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "savedById" UUID,
    "reason" TEXT,
    "items" JSONB NOT NULL,
    CONSTRAINT "SodErpMaterialVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SodErpMaterialVersion_serviceOrderId_idx" ON "SodErpMaterialVersion"("serviceOrderId");

-- The lists already read become the first version
INSERT INTO "SodPortalMaterialVersion" ("serviceOrderId", "readAt", "items")
SELECT p."serviceOrderId", p."fetchedAt", p."items" FROM "SodPortalMaterial" p
WHERE p."fetchedAt" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "SodPortalMaterialVersion" v WHERE v."serviceOrderId" = p."serviceOrderId");
