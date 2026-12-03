-- Portal status and log kept with the material, and the manual pass
ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "portalStatus" TEXT;
ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "portalStatusDate" TEXT;
ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "portalLog" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP(3);
ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "verifiedById" UUID;
ALTER TABLE "SodPortalMaterial" ADD COLUMN IF NOT EXISTS "changedAfterVerify" BOOLEAN NOT NULL DEFAULT false;
