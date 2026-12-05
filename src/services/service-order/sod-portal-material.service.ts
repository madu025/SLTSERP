import { prisma } from '@/lib/prisma';
import { AppError } from '@/lib/error';
import { safe } from '@/utils/safe-await.util';
import { Prisma, ServiceOrderStatus } from '@prisma/client';
import { PORTAL_MATERIAL_FROM } from '@/lib/portal-material-deviation';
import {
    AFTER_INSTALL_STATUSES, FIRST_CHECK_AFTER_MS, PORTAL_TO_ERP_ITEM, isWorkNotMaterial, nextMaterialCheck, nextMaterialRetry, dropWireEnteredAt, parsePortalMaterialPage, sameMaterial,
    type PortalLogEntry, type PortalMaterialLine,
} from '@/lib/portal-material';
import { SODPortalDeviationService } from './sod-portal-deviation.service';
import { sltApiService } from '@/services/slt/slt-api.service';
import { getSriLankaDayKey } from '@/lib/timezone';
import { completionFromLog, datesFromPortalLog, logSince } from '@/lib/sod-dates';

/** One page takes 3-36 s. A pass stops starting reads here, before the next 10 minute run; the rest wait for it. */
const PASS_BUDGET_MS = 8 * 60 * 1000;
/** The portal answers parallel reads with HTTP 504 and gets no faster (4 Dec 2026: 2, 3 and 5 at once), so one at a time. */
const PARALLEL_READS = 1;
const STATUSES: ServiceOrderStatus[] = [...AFTER_INSTALL_STATUSES];
/** The ERP keeps INSTALL_CLOSED after the portal completes an order; portalCompletedAt records that. */
const isCompleted = (o: { sltsStatus: string | null; portalCompletedAt: Date | null }) => o.sltsStatus === 'COMPLETED' || !!o.portalCompletedAt;

export class SODPortalMaterialService {
    /** Reads the order's details page once and stores what it shows. */
    static async syncOrder(serviceOrderId: string, cookie?: string): Promise<{ items: number }> {
        const order = await prisma.serviceOrder.findUnique({
            where: { id: serviceOrderId },
            select: { id: true, soNum: true, sltsStatus: true, completedDate: true, installClosedAt: true, createdAt: true, portalCompletedAt: true, portalMaterial: true },
        });
        if (!order) throw AppError.notFound('Service order not found');

        const previous = order.portalMaterial;
        // checks counts good reads only, so portal errors do not use up the later re-reads
        const checks = (previous?.checks ?? 0) + 1;
        const now = new Date();
        const completed = isCompleted(order);

        const [error, page] = await safe(this.readPage(order.soNum, order.sltsStatus ?? '', cookie));
        if (error || !page) {
            const message = error instanceof Error ? error.message : 'The portal did not show this order';
            const failures = (previous?.failures ?? 0) + 1;
            const failed = { failures, lastError: message.slice(0, 300), nextCheckAt: nextMaterialRetry(now, failures) };
            await prisma.sodPortalMaterial.upsert({ where: { serviceOrderId }, create: { serviceOrderId, ...failed }, update: failed });
            throw AppError.badRequest(`Portal material could not be read: ${message}`);
        }

        const before = (previous?.fetchedAt ? previous.items : []) as unknown as PortalMaterialLine[];
        const unchanged = !!previous?.fetchedAt && sameMaterial(before, page.items);
        const changed = !!previous?.verifiedAt && !unchanged;
        const data = {
            // A passed list that changes on the portal loses its tick
            ...(changed ? { verifiedAt: null, verifiedById: null, changedAfterVerify: true } : {}),
            portalStatus: page.status,
            portalStatusDate: page.statusDate,
            portalLog: page.log as unknown as Prisma.InputJsonValue,
            items: page.items as unknown as Prisma.InputJsonValue,
            readings: page.readings,
            fetchedAt: now,
            checks,
            failures: 0,
            lastError: null,
            readAsCompleted: completed,
            nextCheckAt: nextMaterialCheck({ now, checks, unchanged, hasMaterial: page.items.length > 0, completed }),
        };
        await prisma.sodPortalMaterial.upsert({ where: { serviceOrderId }, create: { serviceOrderId, ...data }, update: data });
        // The list before is never lost: every change adds a version
        if (!unchanged) await prisma.sodPortalMaterialVersion.create({ data: { serviceOrderId, items: data.items, readAt: now } });
        const returned = await prisma.serviceOrderStatusHistory.findFirst({ where: { serviceOrderId: order.id, status: 'RETURN' }, orderBy: { statusDate: 'desc' }, select: { statusDate: true } });
        const log = logSince(page.log, returned?.statusDate ?? null, (v) => sltApiService.parseStatusDate(v));
        if (!order.completedDate) await this.recordDatesFromLog(order, log);
        else await this.recordSkippedInstallClose(order, log, returned?.statusDate ?? null);
        return { items: page.items.length };
    }

