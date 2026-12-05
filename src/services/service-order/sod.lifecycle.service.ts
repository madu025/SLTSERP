import { AppError } from '@/lib/error';
import { prisma, primaryClient } from '@/lib/prisma';
import { Prisma, ServiceOrderStatus } from '@prisma/client';
import { ServiceOrderUpdateData } from '@/types/service-order/sod-sync.types';
import { TransactionClient } from '@/types/inventory/inventory-service.types';
import { UUID } from '@/types/common';
import { SODInvoicingService } from './sod.invoicing.service';
import { ServiceOrderRepository } from '@/repositories/service-order.repository';
import { eventBus } from '@/lib/events/event-bus';
import { safe } from '@/utils/safe-await.util';
import { SOD_EXTERNAL_COMPLETION_STATUSES, SOD_RETURN_STATUSES, SOD_SLTS_TERMINAL_STATUSES } from '@/lib/constants/sod-constants';
import { getSriLankaDayKey } from '@/lib/timezone';
import type { SyncActor } from '@/lib/constants/sod-status-policy';

/** Valid ServiceOrderStatus enum members — guards raw portal/UI strings before Prisma writes */
export const SERVICE_ORDER_STATUS_VALUES = new Set<string>(Object.keys(ServiceOrderStatus));

export class SODLifecycleService {
    /**
     * Validate status transitions and prevent duplicate SO numbers for the same status
     */
    static async validateStatusTransition(id: string, soNum: string, newStatus?: string, oldStatus?: string) {
        if (newStatus && newStatus !== oldStatus) {
            const collision = await ServiceOrderRepository.findFirst({
                where: { soNum, status: newStatus as ServiceOrderStatus },
                select: { id: true }
            });
            if (collision && collision.id !== id) {
                return collision.id;
            }
        }
        return null;
    }

