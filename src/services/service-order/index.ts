import { AppError } from '@/lib/error';
import { ServiceOrder, Prisma } from '@prisma/client';
import { TransactionClient } from '@/types/inventory/inventory-service.types';
import { UUID } from '@/types/common';
import { SODInvoicingService } from './sod.invoicing.service';
import { SODMaterialService } from './sod.material.service';
import { SODLifecycleService } from './sod.lifecycle.service';
import { SODSyncService } from './sod.sync.service';
import { LedgerService } from '../finance/ledger.service';
import { SODQueryService } from './sod.query.service';
import { SODImportService } from './sod.import.service';
import { GetServiceOrdersParams, ServiceOrderUpdateData } from '@/types/service-order/sod-sync.types';
import { ServiceOrderRepository } from '@/repositories/service-order.repository';
import { prisma } from '@/lib/prisma';
import { resolveOpmcScope } from '@/lib/opmc-scope';
import { validateSodForInvoicing } from './sod-financial-validation';
import { isValidUuid } from '@/lib/uuid';
import type { SyncActor } from '@/lib/constants/sod-status-policy';
import { applySodStatus } from './sync/sod-status.writer';

/**
 * Which authority a status write arriving through this facade is asserting.
 *
 * `userId` doubles as an audit marker for system callers, and a marker is not a person. Handing every
 * non-UUID marker the flat 'API' actor granted them policy rule 7 (humans and integrations are always
 * allowed), which is exactly how a background job could reopen a row the portal had closed. The
 * markers that actually call this facade are named here; anything unknown stays 'API', because an
 * unlabelled integration cannot be told apart from a privileged one and a wrong portal label would
 * refuse legitimate writes.
 */
function statusActorFor(userId?: string): SyncActor {
    if (userId && isValidUuid(userId)) return 'USER';
    if (userId === 'SYSTEM_AUTO_COMPLETE') return 'AUTO_COMPLETE';
    if (userId === 'SYNC_SERVICE') return 'PORTAL_SWEEP';
    return 'API';
}

/**
 * ServiceOrderService (Facade)
 * ----------------------------
 * This class acts as a facade, delegating specific SOD logic to specialized sub-services.
 */
export class ServiceOrderService {

    /**
     * Get all service orders with filtering and sorting
     */
    static async getServiceOrders(_userId: string, params: GetServiceOrdersParams) {
        // OPMC scope is capability-based. User.role is compatibility data and
        // must never decide whether a caller receives global SOD visibility.
        const accessibleOpmcs = await resolveOpmcScope(_userId, 'sod');
        if (accessibleOpmcs !== undefined) {
            params.accessibleOpmcs = accessibleOpmcs;
        }
        return SODQueryService.getServiceOrders(params);
    }

    /**
     * Get assigned service orders for a contractor with search, filter, and pagination
     */
    static async getContractorAssignedSODs(params: {
        contractorId: string;
        search?: string;
        sltsStatus?: string;
        teamId?: string;
        page?: number;
        limit?: number;
    }) {
        return SODQueryService.getContractorAssignedSODs(params);
    }

    /**
     * Get a service order by soNum with full details
     */
    static async getServiceOrderBySoNum(soNum: string) {
        return SODQueryService.getServiceOrderBySoNum(soNum);
    }

    /**
     * Bulk Import from Excel
     */
    static async bulkImportServiceOrders(rtom: string, data: Record<string, unknown>[], opmcId: UUID) {
        return SODImportService.bulkImportServiceOrders(rtom, data, opmcId);
    }

