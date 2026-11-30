import { prisma } from '@/lib/prisma';
import { AppError } from '@/lib/error';
import { resolveOpmcScope } from '@/lib/opmc-scope';
import { isValidUuid } from '@/lib/uuid';
import { applySodStatus } from './sync/sod-status.writer';
import type { UUID } from '@/types/common';

const OPEN_STATUSES = ['PENDING', 'INPROGRESS', 'ASSIGNED', 'PROV_CLOSED', 'DISAPPEARED'];

export interface PortalErrorCloseResult {
    closed: string[];
    skipped: Array<{ soNum: string; why: string }>;
}

/**
 * Close orders whose work is done but which the SLT portal keeps listing as open because of a portal error.
 * The order is completed without a contractor, material or revenue (a person decides, with a reason that is kept on the order);
 * it is marked `completionMode = PORTAL_ERROR`, is never invoiceable, and, being completed, is not reopened by the sync
 * (status authority policy: a feed may not reopen a finished order).
 */
export class SODPortalErrorCloseService {
    static async close(userId: string, sodIds: string[], reason: string): Promise<PortalErrorCloseResult> {
        const why = reason.trim();
        if (why.length < 5) throw AppError.badRequest('Write why these orders are closed (at least a few words).');
        if (!isValidUuid(userId)) throw AppError.unauthorized('Authentication required');

        const scope = await resolveOpmcScope(userId, 'sod');
        const rows = await prisma.serviceOrder.findMany({
            where: { id: { in: sodIds } },
            select: { id: true, soNum: true, opmcId: true, sltsStatus: true, comments: true },
        });
        const result: PortalErrorCloseResult = { closed: [], skipped: [] };
        const found = new Set(rows.map((r) => r.id));
        for (const id of sodIds) if (!found.has(id)) result.skipped.push({ soNum: id, why: 'order not found' });

        for (const row of rows) {
            const soNum = row.soNum ?? row.id;
            if (scope !== undefined && (!row.opmcId || !scope.includes(row.opmcId))) { result.skipped.push({ soNum, why: 'outside your area' }); continue; }
            if (!OPEN_STATUSES.includes(row.sltsStatus)) { result.skipped.push({ soNum, why: `already ${row.sltsStatus.replace(/_/g, ' ').toLowerCase()}` }); continue; }

            const now = new Date();
            try {
                await prisma.$transaction(async (tx) => {
                    const write = await applySodStatus({
                        sodId: row.id as UUID,
                        soNum,
                        opmcId: row.opmcId as UUID,
                        next: { sltsStatus: 'COMPLETED', status: 'COMPLETED', completedDate: now, returnReason: null },
                        anchor: now,
                        actor: 'USER',
                        actorUserId: userId,
                        reason: 'PORTAL_ERROR_CLOSE',
                        tx,
                    });
                    if (!write.changed) throw new Error(`the status was not changed (${write.decision.reason})`);
                    const note = `[CLOSED - PORTAL ERROR] ${why}`;
                    await tx.serviceOrder.update({
                        where: { id: row.id },
                        data: {
                            completionMode: 'PORTAL_ERROR',
                            isInvoicable: false,
                            revenueAmount: null,
                            contractorAmount: null,
                            comments: [row.comments, note].filter(Boolean).join('\n'),
                            portalMissingSince: null,
                        },
                        select: { id: true },
                    });
                    await tx.serviceOrderComment.create({ data: { serviceOrderId: row.id, comment: note, authorId: userId }, select: { id: true } });
                });
                result.closed.push(soNum);
            } catch (e) {
                result.skipped.push({ soNum, why: e instanceof Error ? e.message : 'could not be closed' });
            }
        }
        return result;
    }
}
