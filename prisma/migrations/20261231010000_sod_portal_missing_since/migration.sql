-- Pending SOD: an open order that leaves the SLT worklist is no longer marked DISAPPEARED by the sweep; it keeps its status and carries this
-- note (owner, 30 Nov 2026). Additive only: one nullable column and its index.
-- AlterTable
ALTER TABLE "ServiceOrder" ADD COLUMN     "portalMissingSince" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "ServiceOrder_portalMissingSince_idx" ON "ServiceOrder"("portalMissingSince");