    /**
     * Update Service Order (Status Change, Completion, Material Usage, etc.)
     */
    static async updateServiceOrder(id: string, data: ServiceOrderUpdateData, userId?: string): Promise<ServiceOrder> {
        if (!id) throw AppError.badRequest('ID_REQUIRED');

        const oldOrder = await ServiceOrderRepository.findById(id, { materialUsage: true });
        if (!oldOrder) throw AppError.badRequest('ORDER_NOT_FOUND');

        // 0. REGIONAL OWNERSHIP CHECK (fail-closed)
        // Non-admin users may only modify SODs inside their accessible OPMCs.
        // The database-backed admin.rbac capability is unrestricted. System integrations
        // (audit markers like 'SYNC_SERVICE' with no DB user record) bypass.
        // Non-UUID system markers must skip the lookup entirely — User.id is
        // @db.Uuid, so passing a marker string makes Prisma throw instead of
        // returning null (breaks sync workers / automation endpoints).
        if (userId && isValidUuid(userId)) {
            const accessibleIds = await resolveOpmcScope(userId, 'sod');
            if (accessibleIds !== undefined) {
                if (!oldOrder.opmcId || !accessibleIds.includes(oldOrder.opmcId)) {
                    throw AppError.forbidden('Service order is outside your OPMC access');
                }
            }
        }

        // 0.5 A person finishing an order must say which contractor did the work: no order is completed without one.
        // (System writers such as the portal sync have no person behind them and record what the portal says; those orders show a
        // "No contractor" mark and are fixed from the list.)
        if (userId && isValidUuid(userId) && (data.sltsStatus === 'COMPLETED' || data.sltsStatus === 'INSTALL_CLOSED') && oldOrder.sltsStatus !== data.sltsStatus) {
            const contractorAfter = data.contractorId !== undefined ? data.contractorId : oldOrder.contractorId;
            if (!contractorAfter) {
                throw AppError.badRequest('Assign the contractor who did the work before completing the order');
            }
        }

        // 1. UNIQUE CONSTRAINT PROTECTION
        const collisionId = await SODLifecycleService.validateStatusTransition(id, oldOrder.soNum, data.status, oldOrder.status);
        if (collisionId) {
            console.warn(`[PATCH] Status collision detected for ${oldOrder.soNum}. Redirecting update.`);
            return this.updateServiceOrder(collisionId, { ...data, status: undefined }, userId);
        }

        // 2. Prepare Update Data (validation, enum guards, derivation, field mapping)
        const prepared = await SODLifecycleService.prepareStatusTransition(oldOrder, data);

        // 2.5 Status ownership
        // `sltsStatus`, `status`, `completedDate`, `returnReason`, `statusDate` belong to the single
        // status writer (defect O10: four independent writers, each with a partial rule set, which is
        // how a SOD ended up oscillating every tick). Pull them out of the prepared payload here so
        // nothing below can write them a second time, and hand them to `applySodStatus` inside the
        // transaction. The human-evidence process gate moved with them: it is evaluated once, in the
        // writer, against the real (entityType, fromStatus, toStatus) triple, and a GATE_STARTED
        // verdict refuses the status write instead of silently deleting columns (defects O4, O5, O6).
        const {
            sltsStatus: intentSltsStatus,
            status: intentStatus,
            completedDate: intentCompletedDate,
            returnReason: intentReturnReason,
            statusDate: intentStatusDate,
            ...updateData
        } = prepared;
        const hasStatusIntent = intentSltsStatus !== undefined || intentStatus !== undefined
            || intentCompletedDate !== undefined || intentReturnReason !== undefined;
        const asDateValue = (v: unknown): Date | null => {
            if (v === null || v === undefined) return null;
            if (v instanceof Date) return v;
            if (typeof v === 'string' || typeof v === 'number') return new Date(v);
            return null;
        };

        // 2.6 Drop wire distance: when the form sends the drop wire as material (F1 outdoor + G1 indoor) and no distance,
        // the order's distance is that total (the sync fills it from the portal otherwise; revenue uses it below).
        if (updateData.dropWireDistance === undefined && Array.isArray(data.materialUsage)) {
            const dropWire = (data.materialUsage as Array<{ usageType?: string; quantity?: unknown }>)
                .filter((m) => m.usageType === 'USED_F1' || m.usageType === 'USED_G1')
                .reduce((t, m) => t + (Number(m.quantity) || 0), 0);
            if (dropWire > 0) updateData.dropWireDistance = dropWire;
        }

        // 3. Financial calculations
        const isCompleting = intentSltsStatus === 'COMPLETED' || (oldOrder.sltsStatus !== 'COMPLETED' && data.sltsStatus === 'COMPLETED');
        if (isCompleting) {
            const distance = (updateData.dropWireDistance as number) ?? oldOrder.dropWireDistance ?? 0;
            const poleCount = Array.isArray(data.erectedPoles)
                ? data.erectedPoles.length
                : await prisma.sODErectedPole.count({ where: { serviceOrderId: id } });
            const { revenueAmount, contractorAmount } = await SODInvoicingService.calculateAmounts(
                oldOrder.opmcId,
                distance,
                {
                    materialSource: data.materialSource ?? oldOrder.materialSource,
                    poleCount,
                    serviceType: oldOrder.serviceType,
                    completedDate: asDateValue(intentCompletedDate) ?? new Date(),
                }
            );
            updateData.revenueAmount = revenueAmount;
            updateData.contractorAmount = contractorAmount;
            // Completion creates/refreshes financial snapshots. It is not the
            // engineer's invoice verification step, so require verification
            // again after a completion transition.
            updateData.isInvoicable = false;
        }

        // 4. System specific manual updates (Snapshots) - Fetch before transaction
        // Priority: explicit payload > existing per-SOD snapshot > global config default.
        // Never overwrite an order's own materialSource with the global setting.
        const ALLOWED_MATERIAL_SOURCES = ['SLT', 'SLTS'];
        if (data.materialSource) {
            if (!ALLOWED_MATERIAL_SOURCES.includes(data.materialSource)) {
                throw AppError.badRequest(`INVALID_MATERIAL_SOURCE: must be one of ${ALLOWED_MATERIAL_SOURCES.join(', ')}`);
            }
            updateData.materialSource = data.materialSource;
        } else if (!oldOrder.materialSource) {
            const configs: { value: string }[] = await prisma.$queryRaw`SELECT value FROM "SystemConfig" WHERE key = 'OSP_MATERIAL_SOURCE' LIMIT 1`;
            const configuredSource = configs[0]?.value;
            updateData.materialSource = (configuredSource && ALLOWED_MATERIAL_SOURCES.includes(configuredSource)) ? configuredSource : 'SLT';
        }

        // 4.9 A person's material that differs from i-Shamp needs a reason (orders install-closed from December 2026)
        const materialByPerson = Array.isArray(data.materialUsage) && !!userId && isValidUuid(userId) && data.sltsStatus !== 'RETURN' && data.sltsStatus !== 'DISAPPEARED';
        if (materialByPerson) {
            const { SODPortalDeviationService } = await import('./sod-portal-deviation.service');
            await SODPortalDeviationService.assertReason(id, data.materialUsage!, data.materialDeviationReason);
        }

        // 5. TRANSACTIONAL DATABASE UPDATE
        const finalOrder = await prisma.$transaction(async (tx: TransactionClient) => {
            // IF COMMENT IS UPDATED, CREATE A HISTORY RECORD
            if (data.comments) {
                await ServiceOrderRepository.createComment({
                    serviceOrderId: id,
                    comment: data.comments,
                    // authorId is a UUID FK to User — system actors (SYNC_SERVICE,
                    // BRIDGE_SYNC) have no User row and must not crash the comment write
                    authorId: userId && isValidUuid(userId) ? userId : undefined
                }, tx);
            }

            // GAP 1 FIX: Rollback material usage INSIDE the transaction when status is RETURN.
            // This ensures atomic consistency — if rollback fails, the status update is also rolled back.
            // DISAPPEARED gives the material back like RETURN does: the connection never completed
            const isTransitioningToReturn = (data.sltsStatus === 'RETURN' && oldOrder.sltsStatus !== 'RETURN') || (data.sltsStatus === 'DISAPPEARED' && oldOrder.sltsStatus !== 'DISAPPEARED');
            if (isTransitioningToReturn) {
                await SODMaterialService.rollbackMaterialUsage(tx, id, userId || 'SYSTEM');
                // Reversal entry in General Ledger
                await LedgerService.rollbackSodTransaction(tx, id);
            }

            // Material usage processing (only on COMPLETED, not on RETURN)
            const hasMaterialUpdate = (data.materialUsage && Array.isArray(data.materialUsage));

            // CPE serials from the SLT CPE Locator (docs/plans/cpe-serial-locator.md, phase 2): a person completing the order (or correcting a
            // completed one) installs the ONT / STB serials that SLT issued to the contractor, as material lines of the CPE item; the customer's
            // existing device kept on an upgrade moves to this order; an RTOM that enforces refuses any other serial.
            let cpeReuse: Awaited<ReturnType<typeof import('../inventory/cpe-serial.service').CpeSerialService.planForOrder>>['reuse'] = [];
            const finishing = (data.sltsStatus ?? oldOrder.sltsStatus) === 'COMPLETED';
            if (hasMaterialUpdate && !isTransitioningToReturn && finishing && userId && isValidUuid(userId)) {
                const { CpeSerialService } = await import('../inventory/cpe-serial.service');
                const { orderSerialInputs, orderSerialRefusal } = await import('@/lib/cpe-serial-rules');
                const cpeContractor = (data.contractorId || (updateData.contractorId as string | null) || oldOrder.contractorId) as string | null;
                const inputs = orderSerialInputs(
                    data.ontSerialNumber ?? oldOrder.ontSerialNumber, data.ontType === 'EXISTING',
                    Array.isArray(data.iptvSerialNumbers) ? data.iptvSerialNumbers : [], data.stbType === 'EXISTING',
                );
                const cpe = await CpeSerialService.planForOrder(tx, {
                    id, soNum: oldOrder.soNum, opmcId: oldOrder.opmcId, rtom: oldOrder.rtom, voiceNumber: oldOrder.voiceNumber, iptv: oldOrder.iptv,
                }, cpeContractor, inputs);
                if (cpe.enforcement === 'ENFORCE' && cpe.plan.problems.length > 0) throw AppError.badRequest(orderSerialRefusal(cpe.plan.problems));
                // the form may send back the CPE lines of an earlier save: they are rebuilt from the serials, never doubled
                data.materialUsage = [...data.materialUsage!.filter((m) => !cpe.cpeItemIds.includes(m.itemId)), ...cpe.installLines];
                cpeReuse = cpe.reuse;
                // serials still in the RTOM's store go to the order's contractor first (MIN), so the install line finds them with the contractor
                const fromStore = cpe.plan.install.map((p) => p.serial).filter((s) => cpe.installLines.some((l) => l.serialNumber === s));
                await CpeSerialService.issueFromRtomStore(tx, { opmcId: oldOrder.opmcId }, cpeContractor, fromStore, userId);
            }

            if (hasMaterialUpdate && !isTransitioningToReturn) {
                const { InventoryService } = await import('../inventory');
                const contractorId = (data.contractorId || (updateData.contractorId as string | null) || oldOrder.contractorId) as string | null;

                // Rollback old GL consumption if the order was already completed
                if (oldOrder.sltsStatus === 'COMPLETED') {
                    await LedgerService.rollbackSodTransaction(
                        tx,
                        id,
                        `Reversal for Material Adjustment on SOD: ${id}`,
                        ['SOD_CONSUMPTION']
                    );
                }

                const materialUpdate = await SODMaterialService.processMaterialUsage(
                    tx, id, oldOrder.opmcId, contractorId, data.materialUsage!, InventoryService, userId
                );
                updateData.materialUsage = materialUpdate;
                // Material changes invalidate the prior invoice snapshot, and the approvals that were given on it.
                updateData.isInvoicable = false;
            }
            if (cpeReuse.length > 0) {
                const { CpeSerialService } = await import('../inventory/cpe-serial.service');
                await CpeSerialService.applyReuse(tx, { id, opmcId: oldOrder.opmcId }, cpeReuse, userId ?? null);
            }

            // Save collected CPEs (old devices taken from the customer): rows already on a Collected CPE Handing Over Form are kept
            if (data.collectedCpes && Array.isArray(data.collectedCpes)) {
                const contractorId = (data.contractorId || (updateData.contractorId as string | null) || oldOrder.contractorId) as string | null;
                if (contractorId) {
                    const { CpeSerialService } = await import('../inventory/cpe-serial.service');
                    await CpeSerialService.recordCollected(tx, { id, opmcId: oldOrder.opmcId, voiceNumber: oldOrder.voiceNumber }, contractorId, data.collectedCpes, userId && isValidUuid(userId) ? userId : null);
                }
            }
            // Save erected poles
            if (data.erectedPoles !== undefined) {
                const erectedPoles = data.erectedPoles;

                await tx.sODErectedPole.deleteMany({
                    where: { serviceOrderId: id }
                });
                if (erectedPoles && erectedPoles.length > 0) {
                    await tx.sODErectedPole.createMany({
                        data: erectedPoles.map(p => ({
                            serviceOrderId: id,
                            poleType: p.poleType,
                            poleNumber: p.poleNumber
                        }))
                    });
                }
            }
            // Save IPTV serials relationally
            if (data.iptvSerialNumbers !== undefined) {
                const rawSerials = data.iptvSerialNumbers;
                const serials: string[] = Array.isArray(rawSerials)
                    ? rawSerials
                    : typeof rawSerials === 'string' || typeof rawSerials === 'number'
                        ? String(rawSerials).split(',').map(s => s.trim()).filter(Boolean)
                        : [];

                await tx.sODIptvSerial.deleteMany({
                    where: { serviceOrderId: id }
                });
                if (serials.length > 0) {
                    await tx.sODIptvSerial.createMany({
                        data: serials.map(sn => ({
                            serviceOrderId: id,
                            serialNumber: sn
                        })),
                        skipDuplicates: true
                    });
                }
            }

            // Status identity is written by the single door, inside this transaction: the RETURN
            // material rollback above and the ledger postings below then all observe one atomic view
            // of the row, and history/event emission follows the real stored delta.
            const statusWrite = hasStatusIntent ? await applySodStatus({
                sodId: id,
                soNum: oldOrder.soNum,
                opmcId: oldOrder.opmcId,
                next: {
                    // `prepared` is a Prisma update-input object, so each field type also admits a
                    // nested field-operations value. prepareStatusTransition only ever writes scalars
                    // here; the writer's intent contract is the narrower one.
                    sltsStatus: intentSltsStatus as string | null | undefined,
                    status: intentStatus as string | null | undefined,
                    completedDate: intentCompletedDate as Date | string | null | undefined,
                    returnReason: intentReturnReason as string | null | undefined,
                },
                anchor: asDateValue(intentStatusDate) ?? asDateValue(intentCompletedDate),
                actor: statusActorFor(userId),
                reason: 'MANUAL_UPDATE',
                actorUserId: userId,
                gatePayload: { ...updateData, sltsStatus: intentSltsStatus, status: intentStatus } as Record<string, unknown>,
                tx,
            }) : null;

            // Database update via Repository (Single Update) - non-status columns only
            const updatedOrder = await ServiceOrderRepository.update(id, updateData, tx);

            // console.log("=== SOD DEBUG STATE ===");
            // console.log("updatedOrder.sltsStatus:", updatedOrder.sltsStatus);
            // console.log("oldOrder.sltsStatus:", oldOrder.sltsStatus);
            // console.log("hasMaterialUpdate:", hasMaterialUpdate);

            // Log material consumption & revenue in General Ledger on completion or adjustment
            const isCompletingNow = (updatedOrder.sltsStatus === 'COMPLETED' && oldOrder.sltsStatus !== 'COMPLETED');
            const isCompletedAdjustment = (updatedOrder.sltsStatus === 'COMPLETED' && oldOrder.sltsStatus === 'COMPLETED' && hasMaterialUpdate);

            if (isCompletingNow || isCompletedAdjustment) {
                // Use DB function fn_sod_total_material_cost() for atomic aggregation
                // Replaces JS .reduce() - runs entirely in PostgreSQL
                const costResult = await tx.$queryRaw<[{ total: string }]>`
                    SELECT fn_sod_total_material_cost(${id}::uuid) as total
                `;
                const totalSodMaterialCost = new Prisma.Decimal(costResult[0].total);
                
                // DR COGS, CR Inventory
                await LedgerService.logSodConsumption(
                    tx,
                    id,
                    totalSodMaterialCost.toNumber(),
                    undefined,
                    isCompletedAdjustment
                        ? { idempotencyKey: `SOD_CONSUMPTION_${id}_REVISION_${updatedOrder.updatedAt.getTime()}` }
                        : undefined
                );
                
                // Only post revenue once on transition to Completed
                if (isCompletingNow && updatedOrder.revenueAmount) {
                    await LedgerService.logSodRevenue(tx, id, new Prisma.Decimal(updatedOrder.revenueAmount).toNumber());
                }

                // Accrue Contractor Payable/Expense once on transition to Completed
                if (isCompletingNow && updatedOrder.contractorAmount) {
                    const contractor = updatedOrder.contractorId 
                        ? await tx.contractor.findUnique({ where: { id: updatedOrder.contractorId } })
                        : null;
                    const contractorName = contractor?.name || 'Unknown Contractor';
                    await LedgerService.logContractorAccrual(tx, id, new Prisma.Decimal(updatedOrder.contractorAmount).toNumber(), contractorName);
                }
            }

            // Post-update actions. The status columns were already recorded by the writer, so it is
            // handed the pre-write status view as the "old" order: it sees no status delta and does
            // not publish `sod.status_changed` a second time for one transition (defect O2).
            await SODLifecycleService.handlePostUpdate(
                statusWrite?.previous ? { ...oldOrder, ...statusWrite.previous } : oldOrder,
                updatedOrder,
                updateData,
                userId,
                tx
            );

            return updatedOrder;
        }, {
            // A completion with many material lines (each picked FIFO, some adding an assumed opening balance) can pass 20 s;
            // the approval path already allows 60 s for the same work.
            timeout: 60_000, maxWait: 10_000
        });

        // History of what was saved, by whom. A failure here must not undo the save that already happened.
        if (materialByPerson) {
            const { SODPortalDeviationService } = await import('./sod-portal-deviation.service');
            await SODPortalDeviationService.recordErpSave(id, userId!, data.materialDeviationReason, data.existingMaterial)
                .catch((err) => console.error('[SOD] Material history could not be recorded for', id, err));
        }

        // 6. Audit Logging
        if (userId) {
            try {
                const { AuditService } = await import('@/services/audit/audit.service');
                await AuditService.log({
                    userId,
                    action: 'PATCH_UPDATE',
                    entity: 'ServiceOrder',
                    entityId: id,
                    oldValue: oldOrder,
                    newValue: finalOrder
                });
            } catch (e) {
                console.error('Audit logging failed:', e);
            }
        }

        // Material was entered on an order whose photos are already checked: it may now have everything it needs to be passed.
        if (userId && isValidUuid(userId) && data.materialUsage && Array.isArray(data.materialUsage)) {
            try {
                const { SodApprovalService } = await import('./sod-approval.service');
                const fresh = await prisma.serviceOrder.findUnique({ where: { id }, select: { photosCheckedAt: true } });
                if (fresh?.photosCheckedAt) await SodApprovalService.approve(userId, [id], undefined, undefined);
            } catch (e) {
                console.error('Passing the order after the material was entered failed:', e);
            }
        }

        return finalOrder;
    }

