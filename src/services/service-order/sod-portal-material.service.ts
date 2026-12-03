import { prisma } from '@/lib/prisma';
import { AppError } from '@/lib/error';
import { safe } from '@/utils/safe-await.util';
import { Prisma, ServiceOrderStatus } from '@prisma/client';
import {
    FIRST_CHECK_AFTER_MS, PORTAL_TO_ERP_ITEM, isWorkNotMaterial, nextMaterialCheck, parsePortalMaterialPage, sameMaterial,
    type PortalMaterialLine,
} from '@/lib/portal-material';

/** Orders closed longer ago than this are only read with the button. */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** One page takes 15-36 s; a pass stops here and the rest wait for the next one. */
const PASS_BUDGET_MS = 5 * 60 * 1000;
const STATUSES: ServiceOrderStatus[] = ['INSTALL_CLOSED', 'COMPLETED'];

export class SODPortalMaterialService {
    /** Reads the order's details page once and stores what it shows. */
    static async syncOrder(serviceOrderId: string, cookie?: string): Promise<{ items: number }> {
        const order = await prisma.serviceOrder.findUnique({
            where: { id: serviceOrderId },
            select: { id: true, soNum: true, sltsStatus: true, portalMaterial: true },
        });
        if (!order) throw AppError.notFound('Service order not found');

        const previous = order.portalMaterial;
        const checks = (previous?.checks ?? 0) + 1;
        const now = new Date();
        const completed = order.sltsStatus === 'COMPLETED';

        const [error, page] = await safe(this.readPage(order.soNum, order.sltsStatus ?? '', cookie));
        if (error || !page) {
            const message = error instanceof Error ? error.message : 'The portal did not show this order';
            const failed = {
                checks, lastError: message.slice(0, 300),
                nextCheckAt: nextMaterialCheck({ now, checks, unchanged: false, hasMaterial: false, completed }),
            };
            await prisma.sodPortalMaterial.upsert({ where: { serviceOrderId }, create: { serviceOrderId, ...failed }, update: failed });
            throw AppError.badRequest(`Portal material could not be read: ${message}`);
        }

        const before = (previous?.fetchedAt ? previous.items : []) as unknown as PortalMaterialLine[];
        const unchanged = !!previous?.fetchedAt && sameMaterial(before, page.items);
        const data = {
            items: page.items as unknown as Prisma.InputJsonValue,
            readings: page.readings,
            fetchedAt: now,
            checks,
            lastError: null,
            readAsCompleted: completed,
            nextCheckAt: nextMaterialCheck({ now, checks, unchanged, hasMaterial: page.items.length > 0, completed }),
        };
        await prisma.sodPortalMaterial.upsert({ where: { serviceOrderId }, create: { serviceOrderId, ...data }, update: data });
        return { items: page.items.length };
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

    /** One background pass: orders whose next read is due, then orders closed 6+ hours ago that were never read. */
    static async runDue(now: Date = new Date()): Promise<{ read: number; failed: number }> {
        const startedAt = Date.now();
        const due = await prisma.serviceOrder.findMany({
            where: {
                sltsStatus: { in: STATUSES },
                OR: [
                    { portalMaterial: { is: { nextCheckAt: { lte: now } } } },
                    // Completed since the last read with nothing found: one more look
                    { sltsStatus: 'COMPLETED', portalMaterial: { is: { readAsCompleted: false, nextCheckAt: null } }, statusDate: { gte: new Date(now.getTime() - LOOKBACK_MS) } },
                ],
            },
            select: { id: true },
            take: 40,
        });
        const fresh = await prisma.serviceOrder.findMany({
            where: {
                sltsStatus: { in: STATUSES },
                portalMaterial: { is: null },
                statusDate: { gte: new Date(now.getTime() - LOOKBACK_MS), lte: new Date(now.getTime() - FIRST_CHECK_AFTER_MS) },
            },
            select: { id: true },
            orderBy: { statusDate: 'desc' },
            take: 40,
        });

        let read = 0;
        let failed = 0;
        let failedInARow = 0;
        const queue = [...due, ...fresh];
        if (queue.length === 0) return { read, failed };
        const cookie = await this.session();

        for (const { id } of queue) {
            // Three failures in a row: the portal or the sign-in is down, leave the rest for later
            if (Date.now() - startedAt > PASS_BUDGET_MS || failedInARow >= 3) break;
            const [error] = await safe(this.syncOrder(id, cookie));
            if (error) { failed++; failedInARow++; } else { read++; failedInARow = 0; }
        }
        return { read, failed };
    }

    /** The stored snapshot with the ERP item beside each portal line. */
    static async getForOrder(serviceOrderId: string) {
        const row = await prisma.sodPortalMaterial.findUnique({ where: { serviceOrderId } });
        if (!row) return null;
        const items = (row.items ?? []) as unknown as PortalMaterialLine[];
        const codes = items.map((l) => PORTAL_TO_ERP_ITEM[l.code]).filter(Boolean);
        const erp = await prisma.inventoryItem.findMany({ where: { code: { in: codes } }, select: { code: true, name: true, unit: true } });
        return {
            fetchedAt: row.fetchedAt,
            nextCheckAt: row.nextCheckAt,
            lastError: row.lastError,
            readings: row.readings as Record<string, string>,
            items: items.map((l) => ({
                ...l,
                isWork: isWorkNotMaterial(l.code),
                erp: erp.find((i) => i.code === PORTAL_TO_ERP_ITEM[l.code]) ?? null,
            })),
        };
    }
}
