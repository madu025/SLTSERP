import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { AppError } from '@/lib/error';
import { resolveOpmcScope } from '@/lib/opmc-scope';
import { PORTAL_MATERIAL_FROM, compareMaterial, describeDifferences, isPortalMaterialEligible } from '@/lib/portal-material-deviation';

type PortalLine = { code: string; quantity: number; existing?: boolean };

export class SODPortalDeviationService {
    /**
     * Called before a person's material save: when the order has i-Shamp material and the entry differs from it, a reason
     * is required. Nothing is blocked when the portal has not been read.
     */
    static async assertReason(serviceOrderId: string, entries: Array<{ itemId: string; quantity: unknown; usageType: string }>, reason: string | null | undefined): Promise<void> {
        if (reason?.trim()) return;
        const order = await prisma.serviceOrder.findUnique({
            where: { id: serviceOrderId },
            select: { completedDate: true, statusDate: true, portalMaterial: { select: { items: true, fetchedAt: true } } },
        });
        const portal = (order?.portalMaterial?.fetchedAt ? order.portalMaterial.items : []) as unknown as PortalLine[];
        // an order completed now has no completedDate yet: judged by today
        if (!order || portal.length === 0 || !isPortalMaterialEligible({ completedDate: order.completedDate ?? new Date() })) return;
        const items = await prisma.inventoryItem.findMany({ where: { id: { in: entries.map((e) => e.itemId) } }, select: { id: true, code: true } });
        const erp = entries.map((e) => ({ code: items.find((i) => i.id === e.itemId)?.code ?? '', quantity: Number(e.quantity) || 0, usageType: e.usageType }));
        const { differences } = compareMaterial(portal, erp);
        if (differences.length > 0) {
            throw AppError.badRequest(`The material differs from i-Shamp (${describeDifferences(differences)}). Enter the reason in "Reason for difference from i-Shamp" and save again.`);
        }
    }

    /** Keeps what a person saved, who and when; rows are only ever added. */
    static async recordErpSave(serviceOrderId: string, userId: string, reason: string | null | undefined, existing: Array<{ itemId: string; quantity: unknown; usageType: string }> = []): Promise<void> {
        const usage = await prisma.sODMaterialUsage.findMany({
            where: { serviceOrderId },
            select: { quantity: true, usageType: true, item: { select: { code: true } } },
        });
        const existingItems = existing.length ? await prisma.inventoryItem.findMany({ where: { id: { in: existing.map((e) => e.itemId) } }, select: { id: true, code: true } }) : [];
        await prisma.sodErpMaterialVersion.create({
            data: {
                serviceOrderId,
                savedById: userId,
                reason: reason?.trim().slice(0, 500) || null,
                items: [
                    ...usage.map((u) => ({ code: u.item.code, quantity: Number(u.quantity), usageType: u.usageType })),
                    ...existing.map((e) => ({ code: existingItems.find((i) => i.id === e.itemId)?.code ?? '', quantity: Number(e.quantity) || 0, usageType: e.usageType })),
                ] as Prisma.InputJsonValue,
            },
        });
    }

    /** What is saved on the order now, and who saved it last, for the comparison on the order view. */
    static async savedForOrder(serviceOrderId: string) {
        const [usage, save] = await Promise.all([
            prisma.sODMaterialUsage.findMany({ where: { serviceOrderId }, select: { quantity: true, usageType: true, item: { select: { code: true, name: true } } } }),
            prisma.sodErpMaterialVersion.findFirst({ where: { serviceOrderId }, orderBy: { savedAt: 'desc' } }),
        ]);
        const savedBy = save?.savedById ? (await prisma.user.findUnique({ where: { id: save.savedById }, select: { name: true } }))?.name ?? null : null;
        // Existing material lives only in the save history: it is not a usage line
        const kept = ((save?.items ?? []) as Array<{ code: string; quantity: number; usageType: string }>).filter((i) => i.usageType.startsWith('EXISTING'));
        const items = kept.length ? await prisma.inventoryItem.findMany({ where: { code: { in: kept.map((k) => k.code) } }, select: { id: true, code: true, name: true } }) : [];
        return {
            existing: kept.map((k) => ({ ...k, itemId: items.find((i) => i.code === k.code)?.id ?? '', name: items.find((i) => i.code === k.code)?.name ?? k.code })),
            saved: usage.map((u) => ({ code: u.item.code, name: u.item.name, quantity: Number(u.quantity), usageType: u.usageType })),
            lastSave: save ? { at: save.savedAt, by: savedBy, reason: save.reason } : null,
        };
    }