    // --- SYNC METHODS delegated to SODSyncService ---
    static async syncPatResults(opmcId: UUID, rtom: string) {
        return SODSyncService.syncPatResults(opmcId, rtom);
    }

    static async syncHoApprovedResults() {
        return SODSyncService.syncHoApprovedResults();
    }

    static async syncHoRejectedResults() {
        return SODSyncService.syncHoRejectedResults();
    }

    static async syncAllOpmcs(offset: number = 0, limit: number = 15) {
        return SODSyncService.syncAllOpmcs(offset, limit);
    }

    /** Rotating PENDING_SLTS intake for one date range (admin/manual ranged re-pull). */
    static async syncPendingIntake(rtom: string, startDate: string, endDate: string) {
        return SODSyncService.syncPendingIntake(rtom, startDate, endDate);
    }

    /** Pending-sync tick: per-RTOM sweep on a persistent worker, inline slice on serverless. */
    static async runPendingSyncTick() {
        return SODSyncService.runPendingSyncTick();
    }

    /**
     * One traced body for the bucket cadences, shared by the queue worker and the serverless inline
     * slice. Whichever path runs it, the pass writes exactly one SyncRun row per feed.
     */
    static async runPeriodicTask(type: 'PERIODIC_COMPLETED_SYNC' | 'PERIODIC_GLOBAL_SYNC' | 'PERIODIC_RETURN_SYNC' | 'PERIODIC_OPMC_PAT_SYNC' | 'PERIODIC_PORTAL_MATERIAL_SYNC'): Promise<unknown> {
        return SODSyncService.runPeriodicTask(type);
    }

