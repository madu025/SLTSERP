import { AppError } from '@/lib/error';
import { prisma } from '@/lib/prisma';
import { Prisma } from '@prisma/client';
import { InventoryRepository } from '@/repositories/inventory.repository';
import { ContractorRepository } from '@/repositories/contractor.repository';
import { MaterialRepository } from '@/repositories/material.repository';
import { MaterialUsageInput } from '@/types/service-order/sod-sync.types';
import { TransactionClient } from '@/types/inventory/inventory-service.types';
import { AuditLedgerService } from '@/services/inventory/audit-ledger.service';
import { recordCpeEvent } from '@/services/inventory/cpe-serial-events';
import { isValidUuid } from '@/lib/uuid';
import { ASSUMED_OPENING_CONFIG_KEY, assumedOpeningEnabled, assumedOpeningShortage, assumedOpeningBatchNumber } from '@/lib/contractor-assumed-opening';

export class SODMaterialService {
    /**
     * Assumed opening balance: when the contractor's recorded stock of a non-serial item is less than what a person entered on the
     * completion, add the difference to the contractor as material already held (batch OPEN-AUTO-<SO number>, contractor batch and
     * summary stock, one audit entry), so the FIFO pick that follows takes it as normal. Runs inside the completion transaction:
     * a failed completion leaves nothing behind. Returns the quantity added (0 when nothing was assumed).
     */
    /**
     * What every assumed-opening check of one completion needs, read once (not once per material line): the setting, the
     * SO number and the contractor's recorded stock per item. `held` is kept current as lines add opening balances.
     */
    private static async loadAssumedOpeningContext(tx: TransactionClient, serviceOrderId: string, contractorId: string) {
        const cfg = await tx.systemConfig.findUnique({ where: { key: ASSUMED_OPENING_CONFIG_KEY }, select: { value: true } }).catch(() => null);
        const enabled = assumedOpeningEnabled(cfg?.value ?? null);
        if (!enabled) return { enabled, soNum: null as string | null, held: new Map<string, number>() };
        const so = await tx.serviceOrder.findUnique({ where: { id: serviceOrderId }, select: { soNum: true } });
        const rows = await tx.contractorBatchStock.groupBy({ by: ['itemId'], where: { contractorId, quantity: { gt: 0 } }, _sum: { quantity: true } });
        const held = new Map(rows.map((r) => [r.itemId, Number(r._sum.quantity ?? 0)]));
        return { enabled, soNum: so?.soNum ?? null, held };
    }

    private static async assumeOpeningIfShort(tx: TransactionClient, ctx: Awaited<ReturnType<typeof SODMaterialService.loadAssumedOpeningContext>>, a: {
        serviceOrderId: string; contractorId: string; itemId: string; qty: number; hasSerial: boolean; usageType: string; userId: string; costPrice: number; unitPrice: number;
    }): Promise<number> {
        if (a.hasSerial || !isValidUuid(a.userId) || !ctx.enabled) return 0;
        const available = ctx.held.get(a.itemId) ?? 0;
        const shortage = assumedOpeningShortage({ required: a.qty, available, hasSerial: a.hasSerial, enabled: ctx.enabled, byPerson: true });
        // The pick that follows takes this line's quantity, so the next line of the same item sees what is left.
        ctx.held.set(a.itemId, Math.max(0, available + shortage - a.qty));
        if (shortage <= 0) return 0;
        const batchNumber = assumedOpeningBatchNumber(ctx.soNum, a.serviceOrderId);
        const batch = await tx.inventoryBatch.create({ data: { batchNumber, itemId: a.itemId, initialQty: shortage, costPrice: a.costPrice, unitPrice: a.unitPrice }, select: { id: true } });
        await tx.contractorBatchStock.create({ data: { contractorId: a.contractorId, itemId: a.itemId, batchId: batch.id, quantity: shortage } });
        await ContractorRepository.upsertStock(a.contractorId, a.itemId, shortage, tx);
        await tx.auditLog.create({
            data: {
                userId: a.userId, action: 'CONTRACTOR_ASSUMED_OPENING', entity: 'ContractorStock', entityId: `${a.contractorId}:${a.itemId}`,
                newValue: { contractorId: a.contractorId, itemId: a.itemId, quantity: shortage, required: a.qty, heldBefore: available, usageType: a.usageType, serviceOrderId: a.serviceOrderId, soNum: ctx.soNum, batchId: batch.id, batchNumber },
            },
        });
        return shortage;
    }