    /**
     * Prepare update data for status transitions
     */
    static async prepareStatusTransition(
        oldOrder: { sltsStatus: string; status: string | null; statusDate: Date | null; comments: string | null; returnReason: string | null; completedDate?: Date | null; sltsPatStatus?: string | null; opmcPatStatus?: string | null; hoPatStatus?: string | null; isInvoicable?: boolean },
        data: ServiceOrderUpdateData
    ): Promise<Prisma.ServiceOrderUncheckedUpdateInput> {
        const { sltsStatus, status, statusDate, receivedDate, completedDate, contractorId, comments, ...otherData } = data;
        const updateData: Prisma.ServiceOrderUncheckedUpdateInput = {};

        if (sltsStatus) {
            if (!['PENDING', 'INPROGRESS', 'ASSIGNED', 'COMPLETED', 'RETURN', 'PROV_CLOSED', 'INSTALL_CLOSED', 'DISAPPEARED'].includes(sltsStatus)) {
                throw AppError.badRequest('INVALID_STATUS');
            }
            updateData.sltsStatus = sltsStatus as ServiceOrderStatus;
            if (sltsStatus === 'COMPLETED' && !completedDate) {
                // completing an order that is already completed keeps its date
                updateData.completedDate = (oldOrder.sltsStatus === 'COMPLETED' && oldOrder.completedDate) || new Date();
            }

            // Manual edits must keep both status fields coherent: when the portal-mirror
            // status goes terminal, advance the ERP workflow status to the same value.
            // Mirrors the sync-layer rule and satisfies the DB status invariant trigger.
            if ((SOD_SLTS_TERMINAL_STATUSES as readonly string[]).includes(sltsStatus)) {
                updateData.status = sltsStatus as ServiceOrderStatus;
                updateData.returnReason = null;
            }

            // Logic for Restoring / Re-assigning a RETURNED or DISAPPEARED SOD
            if (['INPROGRESS', 'ASSIGNED', 'PENDING'].includes(sltsStatus) && (oldOrder.sltsStatus === 'RETURN' || oldOrder.sltsStatus === 'DISAPPEARED')) {
                updateData.receivedDate = receivedDate ? new Date(receivedDate) : new Date();
                const prevReason = oldOrder.returnReason || oldOrder.status || "Previous Return";
                const returnDateStr = oldOrder.statusDate ? oldOrder.statusDate.toLocaleDateString() : 'N/A';
                const restoreComment = `[RESTORED / RE-ASSIGNED] Prev Return Reason: ${prevReason} (Status Date: ${returnDateStr})`;
                const existingComments = oldOrder.comments || '';
                if (!existingComments.includes('[RESTORED / RE-ASSIGNED]') || !existingComments.includes(prevReason)) {
                    updateData.comments = existingComments ? `${existingComments}\n${restoreComment}` : restoreComment;
                }
                updateData.returnReason = null;
            }

            // A person marks an open order Disappeared (gone from the SLT portal): it leaves the Pending list for the Disappeared page.
            // Both status fields move together (the DB invariant), the connection never completed, and the "not on the portal list" note is done.
            if (sltsStatus === 'DISAPPEARED') {
                updateData.status = 'DISAPPEARED' as ServiceOrderStatus;
                updateData.completedDate = null;
                updateData.portalMissingSince = null;
                const reason = typeof data.returnReason === 'string' ? data.returnReason.trim() : '';
                updateData.returnReason = reason || 'Marked Disappeared by a person (gone from the SLT portal)';
            }

            // A manual return carries the reason the person gave; without it the Return Reason column stays empty.
            if (sltsStatus === 'RETURN') {
                const reason = typeof data.returnReason === 'string' ? data.returnReason.trim() : '';
                if (reason) updateData.returnReason = reason;
            }
        }

        if (completedDate) updateData.completedDate = new Date(completedDate);
        if (contractorId !== undefined) {
            updateData.contractorId = contractorId || null;
            // Changing the billing party invalidates the prior invoice
            // snapshot and requires a fresh engineer verification.
            updateData.isInvoicable = false;
        }
        if (comments !== undefined) updateData.comments = comments;
        if (otherData.wiredOnly !== undefined) updateData.wiredOnly = otherData.wiredOnly;

        // SLT Status fields mapping (enum-guarded — raw portal strings must not hit Prisma unvalidated)
        if (status) {
            const statusUpper = String(status).toUpperCase().trim();
            if (!SERVICE_ORDER_STATUS_VALUES.has(statusUpper)) {
                throw AppError.badRequest(`INVALID_STATUS: ${statusUpper}`);
            }
            updateData.status = statusUpper as ServiceOrderStatus;
        }
        if (statusDate) updateData.statusDate = new Date(statusDate);
        if (receivedDate) updateData.receivedDate = new Date(receivedDate);

        // Completion fields mapping
        if (otherData.ontSerialNumber) updateData.ontSerialNumber = otherData.ontSerialNumber;
        if (otherData.ontType === 'NEW' || otherData.ontType === 'EXISTING') updateData.ontType = otherData.ontType;
        if (otherData.dpDetails !== undefined) updateData.dpDetails = otherData.dpDetails;
        if (otherData.dp !== undefined) updateData.dp = otherData.dp;
        if (otherData.voiceNumber !== undefined) updateData.voiceNumber = otherData.voiceNumber;
        if (otherData.scheduledDate !== undefined) {
            updateData.scheduledDate = otherData.scheduledDate ? new Date(otherData.scheduledDate as string) : null;
        }
        if (otherData.scheduledTime !== undefined) updateData.scheduledTime = otherData.scheduledTime;
        if (otherData.techContact !== undefined) updateData.techContact = otherData.techContact;
        if (otherData.teamId !== undefined) updateData.teamId = otherData.teamId || null;
        if (otherData.directTeamName !== undefined) updateData.directTeam = otherData.directTeamName || null;
        if ((otherData as Record<string, unknown>).directTeam !== undefined) updateData.directTeam = (otherData as Record<string, unknown>).directTeam || null;

        // Auto-resolve teamId if contractorId is assigned without teamId
        const cIdStr = typeof updateData.contractorId === 'string' ? updateData.contractorId : null;
        if (cIdStr && !updateData.teamId) {
            const firstTeam = await prisma.contractorTeam.findFirst({
                where: { contractorId: cIdStr },
                select: { id: true, name: true }
            });
            if (firstTeam) {
                updateData.teamId = firstTeam.id;
                if (!updateData.directTeam) {
                    updateData.directTeam = firstTeam.name;
                }
            }
        }

        if (otherData.dropWireDistance !== undefined) {
            updateData.dropWireDistance = parseFloat(String(otherData.dropWireDistance || '0'));
        }

        // PAT Updates from UI
        if (otherData.sltsPatStatus) {
            updateData.sltsPatStatus = otherData.sltsPatStatus as import('@prisma/client').PatStatusEnum;
            if (otherData.sltsPatStatus === 'PAT_PASSED' && oldOrder.sltsPatStatus !== 'PAT_PASSED') {
                updateData.sltsPatDate = new Date();
            }
        }
        if (otherData.opmcPatStatus) {
            updateData.opmcPatStatus = otherData.opmcPatStatus as import('@prisma/client').PatStatusEnum;
            if (otherData.opmcPatStatus === 'PAT_PASSED' && oldOrder.opmcPatStatus !== 'PAT_PASSED') {
                updateData.opmcPatDate = new Date();
            }
        }
        if (otherData.hoPatStatus) {
            updateData.hoPatStatus = otherData.hoPatStatus as import('@prisma/client').PatStatusEnum;
            if (otherData.hoPatStatus === 'PAT_PASSED' && oldOrder.hoPatStatus !== 'PAT_PASSED') {
                updateData.hoPatDate = new Date();
            }
        }


        // PAT approval alone is not invoice verification. A human engineer/SF
        // audit must call verify-invoicable after the financial/material
        // snapshot passes. Preserve an existing verified flag while all PAT
        // gates remain passed, but revoke it immediately if any PAT gate fails.
        const finalSltsPat = otherData.sltsPatStatus !== undefined ? otherData.sltsPatStatus : oldOrder.sltsPatStatus;
        const finalOpmcPat = otherData.opmcPatStatus !== undefined ? otherData.opmcPatStatus : oldOrder.opmcPatStatus;
        const finalHoPat = otherData.hoPatStatus !== undefined ? otherData.hoPatStatus : oldOrder.hoPatStatus;

        const allPatPassed = SODInvoicingService.determineInvoicableStatus(
            finalSltsPat as string | null | undefined,
            finalOpmcPat as string | null | undefined,
            finalHoPat as string | null | undefined
        );

        if (!allPatPassed) updateData.isInvoicable = false;

        return updateData;
    }