    static async report(userId: string, filters: { from?: Date; to?: Date; rtom?: string }) {
        const scope = await resolveOpmcScope(userId, 'sod');
        const from = filters.from && filters.from > PORTAL_MATERIAL_FROM ? filters.from : PORTAL_MATERIAL_FROM;
        const orders = await prisma.serviceOrder.findMany({
            where: {
                ...(scope !== undefined ? { opmcId: { in: scope } } : {}),
                ...(filters.rtom ? { rtom: filters.rtom } : {}),
                completedDate: { gte: from, ...(filters.to ? { lte: filters.to } : {}) },
                portalMaterial: { is: { fetchedAt: { not: null } } },
            },
            select: {
                id: true, soNum: true, rtom: true, completedDate: true,
                contractor: { select: { name: true } },
                portalMaterial: { select: { items: true } },
                materialUsage: { select: { quantity: true, usageType: true, item: { select: { code: true, name: true } } } },
            },
            orderBy: { completedDate: 'desc' },
            take: 3000,
        });
        if (orders.length === 3000) throw AppError.badRequest('Too many orders: choose a shorter period or one RTOM.');

        const withPortal = orders.filter((o) => Array.isArray(o.portalMaterial?.items) && (o.portalMaterial.items as unknown[]).length > 0);
        const entered = withPortal.filter((o) => o.materialUsage.length > 0);
        const ids = entered.map((o) => o.id);
        const [saves, versions] = await Promise.all([
            prisma.sodErpMaterialVersion.findMany({ where: { serviceOrderId: { in: ids } }, orderBy: { savedAt: 'desc' } }),
            prisma.sodPortalMaterialVersion.findMany({ where: { serviceOrderId: { in: ids } }, orderBy: { readAt: 'asc' }, select: { serviceOrderId: true, readAt: true } }),
        ]);
        const users = await prisma.user.findMany({ where: { id: { in: saves.map((s) => s.savedById).filter((v): v is string => !!v) } }, select: { id: true, name: true } });
        const names = new Map((await prisma.inventoryItem.findMany({ select: { code: true, name: true } })).map((i) => [i.code, i.name]));

        const rows = entered.flatMap((order) => {
            const erp = order.materialUsage.map((u) => ({ code: u.item.code, quantity: Number(u.quantity), usageType: u.usageType }));
            const { differences, g1, wastage } = compareMaterial(order.portalMaterial!.items as unknown as PortalLine[], erp);
            const save = saves.find((s) => s.serviceOrderId === order.id);
            // portal list changed after the person saved
            const changedAfterSave = !!save && versions.filter((v) => v.serviceOrderId === order.id && v.readAt > save.savedAt).length > 0;
            return differences.map((d) => ({
                orderId: order.id, soNum: order.soNum, rtom: order.rtom, completedDate: order.completedDate,
                contractor: order.contractor?.name ?? null,
                item: names.get(d.code) ?? d.code, code: d.code, portalQty: d.portalQty, erpQty: d.erpQty, difference: d.difference,
                g1, wastage, changedAfterSave,
                enteredBy: users.find((u) => u.id === save?.savedById)?.name ?? null,
                savedAt: save?.savedAt ?? null,
                reason: save?.reason ?? null,
            }));
        });

        return {
            from,
            summary: {
                portalRead: orders.length,
                portalWithMaterial: withPortal.length,
                notEnteredInErp: withPortal.length - entered.length,
                compared: entered.length,
                differing: new Set(rows.map((r) => r.orderId)).size,
            },
            rows,
        };
    }
}