    /**
     * Check if a Service Order has manually entered or verified material usages (usageType != 'PORTAL_SYNC')
     */
    static async hasManualMaterial(serviceOrderId: string, tx?: TransactionClient): Promise<boolean> {
        const client = tx || prisma;
        const manualCount = await client.sODMaterialUsage.count({
            where: {
                serviceOrderId,
                usageType: { not: 'PORTAL_SYNC' }
            }
        });
        return manualCount > 0;
    }

    /**
     * Process and deduct material usage for an SOD
     */
    static async processMaterialUsage(
        tx: TransactionClient, 
        serviceOrderId: string,
        opmcId: string,
        contractorId: string | null,
        materialUsage: MaterialUsageInput[],
        inventoryService: {
            pickContractorBatchesFIFO: (tx: TransactionClient, contractorId: string, itemId: string, qty: number, allowShortage: boolean) => Promise<{ batchId: string | null; quantity: number; batch?: Record<string, unknown> | null }[]>;
            pickStoreBatchesFIFO: (tx: TransactionClient, storeId: string, itemId: string, qty: number, allowShortage: boolean) => Promise<{ batchId: string | null; quantity: number; batch?: Record<string, unknown> | null }[]>;
        },
        userId: string = 'SYSTEM'
    ) {
        // Serialize concurrent writers per SOD (the bridge push and an ERP-side sync
        // raced on AN202607230049085 and double-inserted a usage line). Transaction-
        // scoped advisory lock: re-entrant here, released automatically at commit.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${serviceOrderId}::text, 0))`;

        // Ground-truth defense: Never allow automated sync (BRIDGE_SYNC) to overwrite or rollback manually entered materials
        if (userId === 'BRIDGE_SYNC') {
            const hasManual = await this.hasManualMaterial(serviceOrderId, tx);
            if (hasManual) {
                console.log(`[SODMaterialService] Preserving existing manual material usage for ${serviceOrderId}: automated BRIDGE_SYNC processing bypassed.`);
                return { create: [] };
            }
        }

        // Essential for idempotency on re-patching
        await this.rollbackMaterialUsage(tx, serviceOrderId, userId);

        const finalUsageRecords: Prisma.SODMaterialUsageUncheckedCreateWithoutServiceOrderInput[] = [];
        const transactionItems: { itemId: string; batchId: string; quantity: number }[] = [];

        // Merge duplicate input lines (same item + usage type + serial) so a single
        // submission can never violate the uq_sod_material_usage_line DB guard.
        const mergedUsage = new Map<string, MaterialUsageInput>();
        for (const m of materialUsage) {
            const key = `${m.itemId}|${m.usageType}|${(m.serialNumber || '').trim()}`;
            const existing = mergedUsage.get(key);
            if (existing) {
                existing.quantity = String(parseFloat(existing.quantity || '0') + parseFloat(m.quantity || '0'));
            } else {
                mergedUsage.set(key, { ...m });
            }
        }

        // 1. Identify Source Store
        const opmc = await ContractorRepository.findOpmcWithStore(opmcId, tx);
        const storeId = opmc?.storeId;
        const hasActiveDeductions = materialUsage.some(m => parseFloat(m.quantity || '0') > 0);
        if (hasActiveDeductions && !contractorId && !storeId) throw AppError.badRequest('STORE_NOT_FOUND_FOR_OPMC');

        // 2. Process each material
        let openingCtx: Awaited<ReturnType<typeof SODMaterialService.loadAssumedOpeningContext>> | undefined;
        for (const m of mergedUsage.values()) {
            const qty = parseFloat(m.quantity || '0');
            if (qty <= 0) continue;

            const isDecrementingUsage = ['USED', 'WASTAGE', 'USED_F1', 'USED_G1', 'PORTAL_SYNC'].includes(m.usageType);
            
            // 2.1 Fetch Item Meta for validation
            const itemMeta = await InventoryRepository.findItemById(m.itemId, tx);
            if (!itemMeta) throw AppError.badRequest(`ITEM_NOT_FOUND: ${m.itemId}`);

            // 2.2 Serial Number validation
            if (itemMeta.hasSerial && !m.serialNumber && isDecrementingUsage) {
                throw AppError.badRequest(`SERIAL_REQUIRED_FOR_ITEM: ${itemMeta.name}`);
            }

            if (isDecrementingUsage) {
                // Completion is a custody and accounting event. Never create a usage
                // record for material that was not actually picked from a batch. A
                // shortage must fail the transaction so the SOD, stock and GL cannot
                // move into three different states.
                const allowShortage = false;
                // Assumed opening balance (src/lib/contractor-assumed-opening.ts): material a person enters that is more than the
                // contractor's recorded stock is taken as material the contractor already held, added before the pick below.
                const assumedQty = contractorId
                    ? await this.assumeOpeningIfShort(tx, openingCtx ??= await this.loadAssumedOpeningContext(tx, serviceOrderId, contractorId), { serviceOrderId, contractorId, itemId: m.itemId, qty, hasSerial: !!itemMeta.hasSerial, usageType: m.usageType, userId, costPrice: Number(itemMeta.costPrice ?? 0), unitPrice: Number(itemMeta.unitPrice ?? 0) })
                    : 0;
                const pickedBatches = contractorId
                    ? await inventoryService.pickContractorBatchesFIFO(tx, contractorId, m.itemId, qty, allowShortage)
                    : await inventoryService.pickStoreBatchesFIFO(tx, storeId!, m.itemId, qty, allowShortage);

                const pickedQuantity = pickedBatches
                    .filter((picked) => picked.batchId !== null)
                    .reduce((sum, picked) => sum + picked.quantity, 0);
                // Ledger cost is the quantity-weighted cost of every batch the pick used (a pick can span batches bought at different prices)
                const pickedCostTotal = pickedBatches
                    .filter((picked) => picked.batchId !== null)
                    .reduce((sum, picked) => sum + picked.quantity * Number((picked.batch as { costPrice?: number } | undefined)?.costPrice ?? 0), 0);
                const pickedUnitCost = pickedQuantity > 0 ? Number((pickedCostTotal / pickedQuantity).toFixed(4)) : 0;

                for (const picked of pickedBatches) {
                    const isShortage = picked.batchId === null;
                    
                    if (picked.batchId) {
                        if (contractorId) {
                            await ContractorRepository.updateBatchStock(contractorId, picked.batchId, -picked.quantity, tx);
                        } else {
                            await InventoryRepository.updateBatchStock(storeId!, picked.batchId, -picked.quantity, tx);
                        }
                        transactionItems.push({ itemId: m.itemId, batchId: picked.batchId, quantity: -picked.quantity });
                    }
                    
                    const record = this.mapToUsageRecord(m, picked.quantity, picked.batchId, isShortage ? itemMeta : picked.batch);
                    if (isShortage) {
                        record.exceedsLimit = true;
                        record.comment = `[AI_RECON] Material shortage detected: Sync requested ${qty} but stock was unavailable.`;
                    } else if (assumedQty > 0) {
                        record.comment = [record.comment, `Assumed opening balance: ${assumedQty} (not in the contractor's recorded stock)`].filter(Boolean).join(' | ').slice(0, 500);
                    }
                    finalUsageRecords.push(record);
                }

                // Update Summary Stock (Global Stock for OPMC/Contractor)
                if (contractorId) {
                    await ContractorRepository.upsertStock(contractorId, m.itemId, -pickedQuantity, tx);
                } else {
                    const stockBefore = await InventoryRepository.findStock(storeId!, m.itemId, tx);
                    const stockAfter = await InventoryRepository.upsertStock(storeId!, m.itemId, -pickedQuantity, tx);
                    await AuditLedgerService.recordEntry({
                        storeId: storeId!,
                        itemId: m.itemId,
                        transactionType: 'SOD_INSTALLATION',
                        referenceType: 'SOD',
                        referenceId: serviceOrderId,
                        quantityBefore: Number(stockBefore?.quantity || 0),
                        quantityChange: -pickedQuantity,
                        quantityAfter: Number(stockAfter.quantity),
                        unitPrice: pickedUnitCost,
                        performedById: userId,
                        idempotencyKey: `SOD_MATERIAL_CONSUMPTION_${serviceOrderId}_${m.itemId}_${Date.now()}`,
                    }, tx);
                }

                // Update serial number status if the item is serialized
                if (itemMeta.hasSerial && m.serialNumber) {
                    const serialNum = m.serialNumber.trim();
                    const serialRecord = await tx.inventoryItemSerial.findUnique({ where: { serialNumber: serialNum } });
                    if (!serialRecord) throw AppError.badRequest(`SERIAL_NOT_FOUND: ${serialNum}`);
                    if (serialRecord.itemId !== m.itemId) {
                        throw AppError.badRequest(`SERIAL_ITEM_MISMATCH: Serial ${serialNum} does not belong to ${itemMeta.name}`);
                    }
                    const heldHere = contractorId
                        ? serialRecord.status === 'ISSUED' && serialRecord.contractorId === contractorId
                        : serialRecord.status === 'IN_STORE' && serialRecord.storeId === storeId;
                    if (!heldHere) {
                        throw AppError.badRequest(`SERIAL_NOT_AVAILABLE: Serial ${serialNum} is ${serialRecord.status} and is not held by ${contractorId ? 'this contractor' : 'this store'}`);
                    }
                    await tx.inventoryItemSerial.update({
                        where: { serialNumber: serialNum },
                        data: {
                            status: m.usageType === 'WASTAGE' ? 'FAULTY' : 'INSTALLED',
                            storeId: null,
                            contractorId: null,
                            sodId: serviceOrderId
                        }
                    });
                    // a CPE serial from the SLT CPE Locator keeps its history (docs/plans/cpe-serial-locator.md)
                    if (serialRecord.cpeType) {
                        await recordCpeEvent(tx, {
                            serialId: serialRecord.id, serialNumber: serialNum, eventType: m.usageType === 'WASTAGE' ? 'FAULTY' : 'INSTALLED', fromStatus: serialRecord.status,
                            toStatus: m.usageType === 'WASTAGE' ? 'FAULTY' : 'INSTALLED', issueCycle: serialRecord.issueCycle, opmcId: serialRecord.opmcId, contractorId,
                            serviceOrderId, documentType: 'SOD', performedById: userId && /^[0-9a-f-]{36}$/i.test(userId) ? userId : null,
                        });
                    }
                }
            } else {
                // Return or Non-decrementing types
                finalUsageRecords.push(this.mapToUsageRecord(m, qty, null, itemMeta));
            }
        }

        // 3. Log Inventory Transaction (only for direct OPMC store usages, not for contractor stocks)
        if (transactionItems.length > 0 && !contractorId && storeId) {
            await InventoryRepository.createTransaction({
                type: 'TRANSFER_OUT',
                storeId: storeId,
                userId,
                referenceId: serviceOrderId,
                notes: `SOD Material Usage Update`,
                items: { create: transactionItems }
            }, tx);
        }

        return { create: finalUsageRecords };
    }