    /**
     * Is this status event newsworthy, or the same state re-asserted by a replaying feed?
     *
     * ServiceOrderStatusHistory is an event log and the Daily Operational Report counts it, so a
     * second row for the same state on the same Sri Lanka day is pure noise (defect O3: 3,056
     * inflated events in one day from 166 SODs the portal kept re-asserting). A repeat on a later
     * day is a genuine re-close after a reopen and is kept.
     */
    private static async isNewStatusEvent(
        db: typeof prisma | TransactionClient,
        serviceOrderId: UUID,
        status: string,
        statusDate: Date,
    ): Promise<boolean> {
        const last = await db.serviceOrderStatusHistory.findFirst({
            where: { serviceOrderId },
            orderBy: { createdAt: 'desc' },
            select: { status: true, statusDate: true },
        });
        if (!last) return true;
        if ((last.status as string) !== status) return true;
        return getSriLankaDayKey(last.statusDate) !== getSriLankaDayKey(statusDate);
    }

    /**
     * Post-update actions (History, Notifications, Stats)
     *
     * `actor` is the sync-authority identity of the writer (see sod-status-policy.ts). It travels on
     * the event so listeners can tell a real transition from a feed re-assertion; omitting it keeps
     * the historical behaviour for callers that predate the policy.
     */
    static async handlePostUpdate(
        oldOrder: { status: string | null; sltsStatus: string | null; statusDate: Date | null },
        serviceOrder: { id: UUID; status: string; sltsStatus: string; opmcId: UUID; soNum: string; returnReason: string | null },
        updateData: Prisma.ServiceOrderUncheckedUpdateInput,
        userId: string = 'SYSTEM',
        tx?: TransactionClient,
        actor?: SyncActor,
        historyAt?: Date
    ) {
        const db = tx || prisma;

        // Track status history if legacy status changed
        const legacyStatusChanged = !!serviceOrder.status && serviceOrder.status !== oldOrder.status;
        const legacyStatusDate = historyAt ?? (updateData.statusDate
            ? new Date(updateData.statusDate as string | Date)
            : (oldOrder.statusDate || new Date()));
        if (legacyStatusChanged && await this.isNewStatusEvent(db, serviceOrder.id, serviceOrder.status, legacyStatusDate)) {
            await ServiceOrderRepository.createStatusHistory({
                serviceOrderId: serviceOrder.id,
                status: serviceOrder.status as ServiceOrderStatus,
                statusDate: legacyStatusDate
            }, tx || prisma);
        }

        // Track sltsStatus transitions (effective routing field) — skip exact duplicate of legacy row
        const sltsStatusChanged = serviceOrder.sltsStatus !== oldOrder.sltsStatus;
        const sltsStatusDate = historyAt ?? (updateData.statusDate
            ? new Date(updateData.statusDate as string | Date)
            : (updateData.completedDate ? new Date(updateData.completedDate as string | Date) : new Date()));
        if (sltsStatusChanged && (!legacyStatusChanged || serviceOrder.sltsStatus !== serviceOrder.status)
            && await this.isNewStatusEvent(db, serviceOrder.id, serviceOrder.sltsStatus, sltsStatusDate)) {
            await ServiceOrderRepository.createStatusHistory({
                serviceOrderId: serviceOrder.id,
                status: serviceOrder.sltsStatus as ServiceOrderStatus,
                statusDate: sltsStatusDate
            }, tx || prisma);
        }

        if (serviceOrder.sltsStatus !== oldOrder.sltsStatus) {
            void (async () => {
                const [e] = await safe(eventBus.publish('sod.status_changed', {
                    serviceOrderId: serviceOrder.id,
                    soNum: serviceOrder.soNum,
                    opmcId: serviceOrder.opmcId,
                    oldStatus: oldOrder.sltsStatus || 'PENDING',
                    newStatus: serviceOrder.sltsStatus,
                    returnReason: serviceOrder.returnReason,
                    userId,
                    actor
                }));
                if (e) {
                    console.error('[LIFECYCLE-EVENT] Failed to publish status change event:', e);
                }
            })();
        }
    }

