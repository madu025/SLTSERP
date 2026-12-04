import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { PortalStatusRow } from '@/lib/sod-portal-status';

const HISTORY_STATUSES = ['INSTALL_CLOSED', 'COMPLETED', 'PAT_OPMC_PASSED', 'PAT_OPMC_REJECTED', 'PAT_CORRECTED', 'PAT_REJECTED'];

export class SODPortalStatusService {
    /**
     * Stores the portal status of the orders. Only a changed status with the same or a later date is written. A raw update:
     * this is not a change of the order, so updatedAt stays.
     */
    static async record(rows: PortalStatusRow[]): Promise<number> {
        let changed = 0;
        for (let i = 0; i < rows.length; i += 500) {
            const values = Prisma.join(rows.slice(i, i + 500).map((r) => Prisma.sql`(${r.soNum}, ${r.status}, ${r.at.toISOString()}::timestamptz)`));
            // the changed status and its history row are one statement; HO PAT pass and OPMC skip are not history statuses
            changed += (await prisma.$queryRaw<{ id: string }[]>`
                WITH moved AS (
                    UPDATE "ServiceOrder" AS s SET "portalStatus" = v.status, "portalStatusAt" = v.at AT TIME ZONE 'UTC'
                    FROM (VALUES ${values}) AS v(so, status, at)
                    WHERE s."soNum" = v.so
                      AND s."portalStatus" IS DISTINCT FROM v.status
                      AND (s."portalStatusAt" IS NULL OR v.at AT TIME ZONE 'UTC' >= s."portalStatusAt")
                    RETURNING s.id, s."portalStatus" AS status, s."portalStatusAt" AS at
                ), logged AS (
                    INSERT INTO "ServiceOrderStatusHistory" ("serviceOrderId", status, "statusDate")
                    SELECT m.id, m.status::"ServiceOrderStatus", m.at FROM moved m
                    WHERE m.status = ANY(${HISTORY_STATUSES}::text[])
                      AND NOT EXISTS (SELECT 1 FROM "ServiceOrderStatusHistory" h WHERE h."serviceOrderId" = m.id AND h.status::text = m.status AND h."statusDate" = m.at)
                )
                SELECT id FROM moved`).length;
        }
        return changed;
    }

    /**
     * An order on the portal's APPROVED list has passed HO PAT. The global HO list does not carry all of them: 39,913 orders
     * passed in January to May 2026 stayed PENDING here (4 Dec 2026).
     */
    static async recordHoApproved(rows: { soNum: string; at: Date }[]): Promise<number> {
        let changed = 0;
        for (let i = 0; i < rows.length; i += 500) {
            const values = Prisma.join(rows.slice(i, i + 500).map((r) => Prisma.sql`(${r.soNum}, ${r.at.toISOString()}::timestamptz)`));
            changed += await prisma.$executeRaw`
                UPDATE "ServiceOrder" AS s SET "hoPatStatus" = 'PAT_PASSED', "hoPatDate" = v.at AT TIME ZONE 'UTC', "updatedAt" = now() AT TIME ZONE 'UTC'
                FROM (VALUES ${values}) AS v(so, at)
                WHERE s."soNum" = v.so
                  AND (s."hoPatStatus" IS NULL OR s."hoPatStatus"::text NOT IN ('PAT_PASSED', 'PASSED'))`;
        }
        return changed;
    }
}