    /**
     * The one scheduled call. Queues the tick when a worker exists to drain it, otherwise runs the
     * tick inline within the function budget - see SODSyncService.runCronTick.
     */
    static async runCronTick(): Promise<Record<string, unknown>> {
        return SODSyncService.runCronTick();
    }

    /**
     * Queue-level RTOM sweep: seeds one single-RTOM job per RTOM for the next window so every
     * RTOM's live worklist refreshes on that cadence without changing any cron frequency.
     */
    static async scheduleRtomSweep(windowMs?: number) {
        return SODSyncService.scheduleRtomSweep(windowMs);
    }

    /** Continuation hop: re-seed one RTOM's own next sweep window (keeps its stagger slot). */
    static async rescheduleRtomSweep(opmcId: string, rtom: string, windowMs?: number, slotMs?: number) {
        return SODSyncService.rescheduleRtomSweep(opmcId, rtom, windowMs, slotMs);
    }

    /**
     * G3 resilience: re-assert the 20/30-minute bucket and wall-clock daily cadences from the
     * self-chaining RTOM sweep hop, so a missed external Master Tick cannot silently stop them.
     * Idempotent by deterministic job id; adds no second clock and changes no cadence.
     */
    static async reassertTickCadences() {
        return SODSyncService.reassertTickCadences();
    }

