-- When SLT completed the order in the portal (CON_STATUS COMPLETED), apart from the ERP status, which stays INSTALL_CLOSED
-- once the work is closed. The daily report counts its Completed column by this date. Additive only: one nullable column
-- and its index.
-- AlterTable
ALTER TABLE "ServiceOrder" ADD COLUMN     "portalCompletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "ServiceOrder_portalCompletedAt_idx" ON "ServiceOrder"("portalCompletedAt");