    /**
     * Batch-seed the birth status-history events for freshly `createMany`'d SODs (D-M7 / Ryan S3).
     *
     * A row created by `createMany` never passes through `applySodStatus`/`handlePostUpdate`, so
     * without this it carries no ServiceOrderStatusHistory event and day-level reporting undercounts
     * the SOD on the day it was first observed. This replaces the previous 2N sequential round-trips
     * (an `isNewStatusEvent` findFirst plus a create per row) with ONE findMany of the resolved ids'
     * existing history plus ONE `createMany({ skipDuplicates: true })` - creates/day reach ~3,983
     * against the 15-session Supabase pooler shared with the Vercel tier, so the round-trip count
     * matters. The per-(status, Sri Lanka day) dedupe is applied in memory against the fetched
     * history: that is the same rule `isNewStatusEvent` enforces and exactly the census invariant
     * "one history row per (SOD, status, SL day)". It deliberately does NOT publish
     * `sod.status_changed` - a birth is not a transition the notification policy should announce, and
     * firing it here would double-notify (the bridge-sync born-row path suppresses it too - defect O2).
     *
     * D-C2 coupling: callers MUST pass `statusDate` = the row's ERP `createdAt` (the capture instant),
     * NOT the portal CON_STATUS_DATE. daily-report-activity.ts identifies the birth event by that
     * instant (statusDate === createdAt) and excludes it from the closure-evidence channel, so a
     * born-terminal SOD discovered today cannot flip completedToday/installClosedToday. Seeding with
     * the portal stamp instead would inflate the Daily Operational Report by ~255/day.
     *
     * Deliberate exclusions (Mark S2): the Excel import tier (sod.import.service.ts) and the BOM stub
     * tier (bom-invoice.service.ts) also bulk-create SOD rows, but they are non-sync/legacy paths that
     * do not feed the portal-driven Daily Report closure channel, so they are intentionally NOT seeded
     * here. Only the two portal sync feeds (per-RTOM sweep and COMPLETED_SLTS) seed birth events.
     *
     * @returns the number of history rows actually inserted.
     */
    static async seedBirthHistoryBatch(
        items: { serviceOrderId: UUID; status: string; statusDate: Date }[],
    ): Promise<number> {
        const valid = items.filter(i => SERVICE_ORDER_STATUS_VALUES.has(i.status));
        if (valid.length === 0) return 0;

        const ids = [...new Set(valid.map(i => i.serviceOrderId))];
        const existing = await primaryClient.serviceOrderStatusHistory.findMany({
            where: { serviceOrderId: { in: ids } },
            select: { serviceOrderId: true, status: true, statusDate: true },
        });
        const keyOf = (serviceOrderId: string, status: string, statusDate: Date): string =>
            `${serviceOrderId}|${status}|${getSriLankaDayKey(statusDate)}`;

        const seen = new Set(existing.map(h => keyOf(h.serviceOrderId, h.status as string, h.statusDate)));
        const toInsert: { serviceOrderId: string; status: ServiceOrderStatus; statusDate: Date }[] = [];
        for (const item of valid) {
            const key = keyOf(item.serviceOrderId, item.status, item.statusDate);
            if (seen.has(key)) continue;
            seen.add(key);
            toInsert.push({
                serviceOrderId: item.serviceOrderId,
                status: item.status as ServiceOrderStatus,
                statusDate: item.statusDate,
            });
        }
        if (toInsert.length === 0) return 0;

        const result = await primaryClient.serviceOrderStatusHistory.createMany({
            data: toInsert,
            skipDuplicates: true,
        });
        return result.count;
    }