    /** Repair stale ERP workflow statuses on portal-confirmed terminal rows. */
    static async selfHealTerminalStatuses() {
        return SODSyncService.selfHealTerminalStatuses();
    }

    static async syncReturnReasons(maxRtoms: number = 4) {
        return SODSyncService.syncReturnReasons(maxRtoms);
    }

    static async updateGlobalSyncStats(incremental: { created?: number; updated?: number; failed?: number }) {
        return SODSyncService.updateGlobalSyncStats(incremental);
    }

    static async syncServiceOrders(opmcId: UUID, rtom: string) {
        return SODSyncService.syncServiceOrders(opmcId, rtom);
    }

    static async getExtensionRawData(soNum: string) {
        return SODQueryService.getExtensionRawData(soNum);
    }

    static async getPatResults(params: {
        page?: number;
        limit?: number;
        search?: string;
        status?: string;
        rtom?: string;
        region?: string;
        startDate?: string;
        endDate?: string;
        accessibleRtoms?: string[];
    }) {
        return SODQueryService.getPatResults(params);
    }

    static async getOspFtthItems() {
        return SODQueryService.getOspFtthItems();
    }

    static async bulkImportLegacyServiceOrders(
        rows: Parameters<typeof SODImportService.bulkImportLegacyServiceOrders>[0], 
        skipMaterials?: boolean
    ) {
        return SODImportService.bulkImportLegacyServiceOrders(rows, skipMaterials);
    }
 
