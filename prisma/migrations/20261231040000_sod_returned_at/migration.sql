-- The real moment an order became RETURN (set once, when it turns RETURN; cleared when the portal reopens it). The status writer
-- clears completedDate for a RETURN and the sweep rewrites statusDate to the portal's last-touch date, so neither could carry the
-- return date: 2,677 of 3,056 RETURN orders had no completedDate and a stale statusDate. The Return list and the daily report use
-- this date. Additive only: one nullable column and its index.
-- AlterTable
ALTER TABLE "ServiceOrder" ADD COLUMN     "returnedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "ServiceOrder_returnedAt_idx" ON "ServiceOrder"("returnedAt");