    /**
     * Toggle / Mark an existing Work Order (CREATE, CREATE-UPGRD, SAME_NO, etc.) as Offline.
     * IMPORTANT: Never changes serviceType (FTTH, LTE, PSTN) or orderType.
     */
    static async toggleOfflineWorkOrder(id: string, isOffline: boolean, offlineReference?: string, reason?: string) {
        const existing = await ServiceOrderRepository.findById(id);
        if (!existing) throw AppError.notFound('Service order not found');

        const updated = await ServiceOrderRepository.update(id, {
            isOfflineWorkOrder: isOffline,
            offlineReference: offlineReference || (isOffline ? `OFFLINE-WO-${Date.now()}` : null),
            comments: reason ? `${existing.comments || ''}\n[OFFLINE FLAG]: ${reason}` : existing.comments
        });

        return updated;
    }

    /**
     * Get paginated offline work orders
     */
    static async getOfflineOrders(page: number = 1, limit: number = 50, opmcId?: string | null, status?: string | null, accessibleOpmcs?: string[]) {
        const whereClause: Record<string, unknown> = {
            isOfflineWorkOrder: true
        };

        // Tri-state OPMC isolation: undefined = admin/global; [] = deny all;
        // client opmcId is intersected with the resolved scope.
        if (accessibleOpmcs !== undefined) {
            if (opmcId && opmcId !== 'ALL') {
                whereClause.opmcId = accessibleOpmcs.includes(opmcId)
                    ? opmcId
                    : '00000000-0000-0000-0000-000000000000';
            } else {
                whereClause.opmcId = accessibleOpmcs.length > 0
                    ? { in: accessibleOpmcs }
                    : '00000000-0000-0000-0000-000000000000';
            }
        } else if (opmcId && opmcId !== 'ALL') {
            whereClause.opmcId = opmcId;
        }

        if (status && status !== 'ALL') {
            whereClause.sltsStatus = status;
        }

        const [total, orders] = await prisma.$transaction([
            prisma.serviceOrder.count({ where: whereClause }),
            prisma.serviceOrder.findMany({
                where: whereClause,
                include: {
                    opmc: { select: { id: true, rtom: true, name: true } },
                    contractor: { select: { id: true, name: true } },
                    team: { select: { id: true, name: true } },
                    materialUsage: {
                        select: {
                            id: true,
                            itemId: true,
                            quantity: true,
                            unitPrice: true
                        }
                    }
                },
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit
            })
        ]);

        return { total, orders, page, limit, totalPages: Math.ceil(total / limit) };
    }