    /** A finished order the sync could not date (the portal lists showed only a PAT date) gets both dates from its log. */
    private static async recordDatesFromLog(order: { id: string; sltsStatus: string | null }, log: PortalLogEntry[]) {
        if (order.sltsStatus !== 'INSTALL_CLOSED' && order.sltsStatus !== 'COMPLETED') return;
        const dates = datesFromPortalLog(log, (v) => sltApiService.parseStatusDate(v));
        if (!dates) return;
        await prisma.$transaction([
            prisma.serviceOrderStatusHistory.createMany({ data: [
                { serviceOrderId: order.id, status: 'INSTALL_CLOSED', statusDate: dates.installClosed },
                { serviceOrderId: order.id, status: 'COMPLETED', statusDate: dates.completed },
            ] }),
            prisma.serviceOrder.update({ where: { id: order.id }, data: { installClosedAt: dates.installClosed, completedDate: dates.completed, portalCompletedAt: dates.completed }, select: { id: true } }),
        ]);
    }

    /**
     * A finished order with no INSTALL_CLOSED in its history gets that row, dated when the drop wire was entered. The order's
     * status and completed date stay; installClosedAt moves its billing month. A date after the completion is not used.
     */
    private static async recordSkippedInstallClose(order: { id: string; sltsStatus: string | null; completedDate: Date | null; createdAt: Date; installClosedAt: Date | null }, log: PortalLogEntry[], returnedAt: Date | null) {
        if (!order.completedDate || (order.sltsStatus !== 'INSTALL_CLOSED' && order.sltsStatus !== 'COMPLETED')) return;
        const at = dropWireEnteredAt(log);
        const statusDate = at ? sltApiService.parseStatusDate(at) : null;
        if (!statusDate || getSriLankaDayKey(statusDate) > getSriLankaDayKey(order.completedDate)) return;
        if (order.installClosedAt) return;
        const rows = await prisma.serviceOrderStatusHistory.findMany({ where: { serviceOrderId: order.id, status: 'INSTALL_CLOSED' }, select: { statusDate: true } });
        // A row dated at the moment the ERP first saw the order is not an observed install close; one from before a return belongs to that round.
        const known = rows.some((r) => Math.abs(r.statusDate.getTime() - order.createdAt.getTime()) > 2000 && (!returnedAt || r.statusDate > returnedAt));
        if (known) return;
        await prisma.$transaction([
            prisma.serviceOrderStatusHistory.create({ data: { serviceOrderId: order.id, status: 'INSTALL_CLOSED', statusDate } }),
            prisma.serviceOrder.update({ where: { id: order.id }, data: { installClosedAt: statusDate }, select: { id: true } }),
        ]);
    }