    static async bridgeSync(payload: Parameters<typeof SODSyncService.bridgeSync>[0]) {
        return SODSyncService.bridgeSync(payload);
    }

    /**
     * One-off maintenance script to fix completed dates
     */
    static async fixDates(execute: boolean) {
        const targetTime = new Date('2026-01-28T18:30:00.000Z');

        const suspectOrders = await prisma.serviceOrder.findMany({
            where: {
                status: 'COMPLETED',
                completedDate: {
                    gte: targetTime
                }
            },
            select: {
                id: true,
                soNum: true,
                opmcId: true,
                completedDate: true,
                updatedAt: true
            }
        });

        if (!execute) {
            return {
                message: "Dry Run: Found suspect orders. Add '?execute=true' to apply fix.",
                count: suspectOrders.length,
                samples: suspectOrders.slice(0, 5).map(o => ({
                    soNum: o.soNum,
                    currentDate: o.completedDate,
                    proposedFix: o.completedDate ? new Date(o.completedDate.getTime() - 330 * 60000) : null
                }))
            };
        }

        let fixedCount = 0;
        for (const order of suspectOrders) {
            if (order.completedDate) {
                const newDate = new Date(order.completedDate.getTime() - 330 * 60000);

                // `completedDate` is one of the writer's owned columns. A raw update here used to
                // re-stamp a completion date behind the writer's back; routed through the door, the
                // write carries no status delta, so it produces neither a history row nor an event.
                await applySodStatus({
                    sodId: order.id,
                    soNum: order.soNum ?? order.id,
                    opmcId: order.opmcId,
                    next: { completedDate: newDate },
                    anchor: null,
                    actor: 'API',
                    reason: 'MANUAL_DATE_FIX',
                });
                fixedCount++;
            }
        }

        return {
            success: true,
            message: "Successfully adjusted timestamps.",
            fixedCount
        };
    }