    /**
     * Map input to Prisma create record
     */
    private static mapToUsageRecord(m: MaterialUsageInput, qty: number, batchId: string | null, batchOrItem: { unit?: string; item?: { unit?: string }; costPrice?: string | number | null; unitPrice?: string | number | null } | null) {
        return {
            itemId: m.itemId,
            quantity: qty,
            usageType: m.usageType,
            unit: m.unit || batchOrItem?.unit || batchOrItem?.item?.unit || '',
            batchId: batchId,
            costPrice: batchOrItem?.costPrice ? Number(batchOrItem.costPrice) : 0,
            unitPrice: batchOrItem?.unitPrice ? Number(batchOrItem.unitPrice) : 0,
            wastagePercent: m.wastagePercent ? parseFloat(m.wastagePercent) : null,
            exceedsLimit: m.exceedsLimit || false,
            comment: m.comment || null,
            serialNumber: m.serialNumber || null
        };
    }

    /**
     * Rollback material usage for an SOD (Inventory Reversal)
     */
    static async rollbackMaterialUsage(tx: TransactionClient, serviceOrderId: string, userId: string = 'SYSTEM') {
        // Direct callers (RETURN flows, ledger rollbacks) mutate usage rows too - take
        // the same per-SOD lock. Re-entrant when already held by processMaterialUsage.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${serviceOrderId}::text, 0))`;

        const usage = await MaterialRepository.findByServiceOrderId(serviceOrderId, tx);
        if (usage.length === 0) return;

        const { contractorId, opmc } = usage[0].serviceOrder;
        const storeId = opmc?.storeId;
        const transactionItems: { itemId: string; batchId: string; quantity: number }[] = [];

        for (const m of usage) {
            const isDecrementingUsage = ['USED', 'WASTAGE', 'USED_F1', 'USED_G1', 'PORTAL_SYNC'].includes(m.usageType);
            if (!isDecrementingUsage) continue;
            // Give back only what was really picked. A line without a batch never took stock: it was written before
            // batch picking (all lines before the 27 Nov 2026 fresh start, whose stock was wiped) or as a shortage.
            // Restoring it created stock nobody issued (HO PAT rejection of BW202605210081088 gave a contractor 342 m of drop wire).
            if (!m.batchId) continue;

            const qty = Number(m.quantity);
            if (contractorId) {
                await ContractorRepository.updateBatchStock(contractorId, m.batchId, qty, tx);
            } else if (storeId) {
                await InventoryRepository.updateBatchStock(storeId, m.batchId, qty, tx);
            }
            transactionItems.push({ itemId: m.itemId, batchId: m.batchId, quantity: qty });

            // Restore Summary Stock
            if (contractorId) {
                await ContractorRepository.upsertStock(contractorId, m.itemId, qty, tx);
            } else if (storeId) {
                const stockBefore = await InventoryRepository.findStock(storeId, m.itemId, tx);
                const stockAfter = await InventoryRepository.upsertStock(storeId, m.itemId, qty, tx);
                await AuditLedgerService.recordEntry({
                    storeId,
                    itemId: m.itemId,
                    transactionType: 'STORE_TRANSFER_IN',
                    referenceType: 'SOD',
                    referenceId: serviceOrderId,
                    batchId: m.batchId,
                    quantityBefore: Number(stockBefore?.quantity || 0),
                    quantityChange: qty,
                    quantityAfter: Number(stockAfter.quantity),
                    unitPrice: Number(m.costPrice || 0),
                    performedById: userId,
                    idempotencyKey: `SOD_MATERIAL_REVERSAL_${m.id}`,
                }, tx);
            }

            // Restore serial number status
            if (m.serialNumber) {
                const serialNum = m.serialNumber.trim();
                const before = await tx.inventoryItemSerial.findUnique({ where: { serialNumber: serialNum }, select: { id: true, status: true, cpeType: true, issueCycle: true, opmcId: true } });
                await tx.inventoryItemSerial.update({
                    where: { serialNumber: serialNum },
                    data: {
                        status: contractorId ? 'ISSUED' : 'IN_STORE',
                        storeId: contractorId ? null : (storeId || null),
                        contractorId: contractorId || null,
                        sodId: null
                    }
                });
                if (before?.cpeType) {
                    await recordCpeEvent(tx, {
                        serialId: before.id, serialNumber: serialNum, eventType: 'RELEASED', fromStatus: before.status, toStatus: contractorId ? 'ISSUED' : 'IN_STORE',
                        issueCycle: before.issueCycle, opmcId: before.opmcId, contractorId: contractorId || null, storeId: contractorId ? null : (storeId || null),
                        serviceOrderId, documentType: 'SOD', reason: 'Order saved again, returned or disappeared: the device is back with the contractor',
                        performedById: userId && /^[0-9a-f-]{36}$/i.test(userId) ? userId : null,
                    });
                }
            }
        }

        if (transactionItems.length > 0 && !contractorId && storeId) {
            await InventoryRepository.createTransaction({
                type: 'TRANSFER_IN',
                storeId: storeId,
                userId,
                referenceId: serviceOrderId,
                notes: `Rollback SOD Material Usage`,
                items: { create: transactionItems }
            }, tx);
        }

        // Delete Usage Records
        await MaterialRepository.deleteMany({ serviceOrderId }, tx);
    }
}
