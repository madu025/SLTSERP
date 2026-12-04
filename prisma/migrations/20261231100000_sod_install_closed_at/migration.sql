ALTER TABLE "ServiceOrder" ADD COLUMN IF NOT EXISTS "installClosedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "ServiceOrder_installClosedAt_idx" ON "ServiceOrder"("installClosedAt");