    /**
     * Test/Debug method for syncing a specific SO
     */
    static async debugSync(soNum: string) {
        const raw = await prisma.extensionRawData.findFirst({
            where: { soNum }
        });
        if (!raw) throw AppError.notFound('No raw data');

        await this.bridgeSync(raw.scrapedData as unknown as Parameters<typeof SODSyncService.bridgeSync>[0]);
        
        const so = await prisma.serviceOrder.findUnique({
            where: { soNum },
            select: { dropWireDistance: true, ontSerialNumber: true, teamId: true }
        });

        return so;
    }

    /**
     * Store Extension Raw Data
     */
    static async saveExtensionRawData(
        soNum: string | null,
        body: {
            currentUser?: string | null;
            activeTab?: string | null;
            url?: string | null;
            [key: string]: unknown;
        }
    ) {
        const scrapedJson = body as unknown as Prisma.InputJsonValue;
        if (soNum) {
            const existing = await prisma.extensionRawData.findFirst({
                where: { soNum: soNum }
            });

            if (existing) {
                return prisma.extensionRawData.update({
                    where: { id: existing.id },
                    data: {
                        sltUser: body.currentUser || null,
                        activeTab: body.activeTab || null,
                        url: body.url || null,
                        scrapedData: scrapedJson,
                    }
                });
            } else {
                return prisma.extensionRawData.create({
                    data: {
                        soNum: soNum,
                        sltUser: body.currentUser || null,
                        activeTab: body.activeTab || null,
                        url: body.url || null,
                        scrapedData: scrapedJson,
                    }
                });
            }
        } else {
            return prisma.extensionRawData.create({
                data: {
                    soNum: null,
                    sltUser: body.currentUser || null,
                    activeTab: body.activeTab || null,
                    url: body.url || null,
                    scrapedData: scrapedJson,
                }
            });
        }
    }

    static async getExtensionLogs() {
        return prisma.extensionRawData.findMany({
            orderBy: { updatedAt: 'desc' },
            take: 100
        });
    }

    static async clearExtensionLogs() {
        return prisma.extensionRawData.deleteMany({});
    }