    /**
     * Register a new manual offline order
     */
    static async registerOfflineOrder(data: {
        soNum: string;
        rtom: string;
        opmcId: UUID;
        customerName?: string;
        voiceNumber?: string;
        serviceType: string;
        orderType: string;
        sltsStatus: ServiceOrderStatus;
        dropWireDistance: number;
        contractorId?: string;
        teamId?: string;
        offlineReference?: string;
        comments?: string;
        completedDate?: Date;
    }) {
        const compDate = data.completedDate || new Date();

        // Compute Rates using Rate Matrix & SODRevenueConfig
        const rates = await SODInvoicingService.calculateAmounts(data.rtom, data.dropWireDistance, {
            serviceType: data.serviceType,
            completedDate: compDate
        });

        const order = await prisma.serviceOrder.create({
            data: {
                soNum: data.soNum,
                rtom: data.rtom,
                opmcId: data.opmcId,
                customerName: data.customerName || 'Offline Contractor Entry',
                voiceNumber: data.voiceNumber,
                serviceType: data.serviceType,
                orderType: data.orderType,
                status: data.sltsStatus,
                sltsStatus: data.sltsStatus,
                completedDate: compDate,
                installClosedAt: data.sltsStatus === 'INSTALL_CLOSED' ? compDate : null,
                dropWireDistance: data.dropWireDistance,
                revenueAmount: rates.revenueAmount,
                contractorAmount: rates.contractorAmount,
                contractorId: data.contractorId || null,
                teamId: data.teamId || null,
                comments: data.comments || 'Registered via Offline Work Order Entry Portal',
                isOfflineWorkOrder: true,
                isManualEntry: true,
                offlineReference: data.offlineReference || `OFFLINE-WO-${Date.now()}`
            }
        });

        await ServiceOrderRepository.createStatusHistory({ serviceOrderId: order.id, status: data.sltsStatus, statusDate: compDate }, prisma);

        return order;
    }

    /**
     * Centralized mapper for External Status (ISHAMP/Excel) to Internal SLTS Status
     */
    static mapExternalStatusToSltsStatus(externalStatus: string): 'INPROGRESS' | 'ASSIGNED' | 'COMPLETED' | 'PROV_CLOSED' | 'INSTALL_CLOSED' | 'RETURN' {
        const rawUpper = (externalStatus || '').toUpperCase().trim();
        const compact = rawUpper.replace(/[\s_-]/g, '');

        if (compact === 'INSTALLCLOSED') {
            return 'INSTALL_CLOSED';
        }
        if (compact === 'PROVCLOSED') {
            return 'PROV_CLOSED';
        }

        const isPatRejection = rawUpper.includes('PAT') || rawUpper.includes('OPMC_REJECT') || rawUpper.includes('HO_REJECT');

        // Portal assignment flag (ASSIGN/ASSIGNED) mirrors verbatim: the pending
        // tables must display ASSIGNED as ASSIGNED, not collapse it into INPROGRESS.
        if (compact === 'ASSIGN' || compact === 'ASSIGNED') {
            return 'ASSIGNED';
        }
        
        // A PAT result (PAT_REJECTED, PAT_OPMC_REJECTED, OPMC_PAT_SKIP, HO_REJECTED ...) only exists for an order whose work
        // is done, so it is a completion. These fell through to INPROGRESS and left 24 finished orders on the Pending list.
        if ((SOD_EXTERNAL_COMPLETION_STATUSES as readonly string[]).includes(rawUpper) || compact === 'COMPLETED' || isPatRejection) {
            return 'COMPLETED';
        } else if (rawUpper === 'RETURN_PENDING' || compact === 'RETURNPENDING') {
            // BUSINESS RULE: every portal RETURN_PENDING (return request raised) must
            // present as RETURN in the ERP immediately. Explicit branch - never rely on
            // the includes('RETURN') fallback, which silently absorbs unknown variants.
            return 'RETURN';
        } else if (!isPatRejection && ((SOD_RETURN_STATUSES as readonly string[]).includes(rawUpper) || rawUpper.includes('RETURN') || rawUpper.includes('CANCEL'))) {
            return 'RETURN';
        }
        return 'INPROGRESS';
    }
}
