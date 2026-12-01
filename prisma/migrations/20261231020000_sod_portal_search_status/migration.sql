-- An order off the SLT worklist is looked up in the signed-in i-Shamp search (by circuit). The latest portal status, contractor and date
-- found there are kept as a note, and when it was read. Additive only: two nullable columns.
-- AlterTable
ALTER TABLE "ServiceOrder" ADD COLUMN     "portalSearchStatus" TEXT,
ADD COLUMN     "portalSearchAt" TIMESTAMP(3);