    private static async readPage(soNum: string, status: string, cookie?: string) {
        const session = cookie ?? await this.session();
        const url = `https://serviceportal.slt.lk/iShamp/contr/sod_details?sod=${encodeURIComponent(`${soNum}_${status.replace(/_/g, '')}_0_FTTH`)}`;
        const response = await fetch(url, {
            headers: { Cookie: session, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
            signal: AbortSignal.timeout(90000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return parsePortalMaterialPage(await response.text(), soNum);
    }

    private static async session(): Promise<string> {
        const { SLTPortalAuthService } = await import('@/services/slt/slt-portal-auth.service');
        return SLTPortalAuthService.getOrRefreshCookie();
    }

    /** Dates the completed orders whose stored log already holds the completion. Reads nothing from the portal. */
    static async fillCompletionDates(): Promise<number> {
        const parse = (v: string) => sltApiService.parseStatusDate(v);
        const rows = await prisma.sodPortalMaterial.findMany({
            where: { fetchedAt: { not: null }, serviceOrder: { sltsStatus: 'COMPLETED', portalCompletedAt: null, installClosedAt: { not: null } } },
            select: {
                portalLog: true,
                serviceOrder: {
                    select: {
                        id: true, sltsStatus: true, completedDate: true, installClosedAt: true, portalCompletedAt: true,
                        statusHistory: { where: { status: 'RETURN' }, orderBy: { statusDate: 'desc' }, take: 1, select: { statusDate: true } },
                    },
                },
            },
        });

        let filled = 0;
        for (const { portalLog, serviceOrder: order } of rows) {
            const log = logSince((portalLog ?? []) as unknown as PortalLogEntry[], order.statusHistory[0]?.statusDate ?? null, parse);
            const dates = completionFromLog(order, log, parse);
            if (!dates) continue;
            await prisma.serviceOrder.update({ where: { id: order.id }, data: dates, select: { id: true } });
            filled++;
        }
        return filled;
    }

    /** One background pass: orders whose next read is due, then orders closed 6+ hours ago that were never read. */
    static async runDue(now: Date = new Date()): Promise<{ read: number; failed: number }> {
        const startedAt = Date.now();
        const [fillError, filled] = await safe(this.fillCompletionDates());
        if (fillError) console.warn('[SOD-PORTAL-MATERIAL] Completion dates could not be filled:', fillError.message);
        else if (filled) console.log(`[SOD-PORTAL-MATERIAL] Completion date filled from the portal log for ${filled} orders`);
        const eligible: Prisma.ServiceOrderWhereInput = {
            OR: [{ completedDate: { gte: PORTAL_MATERIAL_FROM } }, { completedDate: null, statusDate: { gte: PORTAL_MATERIAL_FROM } }],
            AND: [{ OR: [{ installClosedAt: null }, { installClosedAt: { gte: PORTAL_MATERIAL_FROM } }] }],
        };
        const completed: Prisma.ServiceOrderWhereInput = { OR: [{ portalCompletedAt: { not: null } }, { sltsStatus: 'COMPLETED' }] };
        const afterInstall: Prisma.ServiceOrderWhereInput = { OR: [{ sltsStatus: { in: STATUSES } }, { portalCompletedAt: { not: null } }] };
        const due = await prisma.serviceOrder.findMany({
            where: {
                AND: [eligible, afterInstall],
                OR: [
                    { portalMaterial: { is: { nextCheckAt: { lte: now } } } },
                    // Completed since the last good read: one final read
                    { AND: [completed, { portalMaterial: { is: { readAsCompleted: false, lastError: null } } }] },
                ],
            },
            select: { id: true },
            orderBy: { portalMaterial: { nextCheckAt: 'asc' } },
            take: 60,
        });
        // Never read: completed orders at once (their material is final), others 6 hours after install close
        const fresh = await prisma.serviceOrder.findMany({
            where: {
                AND: [eligible, afterInstall],
                portalMaterial: { is: null },
                OR: [completed, { statusDate: { lte: new Date(now.getTime() - FIRST_CHECK_AFTER_MS) } }],
            },
            select: { id: true },
            orderBy: { statusDate: 'desc' },
            take: 200,
        });

        let read = 0;
        let failed = 0;
        let failedInARow = 0;
        // taken in turns: a run of slow retries must not stop the pass before the never-read orders
        const queue = Array.from({ length: Math.max(due.length, fresh.length) }, (_, i) => [fresh[i], due[i]]).flat().filter(Boolean);
        if (queue.length === 0) return { read, failed };
        const cookie = await this.session();

        let next = 0;
        const worker = async () => {
            // Three failures in a row: the portal or the sign-in is down, leave the rest for later
            while (next < queue.length && failedInARow < 3 && Date.now() - startedAt <= PASS_BUDGET_MS) {
                const { id } = queue[next++];
                const [error] = await safe(this.syncOrder(id, cookie));
                if (error) { failed++; failedInARow++; } else { read++; failedInARow = 0; }
            }
        };
        await Promise.all(Array.from({ length: PARALLEL_READS }, worker));
        return { read, failed };
    }

    /** A person passes (or un-passes) the lists they have checked. Only orders with material read can be passed. */
    static async setVerified(orderIds: string[], verified: boolean, userId: string): Promise<{ updated: number }> {
        const rows = await prisma.sodPortalMaterial.findMany({
            where: { serviceOrderId: { in: orderIds }, fetchedAt: { not: null } },
            select: { serviceOrderId: true, items: true },
        });
        const ids = rows.filter((r) => !verified || (Array.isArray(r.items) && r.items.length > 0)).map((r) => r.serviceOrderId);
        const result = await prisma.sodPortalMaterial.updateMany({
            where: { serviceOrderId: { in: ids } },
            data: verified
                ? { verifiedAt: new Date(), verifiedById: userId, changedAfterVerify: false }
                : { verifiedAt: null, verifiedById: null },
        });
        return { updated: result.count };
    }

    /** The stored snapshot with the ERP item beside each portal line. */
    static async getForOrder(serviceOrderId: string) {
        const row = await prisma.sodPortalMaterial.findUnique({ where: { serviceOrderId } });
        if (!row) {
            // Not read from the portal: what was saved (with Existing lines) is still shown and reloaded into the form
            const saved = await SODPortalDeviationService.savedForOrder(serviceOrderId);
            if (!saved.existing.length) return null;
            return { ...saved, fetchedAt: null, nextCheckAt: null, lastError: null, portalStatus: null, portalStatusDate: null, log: [], verifiedAt: null, verifiedBy: null, changedAfterVerify: false, readings: {}, items: [] };
        }
        const items = (row.items ?? []) as unknown as PortalMaterialLine[];
        const codes = items.map((l) => PORTAL_TO_ERP_ITEM[l.code]).filter(Boolean);
        const erp = await prisma.inventoryItem.findMany({ where: { code: { in: codes } }, select: { code: true, name: true, unit: true } });
        return {
            ...await SODPortalDeviationService.savedForOrder(serviceOrderId),
            fetchedAt: row.fetchedAt,
            nextCheckAt: row.nextCheckAt,
            lastError: row.lastError,
            portalStatus: row.portalStatus,
            portalStatusDate: row.portalStatusDate,
            log: (row.portalLog ?? []) as unknown as PortalLogEntry[],
            verifiedAt: row.verifiedAt,
            verifiedBy: row.verifiedById
                ? (await prisma.user.findUnique({ where: { id: row.verifiedById }, select: { name: true } }))?.name ?? null
                : null,
            changedAfterVerify: row.changedAfterVerify,
            readings: row.readings as Record<string, string>,
            items: items.map((l) => ({
                ...l,
                isWork: isWorkNotMaterial(l.code),
                erp: erp.find((i) => i.code === PORTAL_TO_ERP_ITEM[l.code]) ?? null,
            })),
        };
    }
}
