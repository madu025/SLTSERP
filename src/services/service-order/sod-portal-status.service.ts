import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { PortalStatusRow } from '@/lib/sod-portal-status';

export class SODPortalStatusService {
    /**
     * Stores the portal status of the orders. Only a changed status with the same or a later date is written. A raw update:
     * this is not a change of the order, so updatedAt stays.
     */
    static async record(rows: PortalStatusRow[]): Promise<number> {
        let changed = 0;
        for (let i = 0; i < rows.length; i += 500) {
            const values = Prisma.join(rows.slice(i, i + 500).map((r) => Prisma.sql`(${r.soNum}, ${r.status}, ${r.at.toISOString()}::timestamptz)`));
            changed += await prisma.$executeRaw`
                UPDATE "ServiceOrder" AS s SET "portalStatus" = v.status, "portalStatusAt" = v.at AT TIME ZONE 'UTC'
                FROM (VALUES ${values}) AS v(so, status, at)
                WHERE s."soNum" = v.so
                  AND s."portalStatus" IS DISTINCT FROM v.status
                  AND (s."portalStatusAt" IS NULL OR v.at AT TIME ZONE 'UTC' >= s."portalStatusAt")`;
        }
        return changed;
    }
}