    /**
     * Mark SODs as invoicable after engineer verification
     */
    static async verifyInvoicable(sodIds: string[], userId: string, notes?: string, opts: { lenient?: boolean } = {}) {
        const sods = await prisma.serviceOrder.findMany({
            where: {
                id: { in: sodIds },
                OR: [
                    { sltsStatus: 'COMPLETED' },
                    { status: { in: ['COMPLETED', 'INSTALL_CLOSED', 'PROV_CLOSED'] } }
                ]
            },
            select: {
                id: true,
                soNum: true,
                rtom: true,
                contractorId: true,
                completedDate: true,
                revenueAmount: true,
                contractorAmount: true,
                sltsPatStatus: true,
                opmcPatStatus: true,
                hoPatStatus: true,
                isManualEntry: true,
                sodApprovalStage: true,
                materialUsage: {
                    select: { id: true, quantity: true, unitPrice: true, costPrice: true, item: { select: { costPrice: true, unitPrice: true } } }
                }
            }
        });

        if (sods.length === 0) {
            if (opts.lenient) return { count: 0, verifiedIds: [] as string[], rejected: [] as Array<{ soNum: string; eligible: boolean; reasons: string[] }> };
            throw AppError.badRequest('No completed SODs found matching the provided IDs');
        }

        // A material line that was recorded without a cost (portal sync, or the item had no cost then) is priced at the item's cost now.
        // The price is written onto the line when the order passes, so the invoice reads the same figure.
        const positive = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
        const repricing: Array<{ id: string; costPrice: number; unitPrice: number }> = [];
        const priced = sods.map((sod) => ({
            ...sod,
            materialUsage: sod.materialUsage.map((m) => {
                if (positive(m.costPrice) || positive(m.unitPrice)) return m;
                const itemCost = positive(m.item?.costPrice) ?? positive(m.item?.unitPrice);
                if (!itemCost) return m;
                repricing.push({ id: m.id, costPrice: itemCost, unitPrice: positive(m.item?.unitPrice) ?? itemCost });
                return { ...m, costPrice: itemCost, unitPrice: positive(m.item?.unitPrice) ?? itemCost };
            }),
        }));

        const rejected = priced
            .map((sod) => ({
                soNum: sod.soNum,
                ...validateSodForInvoicing(sod)
            }))
            .filter((result) => !result.eligible);
        const eligibleSods = priced.filter((sod) => validateSodForInvoicing(sod).eligible);

        if (eligibleSods.length === 0 && opts.lenient) return { count: 0, verifiedIds: [] as string[], rejected };
        if (eligibleSods.length === 0) {
            throw AppError.validation(
                'No selected SODs passed financial verification. Correct the missing contractor, revenue, contractor cost or material cost data first.',
                { rejected }
            );
        }

        const verifiedIds: string[] = eligibleSods.map((sod) => sod.id);

        // Set-based writes: one statement for all orders, not one per order and per material line (hundreds of statements ran out of the
        // transaction time with a batch of a few dozen orders).
        await prisma.$transaction(async (tx) => {
            if (repricing.length > 0) {
                const eligibleLineIds = new Set(eligibleSods.flatMap((sod) => sod.materialUsage.map((m) => m.id)));
                const lineIds = repricing.filter((r) => eligibleLineIds.has(r.id)).map((r) => r.id);
                if (lineIds.length > 0) {
                    await tx.$executeRaw`UPDATE "SODMaterialUsage" u SET "costPrice" = CASE WHEN COALESCE(i."costPrice", 0) > 0 THEN i."costPrice" ELSE i."unitPrice" END, "unitPrice" = CASE WHEN COALESCE(i."unitPrice", 0) > 0 THEN i."unitPrice" ELSE i."costPrice" END FROM "InventoryItem" i WHERE u."itemId" = i.id AND u.id = ANY(${lineIds}::uuid[]) AND COALESCE(u."costPrice", 0) <= 0 AND COALESCE(u."unitPrice", 0) <= 0`;
                }
            }
            // PAT evidence is written by the relevant approval/sync paths. Financial verification may only consume that
            // evidence; it must never manufacture approvals.
            await tx.serviceOrder.updateMany({ where: { id: { in: verifiedIds } }, data: { isInvoicable: true } });
            await tx.auditLog.createMany({
                data: eligibleSods.map((sod) => ({
                    action: 'SOD_INVOICABLE_VERIFIED',
                    entity: 'ServiceOrder',
                    entityId: sod.id,
                    userId: userId,
                    newValue: {
                        soNum: sod.soNum,
                        rtom: sod.rtom,
                        patStatuses: { slts: sod.sltsPatStatus, opmc: sod.opmcPatStatus, ho: sod.hoPatStatus },
                        verifiedBy: userId,
                        notes: notes || 'Engineer verification passed'
                    }
                })),
            });
        }, { timeout: 60_000, maxWait: 10_000 });

        return {
            count: verifiedIds.length,
            verifiedIds,
            rejected
        };
    }
}
