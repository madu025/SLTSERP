-- Where the order is on the SLT portal now, beside the ERP status. Nullable: nothing existing changes.
ALTER TABLE "ServiceOrder" ADD COLUMN IF NOT EXISTS "portalStatus" TEXT;
ALTER TABLE "ServiceOrder" ADD COLUMN IF NOT EXISTS "portalStatusAt" TIMESTAMP(3);
