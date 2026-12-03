import { prisma } from '@/lib/prisma';
import { AppError } from '@/lib/error';
import { Prisma, ServiceOrder } from '@prisma/client';
import { sltApiService, SLTServiceOrderData, SLTPATData } from '@/services/slt/slt-api.service';
import { addJob, getQueueProvider, statsUpdateQueue, sodSyncQueue, systemQueue } from '../../lib/queue';
import { UUID } from '@/types/common';
import { SODMaterialService } from './sod.material.service';
import { LedgerService } from '../finance/ledger.service';
import { SODReturnClassifierService } from './sod-return-classifier.service';
import { SODLifecycleService, SERVICE_ORDER_STATUS_VALUES } from './sod.lifecycle.service';
import { SodUtils } from './sod.utils';
import { SystemConfigService } from '@/services/core/system-config.service';
import { SodStatus, SOD_RETURN_STATUSES, backfillReceiptDate, orderRaiseDateFromSoNum } from '@/lib/constants/sod-constants';
import { authorityActorFor, isTerminalSltsStatus } from '@/lib/constants/sod-status-policy';
import { applySodStatus, countDecision } from './sync/sod-status.writer';
import { SyncAuditService, syncCountersOf, tickWindow, COMPLETED_SYNC_EVERY_MS } from './sync/sync-audit.service';
import { SODSltReportedMaterialService } from './sod-slt-reported-material.service';
import { format, subMonths } from 'date-fns';
import { safe } from '@/utils/safe-await.util';
import { trustedRejectFeedSoNums } from '@/lib/pat-reject-prune';
import { replacingOrderOf, REPLACEMENT_WINDOW_DAYS } from '@/lib/sod-replacement';
import { SOD_CHAIN_ENTRY_STATUSES } from '@/lib/sod-approval-rules';
import { enqueueCronJob } from '@/lib/cron-enqueue';
import {
    claimSlot,
    isSlotDue,
    readSweepCursor,
    releaseSlot,
    releaseTickLock,
    tryAcquireTickLock,
    writeSweepCursor,
    type SlotPlan,
} from '@/lib/scheduler-state';

interface SyncStats {
    queuedCount: number;
    jobIds: string[];
    lastSyncTriggered: string;
    created: number;
    updated: number;
    failed: number;
}

interface MaterialDetailInput {
    CODE?: string;
    TYPE?: string;
    NAME?: string;
    QTY?: string | number;
    qty?: string | number;
    SERIAL?: string;
    RAW?: Record<string, string>;
}

/** One unit of scheduled work an inline tick may run, described once so budget maths and runner agree. */
interface InlineTickTask {
    taskId: string;
    plan: SlotPlan;
    label: string;
    needMs: number;
    run: () => Promise<unknown>;
}

/**
 * Truthful outcome of one tick-job seed attempt (Ryan M3). BullMQ collapses a duplicate `jobId` onto
 * the same id, so `seeded` alone could not tell a fresh queue from an already-queued bucket; the
 * caller reports these separately and never logs "seeded" for work that was already there.
 */
interface TickJobSeedResult {
    /** This call queued a job that was genuinely absent. */
    seeded: boolean;
    /** The bucket was already present (pre-check found it) - no re-add attempted. */
    alreadyQueued: boolean;
    /** An add was attempted but the queue/Redis refused it (non-matching id or throw). */
    refused?: boolean;
}

/** What one scheduleTickJobs pass actually did, so runPendingSyncTick reports reality. */
interface TickCadenceReport {
    /** Newly-seeded bucket jobs, as `<TYPE>:<bucket>` labels. */
    buckets: string[];
    /** Newly-seeded wall-clock daily jobs, as `<TYPE>:<dateKey>` labels. */
    dailies: string[];
    /** Buckets/dailies already queued by a prior tick - correctly NOT counted as seeded. */
    alreadyQueued: number;
    /** Seed attempts the queue refused (Redis unavailable). */
    refused: number;
}

export class SODSyncService {
    /** Per-RTOM live-worklist refresh window - equals the internal sync clock's tick (3 minutes since 3 Dec 2026). */
    static readonly RTOM_SWEEP_WINDOW_MS = 3 * 60 * 1000;
    /** An order off the worklist is looked up in the i-Shamp search at most once in this time. */
    static readonly PORTAL_SEARCH_RECHECK_MS = 60 * 60 * 1000;

    /**
     * Orders off the worklist and not in the completed or rejected feeds are looked up in the i-Shamp search
     * by circuit. It is the only source of a return: the RETURNED_SLTS feed is not read, the portal does not keep it up
     * to date (owner, 1 Dec 2026). The latest row of the same SO number is kept on the order as a note
     * (status · contractor · date). When that row is ours and returned or closed (RETURN_CLOSED, INSTALL_CLOSED,
     * COMPLETED, PROV_CLOSED ...), it is added to externalStatusMap and the caller applies it. Another contractor (the
     * order was moved), OSP_CLOSED or a still open status changes only the note: a person sets Return or Disappeared.
     * An order is searched at most once an hour.
     */
    static async resolveMissingByPortalSearch(
        sods: Array<{ id: string; soNum: string | null }>,
        externalStatusMap: Map<string, { status: string; statusDate: string; rawItem?: unknown }>,
        rtom: string,
    ): Promise<void> {
        const unresolved = sods.filter((s) => s.soNum && !externalStatusMap.has(s.soNum));
        if (unresolved.length === 0) return;
        const due = await prisma.serviceOrder.findMany({
            where: {
                id: { in: unresolved.map((s) => s.id) },
                voiceNumber: { not: null },
                OR: [{ portalSearchAt: null }, { portalSearchAt: { lt: new Date(Date.now() - SODSyncService.PORTAL_SEARCH_RECHECK_MS) } }],
            },
            select: { id: true, soNum: true, voiceNumber: true },
        });
        if (due.length === 0) return;

        const { SLTPortalAuthService } = await import('@/services/slt/slt-portal-auth.service');
        // The search answers without a session, so a failed sign-in does not stop it; asking for the session here keeps
        // the sign-in checked (a refused login is reported to administrators).
        const [, cookie] = await safe(SLTPortalAuthService.getOrRefreshCookie());
        const ourContractor = (process.env.SLT_PORTAL_CONTRACTOR || 'SLTS').toUpperCase();
        const timeOf = (row: Record<string, unknown>) => sltApiService.parseStatusDate(String(row.CON_STATUS_DATE ?? ''))?.getTime() ?? 0;

        for (const order of due) {
            const [searchErr, hits] = await safe(sltApiService.searchByCircuit(order.voiceNumber!, cookie ?? ''));
            if (searchErr || !hits) {
                // Not stamped: tried again on the next pass.
                console.warn(`[SYNC-MISSING] ${rtom}: i-Shamp search failed for ${order.soNum}:`, searchErr);
                continue;
            }
            const latest = hits.filter((h) => h.SO_NUM === order.soNum).sort((a, b) => timeOf(b) - timeOf(a))[0];
            const note = latest
                ? `${String(latest.CON_STATUS ?? '?')} · ${String(latest.CON_NAME ?? '?')} · ${String(latest.CON_STATUS_DATE ?? '')}`.trim()
                : 'Not found in the i-Shamp search';
            await safe(prisma.serviceOrder.update({
                where: { id: order.id },
                data: { portalSearchStatus: note, portalSearchAt: new Date() },
                select: { id: true },
            }));
            if (!latest || String(latest.CON_NAME ?? '').toUpperCase() !== ourContractor) continue;

            const status = String(latest.CON_STATUS ?? '');
            const mapped = SODLifecycleService.mapExternalStatusToSltsStatus(status);
            if (mapped === 'RETURN' || mapped === 'COMPLETED' || mapped === 'INSTALL_CLOSED' || mapped === 'PROV_CLOSED') {
                externalStatusMap.set(order.soNum!, { status, statusDate: String(latest.CON_STATUS_DATE ?? ''), rawItem: latest });
                console.log(`[SYNC-MISSING] ${rtom}: ${order.soNum} found in the i-Shamp search as ${status}.`);
            }
        }
    }
    /**
     * Ceiling on the gap between two seeded sweep jobs. The window is divided by the RTOM count
     * only while that stays below this cap; beyond it the grid is compressed so the whole pass is
     * fired early and the worker lanes absorb it in parallel. A full window-long spread made the
     * pass take 586s while each sweep only waits ~7s on the portal, i.e. the schedule - not the
     * machine - set the duration, and any late RTOM drifted into the next window.
     */
    private static readonly RTOM_SWEEP_STAGGER_MAX_MS = 1500;
    /** Deterministic job-id prefix so multi-instance seeding dedupes instead of doubling portal calls. */
    static readonly RTOM_SWEEP_JOB_PREFIX = 'rtom-sweep';
    /** Asia/Colombo is UTC+5:30 all year (no DST) - same assumption as lib/timezone. */
    private static readonly SL_OFFSET_MS = 330 * 60 * 1000;

    /**
     * RTOMs swept in parallel per inline chunk - the size the pre-existing serverless path proved
     * it could finish inside ~10s, so a chunk is a predictable unit of the tick budget.
     */
    private static readonly RTOM_INLINE_CONCURRENCY = 15;
    /** Per-RTOM inline ceiling - one wedged portal call must not eat the whole tick budget. */
    private static readonly RTOM_INLINE_TIMEOUT_MS = 12000;
    /** Time kept back at the end of an inline tick so it still returns a response. */
    private static readonly TICK_RETURN_RESERVE_MS = 5000;
    /** Share of the budget the RTOM sweep may take; the rest is for the scheduled tasks. */
    private static readonly SWEEP_BUDGET_FRACTION = 0.6;
    /** Ceiling on what may be held back from the sweep for the due tasks, however long they need. */
    private static readonly TASK_RESERVE_FRACTION = 0.5;
    /** Tick lease lifetime; a function killed mid-tick unblocks the next tick after this. */
    private static readonly TICK_LEASE_MS = 3 * 60 * 1000;

    /**
     * Work that is due less often than the tick. There is exactly ONE external scheduler in this
     * deployment (cron-job.org, every 10 minutes, 24h) and no BullMQ repeatables, so a sub-cadence
     * is expressed as a bucket-aligned job id: `tick-<TYPE>-<bucket>` is identical for every tick
     * that falls inside the same bucket, and the queue rejects the duplicate. 20/30-minute work
     * therefore still runs 20/30-minute-ly without a second clock.
     *
     * `inlineCostMs` is what the serverless path needs on top: the observed cost of the task, used
     * to refuse a start it cannot finish (0 = never inline, because the work outlives any function
     * window and belongs to a worker).
     */
    private static readonly TICK_BUCKET_JOBS: ReadonlyArray<{
        name: string;
        type: 'PERIODIC_COMPLETED_SYNC' | 'PERIODIC_GLOBAL_SYNC' | 'PERIODIC_RETURN_SYNC' | 'PERIODIC_OPMC_PAT_SYNC' | 'PERIODIC_PORTAL_MATERIAL_SYNC';
        everyMs: number;
        inlineCostMs: number;
    }> = [
            // Walks months of portal pages per RTOM: it timed out at 30s even as its own cron entry.
            // Every 5 minutes since 3 Dec 2026: a pass takes under 2 minutes on the worker.
            { name: 'periodic-completed-sync', type: 'PERIODIC_COMPLETED_SYNC', everyMs: COMPLETED_SYNC_EVERY_MS, inlineCostMs: 0 },
            { name: 'periodic-global-sync', type: 'PERIODIC_GLOBAL_SYNC', everyMs: 30 * 60 * 1000, inlineCostMs: 20000 },
            { name: 'periodic-return-sync', type: 'PERIODIC_RETURN_SYNC', everyMs: 30 * 60 * 1000, inlineCostMs: 20000 },
            // OPMC-level PAT results and OPMC PAT rejections per RTOM (feed PAT). Nothing scheduled it after the
            // 5 Sep 2026 sync rewrite, so the PAT Status Monitor "OPMC PAT REJECT" tab and the dashboard PAT counts
            // stopped on 11 Sep (found 27 Nov 2026). One portal pair per RTOM, ~43 RTOMs: worker only.
            { name: 'periodic-opmc-pat-sync', type: 'PERIODIC_OPMC_PAT_SYNC', everyMs: 30 * 60 * 1000, inlineCostMs: 0 },
            // Material entered on the portal after install close, one page at a time (15-36 s each): worker only.
            { name: 'periodic-portal-material-sync', type: 'PERIODIC_PORTAL_MATERIAL_SYNC', everyMs: 10 * 60 * 1000, inlineCostMs: 0 },
        ];

    /**
     * Wall-clock dailies (Asia/Colombo), keyed on the SL date so each calendar day is seeded once.
     * A tick that arrives after the scheduled minute reuses the same job id, so a worker that was
     * down across the close still catches up instead of silently skipping the day.
     *
     * Former cadences are preserved 1:1: report close 00:15 SL, appointment sweep 05:45 SL (was
     * Vercel 00:00 UTC), daily automation 06:30 SL (was a tz-less BullMQ pattern `0 1 * * *`, which
     * the UTC container resolved as 01:00 UTC), notification cleanup Sun 02:00 SL (was the weekly
     * cron-job.org entry at 02:00 Asia/Colombo on weekday 0).
     */
    private static readonly TICK_DAILY_JOBS: ReadonlyArray<{
        name: string;
        type: 'DAILY_REPORT_SNAPSHOT' | 'APPOINTMENT_REMINDERS' | 'DAILY_AUTOMATION' | 'NOTIFICATION_CLEANUP' | 'PROJECT_REMINDERS' | 'MANAGEMENT_ALERTS' | 'EVM_SNAPSHOT' | 'OPS_WEEKLY_DIGEST' | 'SUPPLY_CHAIN_ALERTS' | 'ROP_RECALC' | 'APPROVAL_SLA' | 'PO_PAYMENT_REMINDERS';
        at: string;
        onlyOn?: number;
        inlineCostMs: number;
    }> = [
            { name: 'daily-report-snapshot', type: 'DAILY_REPORT_SNAPSHOT', at: '00:15', inlineCostMs: 10000 },
            { name: 'appointment-reminders', type: 'APPOINTMENT_REMINDERS', at: '05:45', inlineCostMs: 10000 },
            { name: 'daily-automation', type: 'DAILY_AUTOMATION', at: '06:30', inlineCostMs: 20000 },
            // Earned value is recomputed before the project reminders read it.
            { name: 'evm-snapshot', type: 'EVM_SNAPSHOT', at: '07:20', inlineCostMs: 20000 },
            // Project hand-off reminders (task due, overdue invoices, permit expiry, DLP end, stale approvals).
            { name: 'project-reminders', type: 'PROJECT_REMINDERS', at: '07:30', inlineCostMs: 20000 },
            // Approvals past their target time: remind the approver, escalate the very late ones to administrators.
            { name: 'approval-sla', type: 'APPROVAL_SLA', at: '07:38', inlineCostMs: 20000 },
            // HO credit purchases: goods received but not yet paid by HO that are overdue or due within 7 days, to the finance team
            { name: 'po-payment-reminders', type: 'PO_PAYMENT_REMINDERS', at: '07:40', inlineCostMs: 15000 },
            // Monday: recalculate item reorder levels from the last 90 days of use (only when ROP_AUTO_RECALC is switched on).
            { name: 'rop-recalc', type: 'ROP_RECALC', at: '07:25', onlyOn: 1, inlineCostMs: 30000 },
            // Store managers are told which of their stores are below reorder level (weekly per store).
            { name: 'supply-chain-alerts', type: 'SUPPLY_CHAIN_ALERTS', at: '07:35', inlineCostMs: 20000 },
            // Management alert digest (company-health exceptions pushed to the management audience).
            { name: 'management-alerts', type: 'MANAGEMENT_ALERTS', at: '07:45', inlineCostMs: 20000 },
            // Monday operations digest (in-app + email) for the SOD/project management audience.
            { name: 'ops-weekly-digest', type: 'OPS_WEEKLY_DIGEST', at: '07:50', onlyOn: 1, inlineCostMs: 30000 },
            { name: 'notification-cleanup', type: 'NOTIFICATION_CLEANUP', at: '02:00', onlyOn: 0, inlineCostMs: 8000 },
        ];

    /**
     * Upsert PAT status records — replaces DELETE+INSERT pattern (saves 1 query per batch).
     * Uses INSERT ... ON CONFLICT (soNum) DO UPDATE since soNum is @unique.
     *
     * `updatedAt` is filled by the Prisma client, which raw SQL bypasses: it must be set here or every
     * row hits the NOT NULL column (23502) and the whole batch is lost.
     */
    private static async upsertPatStatusBatch(records: Prisma.SLTPATStatusCreateManyInput[]): Promise<number> {
        if (records.length === 0) return 0;
        const uniqueMap = new Map<string, Prisma.SLTPATStatusCreateManyInput>();
        for (const r of records) {
            if (r.soNum) uniqueMap.set(r.soNum, r);
        }
        const dedupedRecords = Array.from(uniqueMap.values());
        if (dedupedRecords.length === 0) return 0;

        const cols = ['"soNum"', '"rtom"', '"lea"', '"voiceNumber"', '"sType"', '"orderType"',
            '"task"', '"package"', '"conName"', '"patUser"', '"status"', '"source"', '"statusDate"', '"hasDuplicate"'];
        const rowPlaceholders = (row: number) => [
            ...cols.map((_, j) => `$${row * cols.length + j + 1}`),
            'now()',
        ].join(', ');
        const updateCols = [
            ...cols.filter(c => c !== '"soNum"').map(c => `${c} = EXCLUDED.${c}`),
            '"updatedAt" = now()',
        ];
        const sql = `INSERT INTO "SLTPATStatus" (${[...cols, '"updatedAt"'].join(', ')}) VALUES ${dedupedRecords.map((_, i) =>
            `(${rowPlaceholders(i)})`
        ).join(', ')} ON CONFLICT ("soNum") DO UPDATE SET ${updateCols.join(', ')}
            WHERE "SLTPATStatus"."statusDate" IS NULL OR EXCLUDED."statusDate" IS NULL OR EXCLUDED."statusDate" >= "SLTPATStatus"."statusDate"`;
        const flatValues = dedupedRecords.flatMap(r => [
            r.soNum, r.rtom ?? null, r.lea ?? null, r.voiceNumber ?? null,
            r.sType ?? null, r.orderType ?? null, r.task ?? null, r.package ?? null,
            r.conName ?? null, r.patUser ?? null, r.status, r.source,
            r.statusDate ?? null, r.hasDuplicate ?? false
        ]);
        const result = await prisma.$executeRawUnsafe(sql, ...flatValues);
        return result;
    }
    /**
     * Sync PAT results from SLT APIs (OPMC Rejected and PAT Success)
     */
    static async syncPatResults(opmcId: UUID, rtom: string) {
        // strict: a failed read of the OPMC reject list throws instead of looking like "nothing is rejected", so the
        // list can be trusted when it comes back (used below to mark the orders that left it)
        const [err, results] = await safe(Promise.all([
            sltApiService.fetchPATResults(rtom),
            safe(sltApiService.fetchOpmcRejected(rtom, { strict: true }))
        ]));

        if (err || !results) {
            console.error('[PAT-SYNC] Sync Failed:', err);
            return { total: 0, updated: 0, error: String(err) };
        }

        const [rejectReadErr, rejectedList] = results[1];
        if (rejectReadErr) console.error(`[PAT-SYNC] OPMC reject list not read for ${rtom}:`, rejectReadErr);

        // The OPMC reject list is live: an order leaves it when the contractor corrects it. Mark the rows of this RTOM that are no
        // longer on it PAT_CORRECTED (kept, shown on the PAT CORRECTED tab), so the OPMC PAT REJECT count follows the portal.
        // An unread or empty list never marks anything.
        const liveRejected = trustedRejectFeedSoNums(rejectReadErr ? null : rejectedList);
        if (liveRejected) {
            const [markErr, marked] = await safe(prisma.sLTPATStatus.updateMany({
                where: { rtom, source: 'SYNC', status: { in: ['PAT_OPMC_REJECTED', 'OPMC_REJECTED', 'REJECTED'] }, soNum: { notIn: liveRejected } },
                data: { status: 'PAT_CORRECTED' },
            }));
            if (markErr) console.error(`[PAT-SYNC] Could not mark corrected OPMC rejects for ${rtom}:`, markErr);
            else if (marked?.count) console.log(`[PAT-SYNC] ${rtom}: ${marked.count} OPMC reject row(s) no longer on the portal list marked PAT_CORRECTED.`);
        }

        const sltData = [
            ...(results[0] || []),
            ...(rejectReadErr ? [] : (rejectedList || []))
        ];

            if (sltData.length === 0) return { total: 0, updated: 0 };

            const soNums = sltData.map(item => item.SO_NUM);
            const statusHistory = sltData.map(item => ({
                soNum: item.SO_NUM,
                status: item.CON_STATUS,
                source: 'SYNC',
                rtom: item.RTOM,
                lea: item.LEA || '',
                voiceNumber: item.VOICENUMBER,
                sType: item.S_TYPE,
                orderType: item.ORDER_TYPE,
                task: item.CON_WORO_TASK_NAME || '',
                package: item.PKG || '',
                conName: item.CON_NAME || '',
                patUser: item.PAT_USER,
                statusDate: sltApiService.parseStatusDate(item.CON_STATUS_DATE) as Date
            }));

            await SODSyncService.upsertPatStatusBatch(statusHistory as Prisma.SLTPATStatusCreateManyInput[]);

            const matchingOrders = await prisma.serviceOrder.findMany({
                where: {
                    soNum: { in: soNums },
                    // Finished orders carry sltsStatus INSTALL_CLOSED (almost all) or COMPLETED / PROV_CLOSED: matching only
                    // COMPLETED left the OPMC PAT results off ~99% of the orders (found 27 Nov 2026).
                    sltsStatus: { in: [...SOD_CHAIN_ENTRY_STATUSES] }
                },
                select: { id: true, soNum: true, sltsPatStatus: true, hoPatStatus: true }
            });

            const sltDataMap = new Map(sltData.map(item => [item.SO_NUM, item]));

            if (matchingOrders.length > 0) {
                for (const order of matchingOrders) {
                    const match = sltDataMap.get(order.soNum || '');
                    // An HO approval comes after the OPMC PAT: an older OPMC result never overrides it.
                    if (match && order.hoPatStatus !== 'PAT_PASSED') {
                        const rawStatus = (match.CON_STATUS || '').toUpperCase();
                        const patStatus = rawStatus.includes('REJECT')
                            ? 'PAT_REJECTED'
                            : (rawStatus.includes('PASS') || rawStatus.includes('APPROV') ? 'PAT_PASSED' : 'PENDING');
                        const statusDate = sltApiService.parseStatusDate(match.CON_STATUS_DATE) || new Date();
                        await prisma.serviceOrder.update({
                            where: { id: order.id },
                            data: {
                                opmcPatStatus: patStatus as import('@prisma/client').PatStatusEnum,
                                opmcPatDate: statusDate,
                                // the OPMC PAT follows the SLTS PAT, as in the completed-SOD sync
                                ...(patStatus === 'PAT_PASSED' ? { sltsPatStatus: 'PAT_PASSED' as const } : {}),
                                ...(patStatus !== 'PAT_PASSED' ? { isInvoicable: false } : {})
                            },
                            select: { id: true }
                        });
                    }
                }
            }

            if (matchingOrders.length > 0) {
                const [queueErr] = await safe(addJob(statsUpdateQueue, `stats-${opmcId}`, {
                    opmcId,
                    type: 'SINGLE_OPMC'
                }));
                if (queueErr) {
                    console.warn(`[PAT-SYNC] Failed to queue stats update for OPMC ${opmcId}:`, queueErr);
                }
            }

            return { total: sltData.length, updated: matchingOrders.length };
    }

    /**
     * Sync HO Approved PAT results (Global)
     */
    static async syncHoApprovedResults() {
        const [err, initialData] = await safe(sltApiService.fetchHOApprovedGlobal());
        if (err) {
            console.error('[PAT-SYNC] HO Approved Sync Failed:', err);
            return { totalCached: 0, totalUpdated: 0, error: String(err) };
        }
        
        let data = initialData;

        const lastSyncSetting = await prisma.systemSetting.findUnique({ where: { key: 'LAST_HO_APPROVED_SYNC' } });
        const filterDate = lastSyncSetting ? new Date(lastSyncSetting.value as string) : new Date(process.env.SYNC_EPOCH_START || '2020-01-01');

        if (!data || data.length === 0) {
            const dateStr = filterDate.toISOString().split('T')[0];
            const [dateErr, dateData] = await safe(sltApiService.fetchPATResultsByDate(dateStr));
            if (dateErr) {
                console.error('[PAT-SYNC] HO Approved Sync Failed:', dateErr);
                return { totalCached: 0, totalUpdated: 0, error: String(dateErr) };
            }
            data = dateData;
        }

            if (!data || data.length === 0) return { totalCached: 0, totalUpdated: 0 };

            const filteredData = data.filter((item: SLTPATData) => {
                const sDate = sltApiService.parseStatusDate(item.CON_STATUS_DATE);
                return sDate && sDate >= filterDate;
            });

            if (filteredData.length === 0) return { totalCached: 0, totalUpdated: 0 };

            // Identify duplicates first
            const seenSoNums = new Set<string>();
            const duplicateSoNums = new Set<string>();
            for (const item of filteredData) {
                if (seenSoNums.has(item.SO_NUM)) {
                    duplicateSoNums.add(item.SO_NUM);
                } else {
                    seenSoNums.add(item.SO_NUM);
                }
            }

            // Deduplicate by soNum (keeping the most recent statusDate)
            const uniqueMap = new Map<string, SLTPATData>();
            for (const item of filteredData) {
                const existing = uniqueMap.get(item.SO_NUM);
                if (!existing) {
                    uniqueMap.set(item.SO_NUM, item);
                } else {
                    const existingDate = sltApiService.parseStatusDate(existing.CON_STATUS_DATE);
                    const currentDate = sltApiService.parseStatusDate(item.CON_STATUS_DATE);
                    if (currentDate && existingDate && currentDate > existingDate) {
                        uniqueMap.set(item.SO_NUM, item);
                    }
                }
            }
            const dedupedData = Array.from(uniqueMap.values());

            const batchSize = 1000;
            let totalCached = 0;
            let totalUpdated = 0;

            for (let i = 0; i < dedupedData.length; i += batchSize) {
                const batch = dedupedData.slice(i, i + batchSize);
                const cacheData = batch.map((app: SLTPATData) => ({
                    soNum: app.SO_NUM,
                    status: 'PAT_PASSED',
                    source: 'HO_APPROVED',
                    rtom: app.RTOM,
                    lea: app.LEA || '',
                    voiceNumber: app.VOICENUMBER,
                    sType: app.S_TYPE,
                    orderType: app.ORDER_TYPE,
                    task: app.CON_WORO_TASK_NAME || '',
                    package: app.PKG || '',
                    conName: app.CON_NAME || '',
                    patUser: app.PAT_USER,
                    statusDate: sltApiService.parseStatusDate(app.CON_STATUS_DATE) as Date,
                    hasDuplicate: duplicateSoNums.has(app.SO_NUM)
                }));

                const soNums = batch.map((b: SLTPATData) => b.SO_NUM);

                const upserted = await SODSyncService.upsertPatStatusBatch(cacheData as Prisma.SLTPATStatusCreateManyInput[]);
                totalCached += upserted;

                const ordersToUpdate = await prisma.serviceOrder.findMany({
                    where: {
                        soNum: { in: soNums },
                        sltsStatus: { in: [...SOD_CHAIN_ENTRY_STATUSES] },
                        // any of the three stages not yet passed (NULL included: Prisma's `not` skips NULL)
                        OR: (['sltsPatStatus', 'opmcPatStatus', 'hoPatStatus'] as const).flatMap((f) => [{ [f]: null }, { [f]: { not: 'PAT_PASSED' } }]),
                    },
                    select: { id: true, soNum: true, sltsPatStatus: true }
                });

                const batchMap = new Map(batch.map((b: SLTPATData) => [b.SO_NUM, b]));

                // Optimization: Batch UPDATE instead of individual updates (232K → ~100 queries)
                if (ordersToUpdate.length > 0) {
                    const idsToUpdate = ordersToUpdate.map(o => o.id);

                    // A PAT sync updates evidence only. It must not silently
                    // grant invoice capability; that requires the explicit
                    // engineer/SF-audit verification endpoint. Revoke any
                    // stale flag while HO evidence is being refreshed.
                    await prisma.serviceOrder.updateMany({
                        where: { id: { in: idsToUpdate } },
                        // HO approval is the last PAT stage, so the SLTS and OPMC stages have passed too
                        data: { hoPatStatus: 'PAT_PASSED', opmcPatStatus: 'PAT_PASSED', sltsPatStatus: 'PAT_PASSED', isInvoicable: false }
                    });

                    // Update hoPatDate per order (varying dates)
                    for (const order of ordersToUpdate) {
                        const match = batchMap.get(order.soNum || '');
                        if (match) {
                            await prisma.serviceOrder.update({
                                where: { id: order.id },
                                data: { hoPatDate: sltApiService.parseStatusDate(match.CON_STATUS_DATE) }
                            });
                        }
                    }

                    totalUpdated += ordersToUpdate.length;
                }
            }

            const opmcs = await prisma.oPMC.findMany({ select: { id: true } });
            for (const opmc of opmcs) {
                const [queueErr] = await safe(addJob(statsUpdateQueue, `stats-${opmc.id}`, { opmcId: opmc.id, type: 'SINGLE_OPMC' }));
                if (queueErr) {
                    console.warn(`[PAT-SYNC] Failed to queue stats update for OPMC ${opmc.id} (Workers might be disabled):`, queueErr);
                }
            }

            return { totalCached, totalUpdated };
    }

    /**
     * Sync HO Rejected PAT results (Global)
     */
    static async syncHoRejectedResults() {
        const [err, data] = await safe(sltApiService.fetchHORejected());
        if (err) {
            console.error('[PAT-SYNC] HO Rejected Sync Failed:', err);
            return { totalCached: 0, totalUpdated: 0, error: String(err) };
        }

            // The portal list is live: an order leaves it when the contractor corrects it. Mark such rows
            // PAT_CORRECTED (kept, not deleted) so the SLT REJECTED tab matches the portal while the order stays
            // visible until SLT HQ passes it; the approved sync then turns the same row into PAT_PASSED.
            // Uses the whole feed, not the date-filtered part below.
            let pruned = 0;
            const liveSoNums = trustedRejectFeedSoNums(data);
            if (liveSoNums) {
                const [pruneErr, res] = await safe(prisma.sLTPATStatus.updateMany({
                    where: { source: 'HO_REJECTED', status: { in: ['PAT_REJECTED', 'REJECTED'] }, soNum: { notIn: liveSoNums } },
                    data: { status: 'PAT_CORRECTED' },
                }));
                if (pruneErr) console.error('[PAT-SYNC] Could not mark HO rejected rows that left the portal list as corrected:', pruneErr);
                else pruned = res?.count ?? 0;
                if (pruned > 0) console.log(`[PAT-SYNC] Marked ${pruned} HO rejected rows PAT_CORRECTED (no longer on the portal reject list).`);

                // Restore: an earlier version of this step deleted such rows instead of marking them, and a PAT
                // table reset drops them too. An order still flagged PAT_REJECTED that is off the portal list and
                // has no PAT row is shown as PAT_CORRECTED. Insert-only (skipDuplicates): it never touches a row
                // that exists, so a passed or re-rejected order is left alone. Idempotent.
                const [restoreErr, restored] = await safe((async () => {
                    const orphans = await prisma.serviceOrder.findMany({
                        where: { hoPatStatus: 'PAT_REJECTED', soNum: { notIn: liveSoNums } },
                        select: { soNum: true, rtom: true, lea: true, voiceNumber: true, serviceType: true, orderType: true, package: true, woroTaskName: true, hoPatDate: true },
                    });
                    if (orphans.length === 0) return 0;
                    const known = new Set<string>();
                    for (let i = 0; i < orphans.length; i += 2000) {
                        const rows = await prisma.sLTPATStatus.findMany({
                            where: { soNum: { in: orphans.slice(i, i + 2000).map(o => o.soNum) } },
                            select: { soNum: true },
                        });
                        rows.forEach(r => known.add(r.soNum));
                    }
                    const missing = orphans.filter(o => !known.has(o.soNum));
                    let created = 0;
                    for (let i = 0; i < missing.length; i += 1000) {
                        const res = await prisma.sLTPATStatus.createMany({
                            skipDuplicates: true,
                            data: missing.slice(i, i + 1000).map(o => ({
                                soNum: o.soNum, rtom: o.rtom, lea: o.lea, voiceNumber: o.voiceNumber, sType: o.serviceType,
                                orderType: o.orderType, task: o.woroTaskName, package: o.package,
                                status: 'PAT_CORRECTED', source: 'HO_REJECTED', statusDate: o.hoPatDate,
                            })),
                        });
                        created += res.count;
                    }
                    return created;
                })());
                if (restoreErr) console.error('[PAT-SYNC] Could not restore PAT CORRECTED rows for orders still flagged rejected:', restoreErr);
                else if (restored) console.log(`[PAT-SYNC] Restored ${restored} PAT CORRECTED rows for orders flagged rejected but missing from the PAT monitor.`);
            }

            const lastSyncSetting = await prisma.systemSetting.findUnique({ where: { key: 'LAST_HO_REJECTED_SYNC' } });
            const filterDate = lastSyncSetting ? new Date(lastSyncSetting.value as string) : new Date(process.env.SYNC_EPOCH_START || '2020-01-01');

            if (!data || data.length === 0) return { totalCached: 0, totalUpdated: 0, pruned };

            const filteredData = data.filter((item: SLTPATData) => {
                const sDate = sltApiService.parseStatusDate(item.CON_STATUS_DATE);
                return sDate && sDate >= filterDate;
            });

            if (filteredData.length === 0) return { totalCached: 0, totalUpdated: 0, pruned };

            // Identify duplicates first
            const seenSoNums = new Set<string>();
            const duplicateSoNums = new Set<string>();
            for (const item of filteredData) {
                if (seenSoNums.has(item.SO_NUM)) {
                    duplicateSoNums.add(item.SO_NUM);
                } else {
                    seenSoNums.add(item.SO_NUM);
                }
            }

            // Deduplicate by soNum (keeping the most recent statusDate)
            const uniqueMap = new Map<string, SLTPATData>();
            for (const item of filteredData) {
                const existing = uniqueMap.get(item.SO_NUM);
                if (!existing) {
                    uniqueMap.set(item.SO_NUM, item);
                } else {
                    const existingDate = sltApiService.parseStatusDate(existing.CON_STATUS_DATE);
                    const currentDate = sltApiService.parseStatusDate(item.CON_STATUS_DATE);
                    if (currentDate && existingDate && currentDate > existingDate) {
                        uniqueMap.set(item.SO_NUM, item);
                    }
                }
            }
            const dedupedData = Array.from(uniqueMap.values());

            const batchSize = 1000;
            let totalCached = 0;
            let totalUpdated = 0;

            for (let i = 0; i < dedupedData.length; i += batchSize) {
                const batch = dedupedData.slice(i, i + batchSize);
                const cacheData = batch.map((app: SLTPATData) => ({
                    soNum: app.SO_NUM,
                    status: 'PAT_REJECTED',
                    source: 'HO_REJECTED',
                    rtom: app.RTOM,
                    lea: app.LEA || '',
                    voiceNumber: app.VOICENUMBER,
                    sType: app.S_TYPE,
                    orderType: app.ORDER_TYPE,
                    task: app.CON_WORO_TASK_NAME || '',
                    package: app.PKG || '',
                    conName: app.CON_NAME || '',
                    patUser: app.PAT_USER,
                    statusDate: sltApiService.parseStatusDate(app.CON_STATUS_DATE) as Date,
                    hasDuplicate: duplicateSoNums.has(app.SO_NUM)
                }));

                const soNums = batch.map((b: SLTPATData) => b.SO_NUM);

                const upserted = await SODSyncService.upsertPatStatusBatch(cacheData as Prisma.SLTPATStatusCreateManyInput[]);
                totalCached += upserted;

                const ordersToUpdate = await prisma.serviceOrder.findMany({
                    where: {
                        soNum: { in: soNums },
                        OR: [{ hoPatStatus: null }, { hoPatStatus: { not: 'PAT_REJECTED' } }]
                    },
                    select: { id: true, soNum: true }
                });

                const batchMap = new Map(batch.map((b: SLTPATData) => [b.SO_NUM, b]));

                // Optimization: Batch UPDATE for common fields, then per-order transactions for rollbacks
                if (ordersToUpdate.length > 0) {
                    const idsToUpdate = ordersToUpdate.map(o => o.id);

                    // Bulk update common fields (hoPatStatus, isInvoicable)
                    await prisma.serviceOrder.updateMany({
                        where: { id: { in: idsToUpdate } },
                        data: { hoPatStatus: 'PAT_REJECTED', isInvoicable: false }
                    });

                    // Per-order transactions for hoPatDate + rollbacks
                    const updateChunkSize = 5;
                    for (let j = 0; j < ordersToUpdate.length; j += updateChunkSize) {
                        const chunk = ordersToUpdate.slice(j, j + updateChunkSize);
                        await Promise.all(chunk.map(async (order) => {
                            const match = batchMap.get(order.soNum || '');
                            if (match) {
                                await prisma.$transaction(async (tx) => {
                                    await tx.serviceOrder.update({
                                        where: { id: order.id },
                                        data: { hoPatDate: sltApiService.parseStatusDate(match.CON_STATUS_DATE) }
                                    });
                                    // HO PAT rejection is a quality finding on finished work (owner, 28 Nov 2026): the material used
                                    // to complete the order stays used (it is on the pole), so no material rollback and its cost
                                    // entry (SOD_CONSUMPTION) stays. Only the billing side is reversed: the order is not invoicable.
                                    await LedgerService.rollbackSodTransaction(tx, order.id, undefined, ['SOD_REVENUE', 'SOD_WIP_ACCRUAL']);
                                });
                            }
                        }));
                    }

                    totalUpdated += ordersToUpdate.length;
                }
            }

            // Update sync settings timestamp
            const latestStatusDate = filteredData.reduce((latest: Date, item: SLTPATData) => {
                const sDate = sltApiService.parseStatusDate(item.CON_STATUS_DATE);
                return sDate && sDate > latest ? sDate : latest;
            }, filterDate);

            await prisma.systemSetting.upsert({
                where: { key: 'LAST_HO_REJECTED_SYNC' },
                update: { value: latestStatusDate.toISOString() },
                create: { key: 'LAST_HO_REJECTED_SYNC', value: latestStatusDate.toISOString() }
            });

            const opmcs = await prisma.oPMC.findMany({ select: { id: true } });
            for (const opmc of opmcs) {
                const [queueErr] = await safe(addJob(statsUpdateQueue, `stats-${opmc.id}`, { opmcId: opmc.id, type: 'SINGLE_OPMC' }));
                if (queueErr) {
                    console.warn(`[PAT-SYNC] Failed to queue stats update for OPMC ${opmc.id} (Workers might be disabled):`, queueErr);
                }
            }

            return { totalCached, totalUpdated, pruned };
    }

    /**
     * Trigger sync for all OPMCs - enqueue only.
     *
     * The background worker does the work. The old inline path (9.5s budget, 7.5s per-OPMC
     * race, 15-OPMC slice) was built for a 15s serverless function, but one RTOM sync measures
     * 7-13s of portal + DB time, so most rows in a chunk died on 'OPMC Sync Timeout' and every
     * rank outside the slice went stale. Queueing per RTOM gives each one its own attempt
     * budget and BullMQ retry instead of a shared stopwatch.
     */
    static async syncAllOpmcs(offset: number = 0, limit: number = 15) {
        let opmcs = await prisma.oPMC.findMany({ select: { id: true, rtom: true }, orderBy: { rtom: 'asc' } });
        const totalOpmcs = opmcs.length;
        if (limit > 0) {
            opmcs = opmcs.slice(offset, offset + limit);
        }

        const dayKey = format(new Date(), 'yyyy-MM-dd');
        const jobs = await Promise.all(
            opmcs.map(async (opmc) => {
                const jobId = `sync-${opmc.id}-${dayKey}-${Date.now()}`;
                const job = await sodSyncQueue.add(`sync-${opmc.rtom}`, {
                    opmcId: opmc.id,
                    rtom: opmc.rtom
                }, { jobId });
                // The queue provider hands back a generated fallback id when Redis is down, so
                // echoing our own jobId is the only proof the job was actually persisted.
                return { rtom: opmc.rtom, jobId, accepted: String(job.id) === jobId };
            })
        );

        const lost = jobs.filter(j => !j.accepted);
        if (lost.length > 0) {
            console.error(`[SYNC] Queue accepted ${jobs.length - lost.length}/${jobs.length} jobs - ${lost.length} lost (Redis unavailable?). Background sync is NOT running.`);
        }

        // ── Self-healing guard: portal-confirmed install closures must advance the ERP
        // workflow status. Re-asserted every cycle so stragglers (legacy deployments,
        // race windows, out-of-band writes) cannot leave terminal SODs looking active.
        await this.selfHealTerminalStatuses();

        const stats = {
            queuedCount: jobs.length - lost.length,
            jobIds: jobs.filter(j => j.accepted).map(j => j.jobId),
            lastSyncTriggered: new Date().toISOString(),
            created: 0,
            updated: 0,
            failed: lost.length
        };

        await prisma.systemSetting.upsert({
            where: { key: 'LAST_SYNC_STATS' },
            update: { value: stats as unknown as Prisma.InputJsonValue },
            create: { key: 'LAST_SYNC_STATS', value: stats as unknown as Prisma.InputJsonValue }
        });

        console.log(`[SYNC] Enqueued ${stats.queuedCount}/${totalOpmcs} OPMC sync jobs (offset=${offset}, limit=${limit}).`);
        return { success: lost.length === 0, method: 'queued', stats };
    }

    /**
     * Repair stale ERP workflow statuses on portal-confirmed rows. Idempotent and indexed on
     * sltsStatus, so it is safe to re-assert from any sync tick.
     *
     * Two directions are healed:
     *  - terminal sltsStatus (INSTALL_CLOSED / RETURN) still showing an active workflow status;
     *  - a row previously marked DISAPPEARED that came back on the portal worklist: the sync
     *    refreshes sltsStatus (the effective routing field) but leaves `status` stuck, which is
     *    what made 0112458844 read DISAPPEARED in the UI while the portal said PROV_CLOSED.
     *
     * Each repair goes through the status writer rather than an `updateMany`: the writer owns the
     * column, so a repair that patched it in place used to be invisible to history and to the audit
     * trigger. Bounded per pass so a legacy backlog cannot make a tick unbounded.
     */
    static async selfHealTerminalStatuses(): Promise<{ installClosed: number; returned: number; restored: number }> {
        const SELF_HEAL_BATCH = 200;
        const staleStatuses = ['PENDING', 'INPROGRESS', 'ASSIGNED', 'PROV_CLOSED'] as import("@prisma/client").ServiceOrderStatus[];

        const stuckRows = await prisma.serviceOrder.findMany({
            where: {
                OR: [
                    { sltsStatus: 'INSTALL_CLOSED', status: { in: staleStatuses } },
                    { sltsStatus: 'RETURN', status: { in: staleStatuses } },
                    { status: 'DISAPPEARED', sltsStatus: { not: 'DISAPPEARED' } },
                ],
            },
            select: { id: true, soNum: true, opmcId: true, sltsStatus: true, status: true },
            take: SELF_HEAL_BATCH,
        });

        let installClosed = 0; let returned = 0; let restored = 0;
        const healedNums: string[] = [];
        for (const row of stuckRows) {
            // Mirror rule: the workflow column follows the portal-mirror column, never the reverse.
            const target = row.sltsStatus;
            if (!target || row.status === target || !SERVICE_ORDER_STATUS_VALUES.has(target)) continue;

            const write = await applySodStatus({
                sodId: row.id,
                soNum: row.soNum ?? row.id,
                opmcId: row.opmcId,
                next: { status: target },
                anchor: null,
                actor: 'API',
                reason: 'SELF_HEAL',
            });
            if (!write.changed) continue;

            if (target === 'INSTALL_CLOSED') installClosed++;
            else if (target === 'RETURN') returned++;
            else restored++;
            if (row.soNum && healedNums.length < 15) healedNums.push(row.soNum);
        }

        if (installClosed > 0 || returned > 0) {
            console.log(`[SYNC] Self-heal: advanced ${installClosed} INSTALL_CLOSED and ${returned} RETURN SODs with stale workflow status.`);
        }
        if (restored > 0) {
            console.log(`[SYNC] Self-heal: restored ${restored} reappeared SODs stuck on DISAPPEARED workflow status (${healedNums.join(', ')}).`);
        }
        if (stuckRows.length === SELF_HEAL_BATCH) {
            console.warn(`[SYNC] Self-heal hit its ${SELF_HEAL_BATCH}-row cap; more stale rows remain for the next tick.`);
        }

        // A finished row (INSTALL_CLOSED / COMPLETED) with no completion date is missing from every report and invoice that filters
        // by completedDate. The portal status date stored on the row is when the portal closed it: it becomes the completion date,
        // through the status writer (same status, so no gate and no history row). A row with no status date either is left alone
        // rather than given an invented date.
        const undated = await prisma.serviceOrder.findMany({
            where: { sltsStatus: { in: ['INSTALL_CLOSED', 'COMPLETED'] }, completedDate: null, statusDate: { not: null } },
            select: { id: true, soNum: true, opmcId: true, sltsStatus: true, statusDate: true },
            take: SELF_HEAL_BATCH,
        });
        let dated = 0;
        for (const row of undated) {
            const write = await applySodStatus({
                sodId: row.id,
                soNum: row.soNum ?? row.id,
                opmcId: row.opmcId,
                next: { sltsStatus: row.sltsStatus, completedDate: row.statusDate },
                anchor: null,
                actor: 'API',
                reason: 'SELF_HEAL_COMPLETED_DATE',
            });
            if (write.changed) dated++;
        }
        if (dated > 0) console.log(`[SYNC] Self-heal: set the completion date of ${dated} finished SODs from their portal status date.`);

        return { installClosed, returned, restored };
    }

    /**
     * SLT sometimes gives the same connection a new SO number: the old order drops off the portal and a new one arrives with the
     * same voice number (and the same customer). The old order is not lost, it was replaced. For each open order that is no longer
     * on the portal worklist (noted, or DISAPPEARED) and has a newer order of the same connection:
     *  - the new order takes over what staff had set on the old one (team, appointment, notes), where it has none of its own;
     *  - the old order is set to DISAPPEARED with the reason "Replaced by <new SO>", so it leaves the Pending list.
     * Idempotent: an old order already marked "Replaced by" is skipped. Rules: src/lib/sod-replacement.ts.
     */
    static async linkReplacedOrders(opmcId: UUID): Promise<number> {
        const since = new Date(Date.now() - REPLACEMENT_WINDOW_DAYS * 86_400_000);
        const olds = await prisma.serviceOrder.findMany({
            where: {
                opmcId,
                createdAt: { gte: since },
                voiceNumber: { not: null },
                OR: [{ sltsStatus: 'DISAPPEARED' }, { portalMissingSince: { not: null }, sltsStatus: { in: ['PENDING', 'INPROGRESS', 'ASSIGNED', 'PROV_CLOSED'] } }],
                NOT: { returnReason: { startsWith: 'Replaced by' } },
            },
            select: { id: true, soNum: true, voiceNumber: true, customerName: true, sltsStatus: true, createdAt: true, opmcId: true, contractorId: true, teamId: true, directTeam: true, scheduledDate: true, scheduledTime: true, comments: true },
        });
        if (olds.length === 0) return 0;
        const voices = [...new Set(olds.map((o) => o.voiceNumber as string))];
        const siblings = await prisma.serviceOrder.findMany({
            where: { opmcId, voiceNumber: { in: voices }, createdAt: { gte: since } },
            select: { id: true, soNum: true, voiceNumber: true, customerName: true, sltsStatus: true, createdAt: true, opmcId: true, contractorId: true, teamId: true, directTeam: true, scheduledDate: true, scheduledTime: true, comments: true },
        });
        const ref = (o: (typeof siblings)[number]) => ({ soNum: o.soNum as string, opmcId: o.opmcId, voiceNumber: o.voiceNumber, customerName: o.customerName, sltsStatus: o.sltsStatus as string, createdAt: o.createdAt });
        const refs = siblings.map(ref);
        let linked = 0;
        for (const old of olds) {
            const next = replacingOrderOf(ref(old), refs);
            if (!next) continue;
            const fresh = siblings.find((s) => s.soNum === next.soNum);
            if (!fresh) continue;
            const [err] = await safe(prisma.$transaction(async (tx) => {
                const carry: Prisma.ServiceOrderUncheckedUpdateInput = {};
                if (!fresh.contractorId && old.contractorId) { carry.contractorId = old.contractorId; carry.teamId = old.teamId; }
                if (!fresh.directTeam && old.directTeam) carry.directTeam = old.directTeam;
                if (!fresh.scheduledDate && old.scheduledDate) { carry.scheduledDate = old.scheduledDate; carry.scheduledTime = old.scheduledTime; }
                const mark = `[REPLACES ${old.soNum}]`;
                if (!(fresh.comments ?? '').includes(mark)) {
                    carry.comments = [fresh.comments, mark + (old.comments ? ` ${old.comments}` : '')].filter(Boolean).join('\n');
                }
                if (Object.keys(carry).length > 0) await tx.serviceOrder.update({ where: { id: fresh.id }, data: carry, select: { id: true } });
                await applySodStatus({
                    sodId: old.id as UUID,
                    soNum: old.soNum as string,
                    opmcId,
                    next: { sltsStatus: 'DISAPPEARED', status: 'DISAPPEARED', completedDate: null, returnReason: `Replaced by ${fresh.soNum}` },
                    anchor: new Date(),
                    actor: 'PORTAL_SWEEP',
                    reason: 'REPLACED_BY_NEW_SO',
                    tx,
                });
            }));
            if (err) console.error(`[SYNC-REPLACED] Could not link ${old.soNum} to ${fresh.soNum}:`, err);
            else linked++;
        }
        if (linked > 0) console.log(`[SYNC-REPLACED] ${linked} order(s) linked to the SO number that replaced them.`);
        return linked;
    }

    /**
     * Capture the portal's raw RETURNED_REASON / RETURNED_COMMENT for RETURN SODs.
     * The ishamp RETURNED_SLTS mirror carries the actual SLT return reason and the
     * free-text comment (e.g. "OSS DATA ERROR - LEA Changed (HC)") that CON_STATUS-only
     * views never expose — previously OTHER returns arrived with no explanation.
     * Time-budgeted: enriches a rotating subset of RTOMs per call; pass a large
     * maxRtoms for a full backfill.
     */
    static async syncReturnReasons(maxRtoms: number = 4): Promise<{ updated: number; checked: number }> {
        const opmcs = await prisma.oPMC.findMany({ select: { rtom: true } });
        const allRtoms = [...new Set(opmcs.map(o => o.rtom).filter(Boolean))].sort();
        if (allRtoms.length === 0) return { updated: 0, checked: 0 };

        // Rotate the starting RTOM across 30-minute cron cycles so every region is
        // covered over time without exceeding the sync time budget in one run.
        const cycle = Math.floor(Date.now() / (30 * 60 * 1000));
        const startIdx = maxRtoms >= allRtoms.length ? 0 : cycle % allRtoms.length;
        const selected: string[] = [];
        for (let i = 0; i < Math.min(maxRtoms, allRtoms.length); i++) {
            selected.push(allRtoms[(startIdx + i) % allRtoms.length]);
        }

        // Targeted DB Query: Only fetch RETURN records for the 4 active RTOMs that actually need enrichment
        const returnRows = await prisma.serviceOrder.findMany({
            where: {
                rtom: { in: selected },
                sltsStatus: 'RETURN',
                OR: [
                    { returnReason: null },
                    { returnReason: { startsWith: 'Portal Return' } },
                    { returnReason: { startsWith: 'Portal Returned' } }
                ]
            },
            select: { id: true, soNum: true, opmcId: true, rtom: true, returnReason: true, comments: true },
        });

        // Only touch rows still carrying bare classifier output or portal placeholders —
        // never downgrade richer reasons captured via the extension.
        const needsEnrichment = (reason: string | null): boolean =>
            !reason || /^[A-Z_]+$/.test(reason.trim()) || reason.startsWith('Portal Return') || reason.startsWith('Portal Returned');
        const byRtom = new Map<string, { id: string; soNum: string; opmcId: string; returnReason: string | null; comments: string | null }[]>();
        for (const row of returnRows) {
            if (!row.soNum || !row.rtom) continue;
            if (!needsEnrichment(row.returnReason)) continue;
            const list = byRtom.get(row.rtom as string) || [];
            list.push({ id: row.id, soNum: row.soNum as string, opmcId: row.opmcId, returnReason: row.returnReason, comments: row.comments });
            byRtom.set(row.rtom as string, list);
        }
        if (byRtom.size === 0) return { updated: 0, checked: 0 };

        const today = new Date();
        const startDate = format(subMonths(today, 3), 'yyyy-MM-dd');
        const endDate = format(today, 'yyyy-MM-dd');

        let updated = 0;
        let checked = 0;
        for (const rtom of selected) {
            const portalRows = await sltApiService.fetchReturnedSODReasons(rtom, startDate, endDate);
            const reasonMap = new Map(
                portalRows.filter(p => p.RETURNED_REASON || p.RETURNED_COMMENT).map(p => [p.SO_NUM, p])
            );
            if (reasonMap.size === 0) continue;

            for (const local of byRtom.get(rtom) || []) {
                const portal = reasonMap.get(local.soNum);
                if (!portal) continue;
                checked++;
                const reason = (portal.RETURNED_REASON || '').trim();
                const comment = (portal.RETURNED_COMMENT || '').trim();
                const classification = SODReturnClassifierService.classify(`${reason} ${comment}`);
                const formattedReason = reason.toUpperCase();
                const commentPart = comment && comment.toUpperCase() !== formattedReason ? ` - ${comment}` : '';
                const newReason = formattedReason || comment
                    ? `${formattedReason}${commentPart} (${classification.category})`
                    : classification.category;
                if (local.returnReason === newReason) continue;

                const appendLine = `Reason: ${reason || 'N/A'}${comment ? ` | Comment: ${comment}` : ''}`;
                const newComments = local.comments
                    ? (local.comments.includes(appendLine) ? local.comments : `${local.comments}\n${appendLine}`)
                    : appendLine;

                // `returnReason` is one of the writer's owned columns: the return feed is the only
                // authority that may restate why a connection came back. No status is expressed, so
                // the write produces neither a history row nor an event - only the free-text `comments`
                // trail stays a plain field update.
                const [writeErr] = await safe(prisma.$transaction(async (tx) => {
                    await applySodStatus({
                        sodId: local.id,
                        soNum: local.soNum,
                        opmcId: local.opmcId as UUID,
                        next: { returnReason: newReason },
                        anchor: null,
                        actor: 'PORTAL_RETURN',
                        reason: 'RETURN_REASON_ENRICHMENT',
                        tx,
                    });
                    await tx.serviceOrder.update({
                        where: { id: local.id },
                        data: { comments: newComments },
                        select: { id: true }
                    });
                }));
                if (writeErr) {
                    console.error(`[SYNC] Failed to enrich return reason for ${local.soNum}:`, writeErr);
                    continue;
                }
                updated++;
            }
        }
        if (updated > 0) console.log(`[SYNC] Return reason enrichment: checked ${checked}, updated ${updated}.`);
        return { updated, checked };
    }

    /**
     * Update global sync stats from background jobs
     */
    static async updateGlobalSyncStats(incremental: { created?: number; updated?: number; failed?: number }) {
        await prisma.$transaction(async (tx) => {
            const current = await tx.systemSetting.findUnique({
                where: { key: 'LAST_SYNC_STATS' }
            });
            if (!current) return;
            const stats = current.value as unknown as SyncStats;
            await tx.systemSetting.update({
                where: { key: 'LAST_SYNC_STATS' },
                data: {
                    value: {
                        ...stats,
                        created: (stats.created || 0) + (incremental.created || 0),
                        updated: (stats.updated || 0) + (incremental.updated || 0),
                        failed: (stats.failed || 0) + (incremental.failed || 0)
                    }
                }
            });
        });
    }

    /**
     * Date-range intake sweep for one RTOM through the portal's PENDING_SLTS feed.
     *
     * Ranged re-pull companion to the per-RTOM ftthpen sweep (scheduleRtomSweep): use it to
     * backfill a specific day/period for one RTOM, e.g. after an outage, without waiting for
     * the sweep to observe the rows.
     *
     * The rows are a date slice, therefore scopedToRange disables disappearance detection -
     * absence from a slice proves nothing and would mass-flag DISAPPEARED.
     */
    static async syncPendingIntake(rtom: string, startDate: string, endDate: string) {
        const opmc = await prisma.oPMC.findFirst({ where: { rtom }, select: { id: true, rtom: true } });
        if (!opmc) return { rtom, checked: 0, created: 0, updated: 0, error: 'Unknown RTOM' };

        const rows = await sltApiService.fetchPendingSODs(rtom, startDate, endDate);
        if (rows.length === 0) return { rtom, checked: 0, created: 0, updated: 0 };

        const result = await this.syncServiceOrders(opmc.id, opmc.rtom, undefined, { rows, scopedToRange: true });
        return { rtom, checked: rows.length, created: result.created, updated: result.updated };
    }

    /**
     * Scheduler tick - the single entry point the external cron drives. One call seeds everything:
     * the per-RTOM sweep window, the bucket-aligned sub-cadences, the wall-clock dailies, and the
     * terminal-status self-heal re-assertion.
     *
     * Nothing is executed inline here: one RTOM sync costs 7-13s of portal + DB time, so a request
     * handler must never hold it. Every item becomes a queue job the worker drains.
     */
    static async runPendingSyncTick() {
        const sweep = await this.scheduleRtomSweep();
        const cadences = await this.scheduleTickJobs();
        const healed = await this.selfHealTerminalStatuses();
        return { mode: 'cron-tick' as const, sweep, cadences, healed };
    }

    /**
     * Seed the sub-tick cadences for the buckets the current moment falls in. Idempotent by job id,
     * so N worker instances and N ticks inside one bucket all collapse to a single queued job.
     *
     * `quiet` suppresses the per-job "already queued" log so the resilience re-assert (which runs
     * every window from the RTOM sweep hop, where the buckets are normally already seeded by the
     * external tick) does not spam the worker log. Newly-seeded buckets are still reported.
     */
    static async scheduleTickJobs(quiet: boolean = false): Promise<TickCadenceReport> {
        const now = Date.now();
        const buckets: string[] = [];
        const dailies: string[] = [];
        let alreadyQueued = 0;
        let refused = 0;

        for (const job of SODSyncService.TICK_BUCKET_JOBS) {
            const bucket = Math.floor(now / job.everyMs);
            const jobId = `tick-${job.type}-${bucket}`;
            const res = await this.addTickJob(sodSyncQueue, job.name, { type: job.type }, jobId, 0, job.everyMs, quiet);
            if (res.seeded) buckets.push(`${job.type}:${bucket}`);
            else if (res.alreadyQueued) alreadyQueued++;
            else if (res.refused) refused++;
        }

        for (const job of SODSyncService.TICK_DAILY_JOBS) {
            const plan = this.resolveDailyRun(job, new Date(now));
            if (!plan) continue;
            const jobId = `tick-${job.type}-${plan.dateKey}`;
            const res = await this.addTickJob(systemQueue, job.name, { type: job.type }, jobId, plan.delayMs, 26 * 60 * 60 * 1000, quiet);
            if (res.seeded) dailies.push(`${job.type}:${plan.dateKey}${plan.delayMs > 0 ? `+${Math.round(plan.delayMs / 60000)}m` : '(catch-up)'}`);
            else if (res.alreadyQueued) alreadyQueued++;
            else if (res.refused) refused++;
        }

        // Ryan M3: log the "seeded" summary ONLY when this pass queued something genuinely new. The
        // 20/30-minute buckets stay present across several consecutive 10-minute ticks, so the
        // pre-check reports them alreadyQueued and this stays silent instead of firing every tick.
        if (buckets.length > 0 || dailies.length > 0) {
            console.log(`[TICK] seeded buckets=[${buckets.join(', ')}] dailies=[${dailies.join(', ')}]`);
        }
        return { buckets, dailies, alreadyQueued, refused };
    }

    /**
     * G3 resilience: re-assert the tick-* bucket and daily jobs from inside the self-chaining
     * RTOM_SWEEP flow. The 20/30-minute buckets and wall-clock dailies are otherwise seeded ONLY by
     * the external Master Tick (scheduleTickJobs); if that tick is missed while running in queue
     * mode they silently stop, because only the RTOM_SWEEP chain self-sustains. The sweep hop calls
     * this every window, so a missed external tick is healed within one window WITHOUT adding a
     * second clock or changing any cadence. Idempotent by the deterministic `tick-<TYPE>-<bucket>`
     * job ids: a bucket the external tick already queued is a no-op, never a double-run. Runs quiet
     * so the normal already-queued case does not spam the worker log.
     *
     * Mark M3: also re-runs selfHealTerminalStatuses. The self-heal is otherwise driven ONLY by the
     * external Master Tick (runPendingSyncTick); on a queue-tier deploy a missed external tick would
     * silently stop stale-status repair even though the RTOM_SWEEP chain keeps running. It is bounded
     * (SELF_HEAL_BATCH=200) and idempotent, so re-asserting it from the slot-0 hop every window is
     * safe and adds no clock and no cadence change.
     */
    static async reassertTickCadences(): Promise<TickCadenceReport & { healed: { installClosed: number; returned: number; restored: number } }> {
        const cadences = await this.scheduleTickJobs(true);
        const healed = await this.selfHealTerminalStatuses();
        return { ...cadences, healed };
    }

    /**
     * Resolve the SL wall-clock slot for today. Returns null when the day gate (onlyOn weekday) does
     * not match, and delayMs 0 when the slot has already passed - that turns a late first tick after
     * an outage into an immediate catch-up run instead of a skipped day.
     */
    private static resolveDailyRun(job: { at: string; onlyOn?: number }, now: Date): { dateKey: string; delayMs: number } | null {
        const slNow = new Date(now.getTime() + SODSyncService.SL_OFFSET_MS);
        if (job.onlyOn !== undefined && slNow.getUTCDay() !== job.onlyOn) return null;

        const [hh, mm] = job.at.split(':').map(Number);
        const dayStartUtcMs = Date.UTC(slNow.getUTCFullYear(), slNow.getUTCMonth(), slNow.getUTCDate());
        const slotUtcMs = dayStartUtcMs + (hh * 60 + mm) * 60 * 1000 - SODSyncService.SL_OFFSET_MS;
        return {
            dateKey: format(new Date(dayStartUtcMs), 'yyyy-MM-dd'),
            delayMs: Math.max(0, slotUtcMs - now.getTime()),
        };
    }

    /**
     * One tick-driven job. `jobId` is the dedupe key and the completed job is retained for the whole
     * bucket, otherwise a fast job would be re-queued by the next tick inside the same bucket.
     *
     * Ryan M3: BullMQ collapses a duplicate `jobId` onto the SAME id (handleDuplicatedJob), so the id
     * returned by `addJob` cannot distinguish "I queued it now" from "it was already queued" - the old
     * `String(job.id) === jobId` check reported BOTH as seeded, which is why the summary log fired
     * every 10 minutes for already-queued work. The provider's `getJob` is therefore consulted FIRST:
     * a present job (or a Redis-down synthetic) is reported `alreadyQueued` with no re-add, and only a
     * genuinely absent bucket is added. AFTER an add, a NON-matching id means Redis refused the write
     * and the provider returned a fallback id - reported `refused`, never `seeded`.
     */
    private static async addTickJob(
        queue: { name: string },
        name: string,
        data: Record<string, unknown>,
        jobId: string,
        delayMs: number,
        retainMs: number,
        quiet: boolean = false
    ): Promise<TickJobSeedResult> {
        // Pre-check: is this bucket already queued? getJob returns null ONLY when Redis is up and the
        // job is genuinely absent; a non-null result is either the real queued job or the provider's
        // Redis-down synthetic. Either way an add is pointless (a down Redis refuses it), so skip it.
        try {
            const existing = await getQueueProvider().getJob(queue.name, jobId);
            if (existing) {
                if (!quiet) console.log(`[TICK] ${name} already queued: ${jobId}`);
                return { seeded: false, alreadyQueued: true };
            }
        } catch (err: unknown) {
            // The BullMQ provider catches internally, so this is defensive: a failed pre-check must
            // NOT be mis-reported as alreadyQueued. Fall through and let the add decide.
            if (!quiet) console.warn(`[TICK] ${name} pre-check failed, attempting add:`, err instanceof Error ? err.message : String(err));
        }

        try {
            const job = await addJob(queue, name, data, {
                jobId,
                delay: Math.max(0, Math.round(delayMs)),
                removeOnComplete: { age: Math.ceil(retainMs / 1000) },
            });
            if (String(job.id) === jobId) return { seeded: true, alreadyQueued: false };
            // Pre-check said absent but the id came back non-matching: Redis refused the write and the
            // provider handed back a fallback id. Report the refusal, never a false "seeded".
            if (!quiet) console.log(`[TICK] ${name} seed refused by queue: ${jobId}`);
            return { seeded: false, alreadyQueued: false, refused: true };
        } catch (err: unknown) {
            if (!quiet) console.warn(`[TICK] ${name} seed failed:`, err instanceof Error ? err.message : String(err));
            return { seeded: false, alreadyQueued: false, refused: true };
        }
    }

    /**
     * The scheduled entry point. It chooses the execution model from the deployment instead of
     * assuming one, because the two available hosts cannot share a model:
     *
     * - persistent install: Redis + worker exist, so the tick only enqueues and the worker seeds
     *   the sweep windows, bucket cadences and dailies from it (no portal call in a request).
     * - serverless: there is no Redis and `instrumentation.ts` never boots a worker, so an enqueued
     *   job has no drainer. The tick therefore performs the work itself within its function budget
     *   and resumes next time from a Postgres cursor.
     */
    static async runCronTick(): Promise<Record<string, unknown>> {
        try {
            await SyncAuditService.reclaimStaleRuns();
        } catch (err: unknown) {
            console.warn('[TICK] Stale SyncRun reclaim failed; continuing with the tick:', err instanceof Error ? err.message : String(err));
        }
        const inline = this.shouldRunInlineTick();
        // A Vercel request can still be the scheduler for a persistent Coolify worker when a
        // remote Redis is configured. The old VERCEL-only branch always ran inline, which meant
        // the long COMPLETED pass (deliberately worker-only) was deferred forever. Prefer the
        // queue in that topology, but keep the serverless inline fallback when Redis is absent or
        // unreachable so RTOM work does not regress.
        if (!inline || this.shouldPreferQueueOnServerless()) {
            const enqueued = await enqueueCronJob(sodSyncQueue, 'cron-tick', { type: 'PERIODIC_PENDING_SYNC' });
            if (!inline || enqueued.accepted) {
                return { mode: 'queued', accepted: enqueued.accepted, jobId: enqueued.id };
            }
            console.warn('[TICK] Remote Redis queue unavailable; falling back to inline serverless execution.');
        }
        return { mode: 'inline', ...(await this.runInlineTick()) };
    }

    /** VERCEL=1 is the default inline signal, unless a remote Redis-backed worker is configured. */
    private static shouldRunInlineTick(): boolean {
        const forced = process.env.CRON_INLINE_MODE;
        if (forced === 'true') return true;
        if (forced === 'false') return false;
        return process.env.VERCEL === '1';
    }

    /**
     * Use the persistent worker from a serverless scheduler when Redis is explicitly remote.
     * Localhost is treated as absent so a developer machine still uses the inline path instead of
     * paying the queue connection timeout on every cron request.
     */
    private static shouldPreferQueueOnServerless(): boolean {
        if (process.env.VERCEL !== '1' || process.env.CRON_INLINE_MODE === 'true') return false;
        const redisUrl = process.env.REDIS_URL?.trim() || '';
        return Boolean(redisUrl && !/^rediss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(redisUrl));
    }

    /** Default 40s of a 60s function window - the rest is cold start, task tail and margin. */
    private static inlineTickBudgetMs(): number {
        const raw = Number(process.env.CRON_TICK_BUDGET_MS);
        return Number.isFinite(raw) && raw >= 10000 && raw <= 55000 ? raw : 40000;
    }

    /**
     * Serverless tick: reserve what the due scheduled tasks need, sweep RTOMs with the remainder,
     * then run the tasks. Slots are claimed in Postgres, so an overlapping or duplicated tick does no
     * work twice, and anything left over simply stays due for the next one.
     *
     * The reserve is computed before the sweep on purpose. The sweep has 144 chances a day and
     * resumes from a cursor; a 30-minute task starved by every sweep gets two windows an hour and
     * would silently never run.
     */
    static async runInlineTick(budgetMs: number = SODSyncService.inlineTickBudgetMs()) {
        const startedAt = Date.now();
        const deadline = startedAt + budgetMs;
        const report: { ran: string[]; failed: string[]; deferred: string[] } = { ran: [], failed: [], deferred: [] };

        const lease = await tryAcquireTickLock(SODSyncService.TICK_LEASE_MS);
        if (!lease) {
            console.log('[TICK-INLINE] another tick holds the lease - nothing done');
            return { skipped: 'overlap', elapsedMs: Date.now() - startedAt };
        }

        let sweep = { synced: 0, total: 0, nextCursor: 0 };
        try {
            const due: InlineTickTask[] = [];
            for (const task of this.buildInlineTasks(new Date(startedAt))) {
                if (await isSlotDue(task.taskId, task.plan)) due.push(task);
            }

            const taskReserve = Math.min(
                due.reduce((sum, task) => sum + Math.max(0, task.needMs), 0),
                Math.round(budgetMs * SODSyncService.TASK_RESERVE_FRACTION)
            );
            const sweepUntil = Math.max(startedAt, Math.min(
                deadline - SODSyncService.TICK_RETURN_RESERVE_MS - taskReserve,
                startedAt + Math.round(budgetMs * SODSyncService.SWEEP_BUDGET_FRACTION)
            ));
            sweep = await this.runInlineSweepChunk(sweepUntil, report);

            for (const task of due) await this.runInlineTask(task, deadline, report);
        } finally {
            await releaseTickLock(lease);
        }

        console.log(`[TICK-INLINE] sweep=${sweep.synced}/${sweep.total} ran=[${report.ran.join(', ')}] ` +
            `deferred=[${report.deferred.join(', ')}] failed=[${report.failed.join(', ')}] in ${Date.now() - startedAt}ms`);
        return { sweep, ...report, elapsedMs: Date.now() - startedAt };
    }

    /**
     * Describe every unit the inline tick may run: the terminal-status self-heal on the tick interval,
     * the sub-tick cadences and today's wall-clock dailies. Cost comes from the same tables the queue
     * path seeds, so both models stay aligned by construction.
     */
    private static buildInlineTasks(now: Date): InlineTickTask[] {
        const tasks: InlineTickTask[] = [{
            taskId: 'SELF_HEAL',
            plan: { kind: 'interval', intervalMs: SODSyncService.RTOM_SWEEP_WINDOW_MS },
            label: 'self-heal',
            needMs: 10000,
            run: () => SODSyncService.selfHealTerminalStatuses(),
        }];

        for (const job of SODSyncService.TICK_BUCKET_JOBS) {
            tasks.push({
                taskId: job.type,
                plan: { kind: 'interval', intervalMs: job.everyMs },
                label: job.name,
                needMs: job.inlineCostMs,
                run: () => SODSyncService.runPeriodicTask(job.type),
            });
        }

        for (const job of SODSyncService.TICK_DAILY_JOBS) {
            const slot = SODSyncService.resolveDailyRun(job, now);
            if (!slot) continue;
            tasks.push({
                taskId: job.type,
                plan: { kind: 'daily', dayKey: slot.dateKey, notBefore: now.getTime() + slot.delayMs },
                label: job.name,
                needMs: job.inlineCostMs,
                run: () => SODSyncService.runDailyTask(job.type),
            });
        }

        return tasks;
    }

    /**
     * Sweep from the stored cursor until the budget is spent, writing the cursor after every chunk so
     * a killed function resumes where it stopped instead of re-pulling the same RTOMs. A timed-out
     * RTOM cannot actually be cancelled, so its writes may still land after the cursor moves past it;
     * the next pass reconciles that RTOM, which is the same trade the queue path accepts.
     */
    private static async runInlineSweepChunk(
        budgetUntil: number,
        report: { ran: string[]; failed: string[]; deferred: string[] }
    ): Promise<{ synced: number; total: number; nextCursor: number }> {
        const targets = await this.getRtomSweepTargets();
        if (targets.length === 0) return { synced: 0, total: 0, nextCursor: 0 };

        let cursor = await readSweepCursor(targets.length);
        let synced = 0;
        let created = 0;
        let updated = 0;

        while (Date.now() + SODSyncService.RTOM_INLINE_TIMEOUT_MS < budgetUntil) {
            const chunk = targets.slice(cursor, cursor + SODSyncService.RTOM_INLINE_CONCURRENCY);
            const results = await Promise.all(chunk.map(async (target) => {
                const [err, res] = await safe(this.withTimeout(
                    // Same census row the queue path writes, so the serverless deployment is
                    // observable too - and a portal failure lands in SystemErrorLog either way
                    // (defect O7: 54 feed failures in 1.5h, zero rows).
                    SyncAuditService.tracedRun(
                        { feed: 'RTOM_SWEEP', opmcId: target.id, rtom: target.rtom, window: tickWindow() },
                        () => this.syncServiceOrders(target.id, target.rtom),
                        syncCountersOf,
                    ),
                    SODSyncService.RTOM_INLINE_TIMEOUT_MS,
                    `RTOM ${target.rtom} sweep`
                ));
                if (err) {
                    report.failed.push(`sweep:${target.rtom} - ${err instanceof Error ? err.message : String(err)}`);
                    return { fetched: 0, created: 0, updated: 0, skippedNoChange: 0, blockedByPolicy: 0, decisions: {} };
                }
                // null means another execution owns this window (overlapping tick), which is a skip
                // rather than a failure - the cursor still advances.
                if (!res) return { fetched: 0, created: 0, updated: 0, skippedNoChange: 0, blockedByPolicy: 0, decisions: {} };
                return res;
            }));

            for (const r of results) {
                created += r.created;
                updated += r.updated;
            }
            synced += chunk.length;
            cursor = (cursor + chunk.length) % targets.length;
            await writeSweepCursor(cursor);
        }

        if (created > 0 || updated > 0) await this.updateGlobalSyncStats({ created, updated });
        return { synced, total: targets.length, nextCursor: cursor };
    }

    /**
     * Run one already-due task when the remaining budget can actually carry its observed cost - a
     * serverless tick that starts a minute-long sweep at second 50 is killed before it can answer,
     * and a killed tick leaves its claim burned for the whole interval. A failure hands the claim back
     * so the next tick retries instead of waiting out the interval.
     */
    private static async runInlineTask(
        task: InlineTickTask,
        deadline: number,
        report: { ran: string[]; failed: string[]; deferred: string[] }
    ): Promise<void> {
        if (task.needMs <= 0 || deadline - Date.now() < SODSyncService.TICK_RETURN_RESERVE_MS + task.needMs) {
            report.deferred.push(`${task.label}=${task.needMs <= 0 ? 'worker-only' : 'no-headroom'}`);
            return;
        }
        if (!await claimSlot(task.taskId, task.plan)) return;

        const started = Date.now();
        try {
            await task.run();
            report.ran.push(`${task.label}=${Date.now() - started}ms`);
        } catch (err: unknown) {
            report.failed.push(`${task.label} - ${err instanceof Error ? err.message : String(err)}`);
            // The inline path has no per-feed SyncRun row for most of these tasks, so without this an
            // entire serverless day of failures would leave no trace outside the function log
            // (defect O7). Feed passes that trace themselves append their own row error too - a
            // SystemErrorLog line per distinct failure is the point of the exercise.
            await SyncAuditService.recordError({ feed: 'TICK', context: `inline task ${task.label}`, error: err });
            await releaseSlot(task.taskId);
        }
    }

    /**
     * The sub-tick bucket feeds, censused here rather than in the worker: both execution models
     * (queue worker, serverless inline tick) call this one body, so a feed can never be observable on
     * one path and silent on the other. Same reason `inlineCostMs` is read from the same table.
     *
     * The window is the declared bucket (`everyMs`), which matches the `tick-<TYPE>-<bucket>` job id:
     * a duplicated tick inside one bucket resolves to the same key and is refused. The completed feed
     * traces itself because its data window is far wider than its cadence.
     */
    static async runPeriodicTask(type: 'PERIODIC_COMPLETED_SYNC' | 'PERIODIC_GLOBAL_SYNC' | 'PERIODIC_RETURN_SYNC' | 'PERIODIC_OPMC_PAT_SYNC' | 'PERIODIC_PORTAL_MATERIAL_SYNC'): Promise<unknown> {
        if (type === 'PERIODIC_PORTAL_MATERIAL_SYNC') {
            const { SODPortalMaterialService } = await import('./sod-portal-material.service');
            return SODPortalMaterialService.runDue();
        }
        if (type === 'PERIODIC_COMPLETED_SYNC') {
            const { CompletedSODSyncService } = await import('./completed-sod-sync.service');
            return CompletedSODSyncService.syncCompletedSODs();
        }

        const bucketMs = this.TICK_BUCKET_JOBS.find(job => job.type === type)?.everyMs ?? 30 * 60 * 1000;
        const window = tickWindow(new Date(), bucketMs);

        if (type === 'PERIODIC_OPMC_PAT_SYNC') {
            // One census row per RTOM (feed PAT), one RTOM at a time: the portal answers one RTOM per request.
            // A failing RTOM is recorded and the pass moves on to the next one.
            const opmcs = await prisma.oPMC.findMany({ select: { id: true, rtom: true }, orderBy: { rtom: 'asc' } });
            let rtoms = 0, fetched = 0, updated = 0, failed = 0;
            for (const opmc of opmcs) {
                if (!opmc.rtom) continue;
                const [runErr, r] = await safe(SyncAuditService.tracedRun(
                    { feed: 'PAT', opmcId: opmc.id, rtom: opmc.rtom, window },
                    () => this.syncPatResults(opmc.id as UUID, opmc.rtom),
                    (res) => ({ counters: { fetched: res.total, updated: res.updated ?? 0 } }),
                ));
                rtoms++;
                if (runErr) { failed++; continue; }
                fetched += r?.total ?? 0;
                updated += r?.updated ?? 0;
            }
            return { rtoms, fetched, updated, failed };
        }

        if (type === 'PERIODIC_GLOBAL_SYNC') {
            // One bucket, two feeds: separate rows so a stalled HO feed is visible on its own.
            const approved = await SyncAuditService.tracedRun(
                { feed: 'PAT_HO_APPROVED', window },
                () => this.syncHoApprovedResults(),
                (r) => ({ counters: { fetched: r.totalCached, updated: r.totalUpdated } }),
            );
            const rejected = await SyncAuditService.tracedRun(
                { feed: 'PAT_HO_REJECTED', window },
                () => this.syncHoRejectedResults(),
                (r) => ({ counters: { fetched: r.totalCached, updated: r.totalUpdated } }),
            );
            return { approved, rejected };
        }

        // Return-reason enrichment picks its RTOM slice from the 30-minute clock, so a second pass
        // inside the same bucket would re-walk the identical slice - the refusal is the point.
        return SyncAuditService.tracedRun(
            { feed: 'RETURN', window },
            () => this.syncReturnReasons(),
            (r) => ({ counters: { fetched: r.checked, updated: r.updated } }),
        );
    }

    /**
     * Shared body for the wall-clock dailies, used by both execution models. The census window is one
     * minute wide: a daily has no data window to dedupe against (the tick's `tick-<TYPE>-<dateKey>` job
     * id already owns the day), so the row records what ran and when while a genuine same-day re-run
     * stays possible. Public because the system worker delegates here - two bodies for one job is how
     * a queued pass and a serverless pass start disagreeing.
     */
    static async runDailyTask(type: 'DAILY_REPORT_SNAPSHOT' | 'APPOINTMENT_REMINDERS' | 'DAILY_AUTOMATION' | 'NOTIFICATION_CLEANUP' | 'PROJECT_REMINDERS' | 'MANAGEMENT_ALERTS' | 'EVM_SNAPSHOT' | 'OPS_WEEKLY_DIGEST' | 'SUPPLY_CHAIN_ALERTS' | 'ROP_RECALC' | 'APPROVAL_SLA' | 'PO_PAYMENT_REMINDERS'): Promise<unknown> {
        const window = tickWindow(new Date(), 60_000);

        if (type === 'DAILY_REPORT_SNAPSHOT') {
            const { ReportService } = await import('../core/report.service');
            const result = await SyncAuditService.tracedRun(
                { feed: 'DAILY_REPORT', window },
                () => ReportService.persistClosedSriLankaDaySnapshot(),
                (r) => ({ counters: { created: r.rows } }),
            );
            if (result) console.log(`[SOD-SYNC] Daily report snapshot frozen for ${result.dateKey} (${result.rows} rows).`);
            return result;
        }
        if (type === 'APPOINTMENT_REMINDERS') {
            const { AppointmentNotificationService } = await import('../notification/appointment-notification.service');
            return AppointmentNotificationService.checkAndNotify();
        }
        if (type === 'DAILY_AUTOMATION') {
            const { AutomationService } = await import('../automation/automation.service');
            return AutomationService.runAllDailyTasks();
        }
        if (type === 'PROJECT_REMINDERS') {
            const { ReminderSchedulerService } = await import('../notification/reminder-scheduler.service');
            return ReminderSchedulerService.runProjectReminders();
        }
        if (type === 'PO_PAYMENT_REMINDERS') {
            const { PoPaymentReminderService } = await import('../notification/po-payment-reminders.service');
            return PoPaymentReminderService.run();
        }
        if (type === 'APPROVAL_SLA') {
            const { ApprovalSlaService } = await import('../notification/approval-sla.service');
            return ApprovalSlaService.run();
        }
        if (type === 'ROP_RECALC') {
            const { RopRecalcService } = await import('../inventory/rop-recalc.service');
            return RopRecalcService.run();
        }
        if (type === 'SUPPLY_CHAIN_ALERTS') {
            const { SupplyChainAlertService } = await import('../notification/supply-chain-alerts.service');
            return SupplyChainAlertService.run();
        }
        if (type === 'OPS_WEEKLY_DIGEST') {
            const { OpsWeeklyDigestService } = await import('../notification/ops-weekly-digest.service');
            return OpsWeeklyDigestService.run();
        }
        if (type === 'EVM_SNAPSHOT') {
            const { ProjectEvmSnapshotService } = await import('../project/project-evm-snapshot.service');
            return ProjectEvmSnapshotService.runDaily();
        }
        if (type === 'MANAGEMENT_ALERTS') {
            const { ManagementAlertService } = await import('../notification/management-alerts.service');
            return ManagementAlertService.run();
        }

        const { NotificationService } = await import('../notification/notification.service');
        const result = await SyncAuditService.tracedRun(
            { feed: 'NOTIFICATION_CLEANUP', window },
            () => NotificationService.cleanup(),
            (r) => ({
                // `updated` is rows the pass affected; the retention split goes in `decisions`, which
                // is the Json tally column - reading it is how you tell an idle day from a broken rule.
                counters: { updated: r.count },
                decisions: { READ_STALE: r.read, EXPIRED: r.expired, SUPERSEDED: r.superseded },
            }),
        );
        // Same weekly slot: move audit rows past the retention window into the archive. Never fails the sweep.
        try {
            const { AuditRetentionService } = await import('../audit/audit-retention.service');
            const audit = await AuditRetentionService.archiveAndPurge();
            if (audit.archived > 0) console.log(`[SOD-SYNC] Audit retention archived ${audit.archived} row(s) older than ${audit.cutoff}.`);
        } catch (error) {
            console.error('[SOD-SYNC] Audit retention skipped:', error instanceof Error ? error.message : error);
        }
        if (result) console.log(`[SOD-SYNC] Notification cleanup removed ${result.count} row(s) (read ${result.read}, expired ${result.expired}, superseded ${result.superseded}).`);
        return result;
    }

    /** Bound one unit of work; the underlying promise cannot be cancelled, only ignored. */
    private static async withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                work,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Queue-level RTOM sweep scheduler - refreshes EVERY RTOM's live worklist (ASSIGNED /
     * INPROGRESS / PROV_CLOSED / INSTALL_CLOSED) on a fixed window.
     *
     * syncAllOpmcs still defaults to a 15-OPMC slice per call (a historical limit), so ranks
     * outside the slice went minutes-to-days without a refresh. The sweep ignores slicing
     * altogether: one short single-RTOM job per RTOM, staggered over the start of the coming
     * window, and each executed job re-seeds its own next window (self-sustaining chain). The external
     * 10-minute tick seeds the same window with the same deterministic ids, so the ping is a
     * recovery path rather than a second source of portal calls.
     *
     * Job ids are deterministic per (rtom, window) so seeding from several worker instances
     * is a no-op instead of duplicate portal calls.
     *
     * @returns number of RTOM jobs that were scheduled for the next window.
     */
    static async scheduleRtomSweep(windowMs: number = SODSyncService.RTOM_SWEEP_WINDOW_MS) {
        const targets = await this.getRtomSweepTargets();
        if (targets.length === 0) return { seeded: 0, window: 0, windowMs };

        const now = Date.now();
        const window = Math.floor(now / windowMs) + 1;
        const staggerMs = Math.min(
            SODSyncService.RTOM_SWEEP_STAGGER_MAX_MS,
            Math.max(1000, Math.floor(windowMs / targets.length))
        );
        let seeded = 0;

        for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            const scheduled = await this.scheduleRtomSweepJob(target, window, windowMs, i * staggerMs);
            if (scheduled) seeded++;
        }

        console.log(`[RTOM-SWEEP] seeded=${seeded}/${targets.length} window=${window} every=${Math.round(windowMs / 60000)}min stagger=${staggerMs}ms`);
        return { seeded, window, windowMs };
    }

    /**
     * Seed one RTOM's job for a given absolute window. `slotMs` staggers the run inside the
     * window; a duplicate jobId (already queued by another instance/chain hop) is treated as
     * success rather than an error.
     */
    private static async scheduleRtomSweepJob(
        target: { id: string; rtom: string },
        window: number,
        windowMs: number,
        slotMs: number
    ): Promise<boolean> {
        const jobId = `${SODSyncService.RTOM_SWEEP_JOB_PREFIX}-${target.rtom}-${window}`;
        const delay = Math.max(0, window * windowMs - Date.now() + slotMs);
        try {
            await addJob(sodSyncQueue, 'rtom-sweep', {
                opmcId: target.id,
                rtom: target.rtom,
                type: 'RTOM_SWEEP',
                windowMs,
                slotMs
            }, { jobId, delay });
            return true;
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!/already exists|duplicate/i.test(msg)) console.warn(`[RTOM-SWEEP] ${target.rtom} seed failed: ${msg}`);
            return false;
        }
    }

    /**
     * Continuation hop used by the worker after a RTOM_SWEEP job finishes: re-seed only this
     * RTOM's next window so the chain survives without a new cron entry. `slotMs` carries the
     * RTOM's stagger position, otherwise every chain hop would pile all RTOMs onto the window
     * boundary and burst the portal instead of spreading the load.
     */
    static async rescheduleRtomSweep(opmcId: string, rtom: string, windowMs: number = SODSyncService.RTOM_SWEEP_WINDOW_MS, slotMs: number = 0) {
        const window = Math.floor(Date.now() / windowMs) + 1;
        return this.scheduleRtomSweepJob({ id: opmcId, rtom }, window, windowMs, Math.max(0, slotMs));
    }

    /** Distinct RTOM sweep targets (one job per RTOM, stable order). */
    private static async getRtomSweepTargets(): Promise<Array<{ id: string; rtom: string }>> {
        const opmcs = await prisma.oPMC.findMany({ select: { id: true, rtom: true }, orderBy: { rtom: 'asc' } });
        const seen = new Set<string>();
        const targets: Array<{ id: string; rtom: string }> = [];
        for (const opmc of opmcs) {
            if (!opmc.rtom || seen.has(opmc.rtom)) continue;
            seen.add(opmc.rtom);
            targets.push({ id: opmc.id, rtom: opmc.rtom });
        }
        return targets;
    }

    /**
     * Sync single OPMC Service Orders
     *
     * options.rows feeds a caller-supplied portal result set (e.g. the ranged PENDING_SLTS
     * intake feed) instead of the full ftthpen snapshot; options.scopedToRange declares that
     * the supplied rows are a partial slice, which turns off DISAPPEARED inference.
     */
    static async syncServiceOrders(
        opmcId: UUID,
        rtom: string,
        preloadedPendingSods?: { id: UUID; soNum: string | null; sltsStatus: string; status: string; returnReason: string | null; comments: string | null; opmcId: UUID }[],
        options?: { rows?: SLTServiceOrderData[]; scopedToRange?: boolean }
    ) {
        const scopedToRange = options?.scopedToRange === true;
        const sltData = options?.rows ?? await sltApiService.fetchServiceOrders(rtom);
        // `fetched` is the denominator the SyncRun row needs: created+updated alone cannot tell a
        // healthy empty feed apart from a feed that returned rows and matched none of them.
        if (!sltData || sltData.length === 0) return { fetched: 0, created: 0, updated: 0, skippedNoChange: 0, blockedByPolicy: 0, decisions: {} };

        const configs = await SystemConfigService.getConfigs();
        const offlineOrderTypes = (configs['OFFLINE_ORDER_TYPES'] || 'MODIFY-LOCATION')
            .split(',')
            .map(s => s.trim().toUpperCase());

        const sltSoNums = sltData.map(item => item.SO_NUM);
        const existingSods = await prisma.serviceOrder.findMany({
            where: { soNum: { in: sltSoNums } },
            select: { id: true, soNum: true, sltsStatus: true, status: true, returnReason: true, statusDate: true, contractorId: true, receivedDate: true, completedDate: true }
        });
        const existingMap = new Map<string, { id: string; soNum: string; sltsStatus: string; status: string; returnReason: string | null; comments?: string | null; statusDate: Date | null; contractorId: string | null; receivedDate: Date | null; completedDate: Date | null }>(
            existingSods.map(s => [s.soNum as string, s])
        );

        const uniqueSyncMap = new Map<string, SLTServiceOrderData>();
        sltData.forEach(item => {
            const existing = existingMap.get(item.SO_NUM);
            if (existing) {
                const incomingStatus = (item.CON_STATUS || '').toUpperCase().trim();
                const incomingMapped = SODLifecycleService.mapExternalStatusToSltsStatus(incomingStatus);
                const isIncomingTerminal = ['COMPLETED', 'INSTALL_CLOSED', 'DISAPPEARED'].includes(incomingMapped);
                const isExistingTerminal = ['COMPLETED', 'INSTALL_CLOSED', 'DISAPPEARED'].includes(existing.sltsStatus);
                // Dual Check (Status + Date): Check if existing terminal record has a stale/invalid completedDate
                // (e.g. missing or matching the initial intake receivedDate). If invalid, do NOT skip so it can auto-heal.
                const hasStaleCompletedDate = isExistingTerminal && (
                    !existing.completedDate ||
                    (existing.receivedDate && Math.abs(existing.completedDate.getTime() - existing.receivedDate.getTime()) < 1000)
                );
                // Only skip if both existing and incoming are terminal AND same status AND completedDate is healthy
                if (isExistingTerminal && isIncomingTerminal && existing.sltsStatus === (incomingStatus === 'INSTALL_CLOSED' ? 'INSTALL_CLOSED' : incomingMapped) && !hasStaleCompletedDate) return;
            }
            const currentInMap = uniqueSyncMap.get(item.SO_NUM);
            if (currentInMap && currentInMap.CON_STATUS === 'INSTALL_CLOSED') return;
            uniqueSyncMap.set(item.SO_NUM, item);
        });
        const syncableData = Array.from(uniqueSyncMap.values());

        let created = 0; let updated = 0;
        // Census for the single status writer: reopens this pass attempted and the policy refused,
        // writes that had nothing to change, and the verdict tally per SyncRun row.
        let blockedByAuthority = 0;
        let skippedNoChange = 0;
        const statusDecisions: Record<string, number> = {};
        const authorityProtected: string[] = [];

        // ── Optimization: Collect new records in a batch, flush with createMany ──
        // Reduces O(N) individual DB round-trips to O(1) per OPMC
        const toCreate: Prisma.ServiceOrderUncheckedCreateInput[] = [];
        // G1: birth status-history seed metadata, captured at create-decision time (soNum and the
        // effective sltsStatus) so the post-createMany seeding below never has to reverse-engineer
        // Prisma input unions. Kept parallel to `toCreate`. The birth event DATE is deliberately NOT
        // captured here: D-C2 dates every birth at the row's own ERP `createdAt` (resolved after
        // createMany), never the portal CON_STATUS_DATE, so a born-terminal row cannot inflate the
        // Daily Operational Report's closure counters.
        const createSeedMeta: { soNum: string; status: string }[] = [];
        const toUpdate: { existing: { id: string; soNum?: string | null; status: string; sltsStatus: string; returnReason?: string | null; contractorId?: string | null; completedDate?: Date | null; receivedDate?: Date | null; comments?: string | null; completionMode?: string | null; rtom?: string | null; statusDate?: Date | null }, updatePayload: Prisma.ServiceOrderUncheckedUpdateInput, initialSltsStatus: string }[] = [];

        for (const item of syncableData) {
            // Skip INSTALL_CLOSED for new rows or rows already INSTALL_CLOSED (completed-sod-sync owns completion).
            // But allow existing active/prov-closed rows to advance to INSTALL_CLOSED when reported by ftthpen.
            const cleanStatusForSkip = (item.CON_STATUS || '').toUpperCase().trim();
            const existingForSkip = existingMap.get(item.SO_NUM);
            if (cleanStatusForSkip === 'INSTALL_CLOSED') {
                if (!existingForSkip || existingForSkip.sltsStatus === 'INSTALL_CLOSED') {
                    continue;
                }
            }

            const statusDate = sltApiService.parseStatusDate(item.CON_STATUS_DATE) || new Date();
            const cleanStatus = (item.CON_STATUS || '').toUpperCase().trim();
            const initialSltsStatus = SODLifecycleService.mapExternalStatusToSltsStatus(cleanStatus);
            const isInstallClosed = cleanStatus === 'INSTALL_CLOSED';
            const effectiveSltsStatus = isInstallClosed ? 'INSTALL_CLOSED' as const : initialSltsStatus;

            const isOfflineType = offlineOrderTypes.includes((item.ORDER_TYPE || '').toUpperCase());
            const isOfflineFlag = isOfflineType || cleanStatus === 'OFFLINE';

            const itemObj = item as unknown as Record<string, unknown>;
            const explicitContractor = (itemObj.CONTRACTOR_NAME as string | undefined) || (itemObj.CONTRACTOR as string | undefined) || (itemObj.CON_CONTRACTOR as string | undefined);
            const woroTaskName = item.CON_WORO_TASK_NAME ? String(item.CON_WORO_TASK_NAME).trim() : null;

            const isGenericTaskName = (name?: string | null) => {
                if (!name) return true;
                const u = name.trim().toUpperCase();
                if (u.includes('/')) return false;
                const genericPatterns = [
                    'CONSTRUCT_OSP', 'RECONSTRUCT_OSP', 'MODIFY-LOCATION', 'MODIFY_LOCATION',
                    'SERVICE_MODIFY', 'SERVICE-MODIFY', 'MAINTAIN_OSP', 'MAINTAIN-OSP',
                    'FAULT_REPAIR', 'CONSTRUCT', 'RECONSTRUCT', 'OSP', 'REPAIR',
                    'INSTALL', 'NEW_CONNECTION', 'UPGRADE', 'CHANGE_LOCATION', 'LOCATION_CHANGE'
                ];
                return genericPatterns.some(pattern => u === pattern || u.startsWith(pattern));
            };

            let portalTeamName: string | null = null;
            if (woroTaskName && woroTaskName.includes('/')) {
                portalTeamName = woroTaskName;
            } else if (explicitContractor && explicitContractor.trim()) {
                portalTeamName = explicitContractor.trim();
            } else if (woroTaskName && !isGenericTaskName(woroTaskName)) {
                portalTeamName = woroTaskName;
            }

            let contractorId: string | null = null;
            let teamId: string | null = null;

            if (portalTeamName) {
                const { ContractorLifecycleService } = await import('../contractor/contractor.lifecycle.service');
                const [resolvedErr, resolved] = await safe(ContractorLifecycleService.resolveTeamAndContractorByIShampTeamName(portalTeamName, opmcId));
                if (!resolvedErr && resolved) {
                    contractorId = resolved.contractorId;
                    teamId = resolved.teamId;
                }
            }

            const existing = existingMap.get(item.SO_NUM);
            const isTransitioningToInstallClosed = isInstallClosed && existing && !isTerminalSltsStatus(existing.sltsStatus);
            const hasStaleCompletedDate = isInstallClosed && existing && (
                !existing.completedDate ||
                (existing.receivedDate && Math.abs(existing.completedDate.getTime() - existing.receivedDate.getTime()) < 1000)
            );

            // For returned SODs that are re-completed, CON_STATUS_DATE might be the original date
            // Use receivedDate (reactivation date) if it's later than CON_STATUS_DATE
            // RETURN transitions use the ERP-side sync time: the return date is when the ERP
            // learned about the return (drives Return Date column + return month attribution),
            // not the portal CON_STATUS_DATE which can lag the actual notification by days.
            const isReturnTransition = initialSltsStatus === 'RETURN' && (!existing || existing.sltsStatus !== 'RETURN');
            const effectiveCompletedDate = (isTransitioningToInstallClosed || hasStaleCompletedDate)
                ? new Date()
                : (initialSltsStatus === 'COMPLETED' || isInstallClosed)
                    ? (existing?.receivedDate && statusDate < existing.receivedDate ? existing.receivedDate : statusDate)
                    : (isReturnTransition ? new Date() : undefined);

            const effectiveStatusDate = (isTransitioningToInstallClosed || hasStaleCompletedDate) ? effectiveCompletedDate : statusDate;

            const updatePayload: Prisma.ServiceOrderUncheckedUpdateInput = {
                lea: item.LEA,
                voiceNumber: item.VOICENUMBER,
                orderType: item.ORDER_TYPE,
                serviceType: item.S_TYPE,
                customerName: item.CON_CUS_NAME,
                techContact: item.CON_TEC_CONTACT,
                statusDate: effectiveStatusDate,
                address: item.ADDRE,
                dp: item.DP,
                package: item.PKG,
                woroTaskName: item.CON_WORO_TASK_NAME,
                iptv: item.IPTV,
                woroSeit: item.CON_WORO_SEIT,
                ftthInstSeit: item.FTTH_INST_SIET,
                ftthWifi: item.FTTH_WIFI,
                ospPhoneClass: item.CON_OSP_PHONE_CLASS,
                phonePurchase: item.CON_PHN_PURCH,
                sales: item.CON_SALES,
                completedDate: effectiveCompletedDate,
                sltsStatus: effectiveSltsStatus,
                // Advance ERP workflow status on INSTALL_CLOSED transitions — SODs created
                // without a contractor (status=PENDING) must not stay PENDING after portal install-close.
                // COMPLETED transitions stay untouched: completed-sod-sync owns PAT_* status refinement.
                status: effectiveSltsStatus === 'INSTALL_CLOSED' ? 'INSTALL_CLOSED' : undefined,
                isOfflineWorkOrder: isOfflineFlag ? true : undefined,
                contractorId: contractorId || undefined,
                teamId: teamId || undefined,
                directTeam: portalTeamName || undefined,
                returnReason: initialSltsStatus === 'RETURN' ? (existing?.returnReason || (item.CON_STATUS ? `Portal Return: ${item.CON_STATUS}` : 'Returned in external portal')) : (['COMPLETED', 'INSTALL_CLOSED'].includes(effectiveSltsStatus) ? null : undefined)
            };

            if (existing) {
                // Auto-heal SODs with an invalid/ancient receivedDate — use the raise date from the SO number.
                // The portal CON_STATUS_DATE is the "last status touch" — not the original assignment date.
                // For finished SODs, keep existing valid dates untouched.
                const isFinished = effectiveSltsStatus === 'COMPLETED' || effectiveSltsStatus === 'INSTALL_CLOSED';
                if (!isFinished && existing.receivedDate && existing.receivedDate.getFullYear() < 2026) {
                    // Heal to the true raise date encoded in the SO number (e.g. CEN202508170082986 → 2025-08-17)
                    const healedDate = orderRaiseDateFromSoNum(item.SO_NUM);
                    updatePayload.receivedDate = healedDate ?? (statusDate && statusDate.getFullYear() >= 2026 ? statusDate : new Date());
                }
                toUpdate.push({ existing, updatePayload, initialSltsStatus: effectiveSltsStatus });
            } else {
                const isFinished = effectiveSltsStatus === 'COMPLETED' || effectiveSltsStatus === 'INSTALL_CLOSED';
                const isRecent = statusDate.getFullYear() >= 2026;
                if (!isFinished || isRecent) {
                    toCreate.push({
                        ...updatePayload,
                        opmcId,
                        contractorId: contractorId || null,
                        rtom: item.RTOM || rtom,
                        soNum: item.SO_NUM,
                        // For newly discovered live open SODs (not finished), the intake date is the discovery/intake moment (new Date()).
                        // For finished rows (historical sync), backfillReceiptDate clamps to completion date.
                        receivedDate: isFinished
                            ? (backfillReceiptDate(item.SO_NUM, statusDate) ?? statusDate ?? new Date())
                            : new Date(),
                        // Born-RETURN: return date = the ERP capture moment (when the import
                        // learned the return). Portal CON_STATUS_DATE is the received-date
                        // mirror, NOT the return date.
                        completedDate: (initialSltsStatus === 'COMPLETED' || isInstallClosed)
                            ? statusDate
                            : (initialSltsStatus === 'RETURN' ? new Date() : null),
                        returnedAt: initialSltsStatus === 'RETURN' ? new Date() : null,
                        sltsStatus: effectiveSltsStatus,
                        status: isInstallClosed ? 'INSTALL_CLOSED' : (contractorId ? 'INPROGRESS' : 'PENDING')
                    } as Prisma.ServiceOrderUncheckedCreateInput);
                    // G1: record the birth history seed for this new row. Only the status is captured;
                    // D-C2 dates every birth event at the row's ERP createdAt after createMany (see the
                    // seed block below), so the portal CON_STATUS_DATE is never used as the event date.
                    createSeedMeta.push({
                        soNum: item.SO_NUM,
                        status: effectiveSltsStatus,
                    });
                }
            }
        }

        // Sequential Updates (Chunked with controlled concurrency to prevent pool contention)
        const updateChunks: (typeof toUpdate)[] = [];
        for (let i = 0; i < toUpdate.length; i += 5) {
            updateChunks.push(toUpdate.slice(i, i + 5));
        }

        for (const chunk of updateChunks) {
            await Promise.all(chunk.map(async ({ existing, updatePayload, initialSltsStatus }) => {
                // Track RETURN/restore transitions for material and ledger processing
                const isReturning = (initialSltsStatus === 'RETURN' && existing.sltsStatus !== 'RETURN');
                const isRestoring = (existing.sltsStatus === 'RETURN' && initialSltsStatus !== 'RETURN');

                // A return made in the ERP (by a person) stays until the portal itself changes the order afterwards. The portal keeps listing an
                // order it has not been told is returned, and its status date is the last time somebody touched it there: if that is not later than
                // the moment the ERP returned the order, the listing says nothing new and must not undo the return. The comparison uses the real time
                // of the return (the status history), never the return date the user typed, which can be days back.
                if (isRestoring) {
                    const portalTouchedAt = updatePayload.statusDate ? new Date(updatePayload.statusDate as string | Date) : null;
                    if (portalTouchedAt) {
                        const returnedRow = await prisma.serviceOrderStatusHistory.findFirst({ where: { serviceOrderId: existing.id, status: 'RETURN' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
                        if (returnedRow && portalTouchedAt.getTime() <= returnedRow.createdAt.getTime()) {
                            skippedNoChange++;
                            return;
                        }
                    }
                }
                // Side effects of a restore are written only when the restore itself is applied, never when the status writer refuses it.
                const restoreExtras: Prisma.ServiceOrderUncheckedUpdateInput = {};

                // Portal can reactivate a returned SOD (RETURN → INPROGRESS). Allow it.
                // But block RETURN → terminal status (COMPLETED/INSTALL_CLOSED) — those go through completed-sod-sync.
                if (isRestoring && ['COMPLETED', 'INSTALL_CLOSED'].includes(initialSltsStatus)) {
                    console.log(`[SYNC] Blocking RETURN→${initialSltsStatus} for ${existing.soNum}. Terminal transitions must go through completed-sod-sync.`);
                    return;
                }

                // When portal restores a RETURNED SOD to active status, clear return-specific fields
                if (isRestoring && ['INPROGRESS', 'ASSIGNED', 'PENDING', 'PROV_CLOSED'].includes(initialSltsStatus)) {
                    const prevReturnReason = existing.returnReason || 'Previous Return';
                    updatePayload.returnReason = null;
                    updatePayload.completedDate = null; // Return date no longer applies once reactivated
                    // The work status leaves RETURN too. Only sltsStatus moved, so 80 orders (1 Dec 2026) were open on the portal
                    // but still status RETURN: off the Pending list (status filter) and off the Return list (sltsStatus filter).
                    updatePayload.status = initialSltsStatus as import("@prisma/client").ServiceOrderStatus;
                    // Use portal's CON_STATUS_DATE (actual reactivation date), not sync run time
                    restoreExtras.receivedDate = (updatePayload.statusDate as Date | string | undefined) || new Date();
                    const restoreDate = updatePayload.statusDate ? new Date(updatePayload.statusDate as string).toLocaleDateString() : 'N/A';
                    const currentCommentRow = await prisma.serviceOrder.findUnique({ where: { id: existing.id }, select: { comments: true } });
                    const existingComments = currentCommentRow?.comments || '';
                    
                    // Deduplication check: ONLY append if not already marked for this restoration
                    if (!existingComments.includes('[SYNC-RESTORED]') || !existingComments.includes(restoreDate)) {
                        const restoreComment = `[SYNC-RESTORED] Prev Return: ${prevReturnReason} | Reactivated: ${restoreDate}`;
                        restoreExtras.comments = existingComments ? `${existingComments}\n${restoreComment}` : restoreComment;
                    }
                    console.log(`[SYNC] Restoring RETURNED SOD ${existing.soNum} to INPROGRESS (prev: ${prevReturnReason}, reactivated: ${restoreDate})`);
                }

                // ── Status identity belongs to the single writer ──
                // ftthpen keeps returning the pre-closure CON_STATUS for SODs the completion feed
                // already closed, so this sweep wrote INPROGRESS back and the 20-minute completion pass
                // wrote COMPLETED again: the same SOD flipped every 10 minutes (measured 2026-09-05:
                // 3,056 spurious status-history rows in one day, 1,910 completion notifications for 91
                // SODs). The refusal used to be implemented here by deleting columns out of the payload,
                // which duplicated the policy rules and silently swallowed a gate verdict (defect O6).
                // The status columns are now pulled out and handed to applySodStatus, which owns the
                // authority rules, the process gate, history, and the event. Everything else in this
                // payload still updates.
                const {
                    sltsStatus: intentSltsStatus,
                    status: intentStatus,
                    completedDate: intentCompletedDate,
                    returnReason: intentReturnReason,
                    statusDate: intentStatusDate,
                    ...fieldPayload
                } = updatePayload;
                const anchor = (intentStatusDate as Date | undefined) ?? null;
                const isStatusChange = !!intentSltsStatus && intentSltsStatus !== existing.sltsStatus;

                // ── Change detection: skip the DB write if nothing meaningful changed (O8) ──
                // statusDate is the portal's last-modified timestamp. If it has not moved, the SOD
                // data is identical to the last sync, so the whole transaction is skipped.
                const isClosingOrClosed = intentSltsStatus === 'INSTALL_CLOSED' || initialSltsStatus === 'INSTALL_CLOSED' || existing.sltsStatus === 'INSTALL_CLOSED';
                const completedDateNeedsCorrection = isClosingOrClosed && (
                    !existing.completedDate ||
                    (existing.receivedDate && Math.abs(existing.completedDate.getTime() - existing.receivedDate.getTime()) < 1000)
                );
                const existingTime = existing.statusDate ? new Date(existing.statusDate).getTime() : null;
                const isFinishedState = initialSltsStatus === 'COMPLETED' || initialSltsStatus === 'INSTALL_CLOSED';
                const contractorChanged = fieldPayload.contractorId !== undefined && fieldPayload.contractorId !== existing.contractorId;
                if (contractorChanged && !isFinishedState && existing.sltsStatus === 'INPROGRESS') {
                    fieldPayload.receivedDate = anchor || new Date();
                }
                if (!isStatusChange && !isRestoring && !contractorChanged && !completedDateNeedsCorrection && anchor !== null && existingTime !== null && Math.abs(anchor.getTime() - existingTime) < 1000) {
                    skippedNoChange++;
                    return;
                }

                const [err] = await safe(prisma.$transaction(async (tx) => {
                    const write = await applySodStatus({
                        sodId: existing.id,
                        soNum: existing.soNum ?? existing.id,
                        opmcId,
                        // The payload is a Prisma update-input object, so its field types also admit a
                        // nested field-operations value. This sweep writes plain scalars into the status
                        // columns, which is what the writer's narrower intent contract expects.
                        next: {
                            sltsStatus: intentSltsStatus as string | null | undefined,
                            status: intentStatus as string | null | undefined,
                            completedDate: intentCompletedDate as Date | string | null | undefined,
                            returnReason: intentReturnReason as string | null | undefined,
                        },
                        anchor,
                        actor: 'PORTAL_SWEEP',
                        reason: 'LIVE_WORKLIST',
                        tx,
                    });

                    countDecision(statusDecisions, write.decision, write.wouldHaveBlocked);
                    if (write.refusedByPolicy) {
                        blockedByAuthority++;
                        authorityProtected.push(existing.soNum ?? existing.id);
                    }

                    const fieldData = write.changed ? { ...fieldPayload, ...restoreExtras } : fieldPayload;
                    if (Object.keys(fieldData).length > 0) {
                        await tx.serviceOrder.update({
                            where: { id: existing.id },
                            data: fieldData,
                            select: { id: true }
                        });
                    }

                    if (isReturning) {
                        await SODMaterialService.rollbackMaterialUsage(tx, existing.id, 'SYNC_SERVICE');
                        await LedgerService.rollbackSodTransaction(tx, existing.id);
                    }
                }, { maxWait: 15000, timeout: 20000 }));

                if (err) {
                    console.error(`[SYNC] Failed to update existing SOD ${existing.soNum}:`, err);
                } else {
                    updated++;
                }
            }));
        }

        if (toCreate.length > 0) {
            // D-M7: createMany uses skipDuplicates, so `created = toCreate.length` OVERSTATED real
            // inserts whenever a concurrent pass had already written one of these soNums. Take the
            // truthful count from the BatchPayload instead.
            const [createErr, createRes] = await safe(prisma.serviceOrder.createMany({ data: toCreate, skipDuplicates: true }));
            if (createErr) {
                console.error(`[SYNC] Failed to batch create SODs for ${rtom}:`, createErr);
            } else {
                created = createRes?.count ?? 0;
                // G1 / D-C2: seed the birth status-history event for EVERY newly created SOD, not just
                // born-RETURN ones. A createMany row never passes through applySodStatus/handlePostUpdate,
                // so without this the Daily Operational Report (which counts a day's activity by
                // status-change date) undercounts every freshly observed SOD on its birth day.
                //
                // D-M7 / Ryan S3: ONE findMany (resolve the rows actually written) + ONE batched
                // createMany inside seedBirthHistoryBatch, replacing the previous 2N sequential
                // round-trips against the 15-session pooler. Ryan S4: the resolve is scoped to THIS
                // pass's opmcId to shrink the concurrent-pass soNum race. The birth event is dated at
                // the row's own ERP `createdAt` (D-C2): daily-report-activity.ts recognises that
                // instant and excludes the birth event from closure-evidence, so a born-terminal SOD
                // discovered today cannot flip completedToday/installClosedToday. The seeded set is
                // derived from rows resolved, not toCreate.length, so it reflects real inserts.
                if (createSeedMeta.length > 0) {
                    const seedBySoNum = new Map(createSeedMeta.map(m => [m.soNum, m]));
                    const createdRows = await prisma.serviceOrder.findMany({
                        where: { opmcId, soNum: { in: [...seedBySoNum.keys()] } },
                        select: { id: true, soNum: true, createdAt: true }
                    });
                    const seedItems: { serviceOrderId: UUID; status: string; statusDate: Date }[] = [];
                    for (const row of createdRows) {
                        const meta = seedBySoNum.get(row.soNum as string);
                        if (!meta) continue;
                        seedItems.push({
                            serviceOrderId: row.id,
                            status: meta.status,
                            statusDate: row.createdAt,
                        });
                    }
                    if (seedItems.length > 0) {
                        const [histErr] = await safe(SODLifecycleService.seedBirthHistoryBatch(seedItems));
                        if (histErr) console.error(`[SYNC] Failed to seed birth history for ${rtom}:`, histErr);
                    }
                }
            }
        }

        // ── Pending set for disappearance inference ──
        // Callers may hand in a pre-loaded set to skip this query; the per-RTOM sweep and the
        // worker path pass nothing, so the open SODs for this OPMC are read here.
        // A range-scoped feed holds only the orders touched inside one window. Comparing it
        // against every local open SOD would flag all the others as DISAPPEARED, so the
        // pending set is forced empty and the whole block below becomes a no-op.
        const emptyPending: { id: UUID; soNum: string | null; sltsStatus: string; status: string; returnReason: string | null; comments: string | null }[] = [];
        const localPendingSods = scopedToRange ? emptyPending : (preloadedPendingSods ?? await prisma.serviceOrder.findMany({
            where: {
                opmcId,
                // ASSIGNED / INPROGRESS / PROV_CLOSED included: any open active order that drops off the portal
                sltsStatus: { in: ['INPROGRESS', 'ASSIGNED', 'PROV_CLOSED'] },
                // Offline (MODIFY-LOCATION) orders are on the same worklist (915 rows on 1 Dec 2026), so they are checked too.
                // Excluded until then: 42 returned on the portal and 201 closed or returned stayed open in the ERP.
                // Hand-entered offline orders stay out (isManualEntry).
                isManualEntry: false,
                isLegacyImport: false
            },
            select: { id: true, soNum: true, sltsStatus: true, status: true, returnReason: true, comments: true }
        }));

        const sltSoNumSet = new Set(sltSoNums);
        // Coverage guard: the per-RTOM sweep now visits every RTOM every window, so a thin or
        // partial portal response must not be able to mass-flag DISAPPEARED. A live ftthpen
        // worklist normally carries tens of rows; a handful of rows against a large local open
        // backlog means the feed failed, not that the work vanished.
        const feedTooThinToInfer = !scopedToRange && sltData.length < 5 && localPendingSods.length > 10;
        if (feedTooThinToInfer) {
            console.warn(`[SYNC-DISAPPEARED] Skipped inference for ${rtom}: feed rows=${sltData.length} vs local open=${localPendingSods.length} (partial portal response assumed).`);
        }
        const disappearedSods = feedTooThinToInfer ? [] : localPendingSods.filter(sod => sod.soNum && !sltSoNumSet.has(sod.soNum));

        // Back on the worklist: drop the "not on the portal list" note
        if (!feedTooThinToInfer && sltSoNums.length > 0) {
            const [clearErr] = await safe(prisma.serviceOrder.updateMany({
                where: { soNum: { in: sltSoNums }, portalMissingSince: { not: null } },
                data: { portalMissingSince: null, portalSearchStatus: null, portalSearchAt: null },
            }));
            if (clearErr) console.error(`[SYNC-MISSING] Could not clear the missing note for ${rtom}:`, clearErr);
        }

        if (disappearedSods.length > 0) {
            console.log(`[SYNC-DISAPPEARED] Found ${disappearedSods.length} disappeared SODs for RTOM: ${rtom}. Fetching external status...`);
            const today = new Date();
            // Fetch last 2 months of completed SODs to locate missing ones
            const startDate = format(subMonths(today, 2), 'yyyy-MM-dd');
            const endDate = format(today, 'yyyy-MM-dd');

            // strict: a list that could not be read throws instead of coming back empty. A failed read must never
            // turn into "not found anywhere", which would mark finished orders DISAPPEARED.
            // The RETURNED_SLTS feed is not read: the portal does not keep it up to date (owner, 1 Dec 2026). A return is
            // taken only from the signed-in i-Shamp search below.
            const lookups = await Promise.allSettled([
                sltApiService.fetchCompletedSODs(rtom, startDate, endDate, { strict: true }),
                sltApiService.fetchOpmcRejected(rtom, { strict: true }),
            ]);
            const allPortalListsRead = lookups.every((l) => l.status === 'fulfilled');
            if (!allPortalListsRead) {
                const why = lookups.filter((l): l is PromiseRejectedResult => l.status === 'rejected').map((l) => String(l.reason?.message ?? l.reason)).join('; ');
                console.warn(`[SYNC-DISAPPEARED] ${rtom}: a portal list could not be read (${why}); orders found in the other lists are still updated, none is marked DISAPPEARED this pass.`);
            }
            const settled = <T,>(l: PromiseSettledResult<T[]>): T[] => (l.status === 'fulfilled' ? l.value : []);
            const completedResults = settled(lookups[0]);
            const rejectedResults = settled(lookups[1]);

            const externalStatusMap = new Map<string, { status: string; statusDate: string; rawItem?: unknown }>();

            completedResults.forEach(item => {
                externalStatusMap.set(item.SO_NUM, { status: item.CON_STATUS, statusDate: item.CON_STATUS_DATE, rawItem: item });
            });

            rejectedResults.forEach(item => {
                externalStatusMap.set(item.SO_NUM, { status: item.CON_STATUS, statusDate: item.CON_STATUS_DATE, rawItem: item });
            });

            // The signed-in i-Shamp search (by circuit) is the only source of a return, and decides over the completed and
            // rejected feeds when it shows a newer closed status (e.g. RC202610090089396, RETURN_CLOSED, on no feed).
            await SODSyncService.resolveMissingByPortalSearch(disappearedSods, externalStatusMap, rtom);

            const missingNotes: string[] = [];
            for (const disappearedSod of disappearedSods) {
                const extStatus = externalStatusMap.get(disappearedSod.soNum || '');
                if (extStatus) {
                    const statusUpper = String(extStatus.status || '').toUpperCase();
                    const statusDate = sltApiService.parseStatusDate(extStatus.statusDate) || new Date();

                    // Canonical mapping: COMPLETED family, PROV_CLOSED, RETURN family
                    const rawItemObj = extStatus.rawItem as Record<string, unknown> | undefined;
                    const rawOrderType = (rawItemObj?.ORDER_TYPE as string | undefined) || '';
                    const isOfflineType = rawOrderType ? offlineOrderTypes.includes(rawOrderType.toUpperCase()) : false;

                    let nextSltsStatus: string = SODLifecycleService.mapExternalStatusToSltsStatus(statusUpper);
                    if (statusUpper === SodStatus.INSTALL_CLOSED) {
                        nextSltsStatus = SodStatus.INSTALL_CLOSED;
                    } else if (nextSltsStatus === 'INPROGRESS') {
                        // Found in completed/rejected lists with an unmapped status — treat as COMPLETED
                        // (PAT_OPMC_REJECTED etc. are work-order complete per domain rule)
                        nextSltsStatus = 'COMPLETED';
                    }

                    if (nextSltsStatus !== 'INPROGRESS') {
                        const [disError] = await safe(prisma.$transaction(async (tx) => {
                            // Status identity through the writer; the actor is whichever feed actually
                            // owns this verdict (completed / returned / open worklist).
                            const fieldPayload: Prisma.ServiceOrderUncheckedUpdateInput = {
                                completionMode: isOfflineType ? 'OFFLINE' : undefined,
                                // Clear completion financials for RETURN - connection did not complete successfully
                                ...(nextSltsStatus === 'RETURN' ? { revenueAmount: null, contractorAmount: null } : {}),
                                // Clear stale "[AUTO-SYNC] Disappeared" comment when recovering from DISAPPEARED
                                comments: null,
                                // Found in a portal list again: drop the "not on the portal list" note
                                portalMissingSince: null,
                            };

                            if (rawItemObj) {
                                const item = rawItemObj;
                                Object.assign(fieldPayload, {
                                    lea: item.LEA || undefined,
                                    voiceNumber: item.VOICENUMBER || undefined,
                                    orderType: item.ORDER_TYPE || undefined,
                                    serviceType: item.S_TYPE || undefined,
                                    customerName: item.CON_CUS_NAME || undefined,
                                    techContact: item.CON_TEC_CONTACT || undefined,
                                    address: item.ADDRE || undefined,
                                    dp: item.DP || undefined,
                                    package: item.PKG || undefined,
                                    woroTaskName: item.CON_WORO_TASK_NAME || undefined,
                                    iptv: item.IPTV || undefined,
                                    woroSeit: item.CON_WORO_SEIT || undefined,
                                    ftthInstSeit: item.FTTH_INST_SIET || undefined,
                                    ftthWifi: item.FTTH_WIFI || undefined,
                                    ospPhoneClass: item.CON_OSP_PHONE_CLASS || undefined,
                                    phonePurchase: item.CON_PHN_PURCH || undefined,
                                    sales: item.CON_SALES || undefined
                                });
                            }

                            const write = await applySodStatus({
                                sodId: disappearedSod.id,
                                soNum: disappearedSod.soNum ?? disappearedSod.id,
                                opmcId,
                                next: {
                                    sltsStatus: nextSltsStatus,
                                    status: SERVICE_ORDER_STATUS_VALUES.has(statusUpper) ? statusUpper : nextSltsStatus,
                                    // RETURN: ERP-side time (when the recovery sync learned the return)
                                    completedDate: (nextSltsStatus === 'COMPLETED' || nextSltsStatus === 'INSTALL_CLOSED')
                                        ? statusDate
                                        : (nextSltsStatus === 'RETURN' ? new Date() : null),
                                    // The i-Shamp search row of a closed return carries the real return moment.
                                    returnedAt: nextSltsStatus === 'RETURN' ? statusDate : undefined,
                                    returnReason: nextSltsStatus === 'RETURN' ? (disappearedSod.returnReason || (extStatus.status ? `Portal Returned: ${extStatus.status}` : 'Returned in external portal')) : null,
                                },
                                anchor: statusDate,
                                actor: authorityActorFor(nextSltsStatus),
                                reason: 'DISAPPEARED_RECOVERY',
                                tx,
                            });
                            countDecision(statusDecisions, write.decision, write.wouldHaveBlocked);
                            if (write.refusedByPolicy) blockedByAuthority++;

                            await tx.serviceOrder.update({
                                where: { id: disappearedSod.id },
                                data: fieldPayload,
                                select: { id: true }
                            });

                            if (nextSltsStatus === 'RETURN') {
                                await SODMaterialService.rollbackMaterialUsage(tx, disappearedSod.id, 'SYNC_SERVICE');
                                await LedgerService.rollbackSodTransaction(tx, disappearedSod.id);
                            }
                        }));
                        if (disError) {
                            console.error(`[SYNC-DISAPPEARED] Failed to process disappeared SOD ${disappearedSod.soNum}:`, disError);
                        } else {
                            updated++;
                        }
                    }
                } else if (!allPortalListsRead) {
                    // Not found, but one of the lists was not read: unknown, not missing. Try again next pass.
                    continue;
                } else {
                    // Off the worklist and not in the completed, rejected or returned lists: SLT's real status is unknown from the
                    // feeds. The order keeps its status, contractor and material; it only carries a note (portalMissingSince) that
                    // the Pending list shows with an icon. DISAPPEARED is now set by a person, on the Pending list.
                    missingNotes.push(disappearedSod.id);
                }
            }
            if (missingNotes.length > 0) {
                const [noteErr, noted] = await safe(prisma.serviceOrder.updateMany({
                    where: { id: { in: missingNotes }, portalMissingSince: null },
                    data: { portalMissingSince: new Date() },
                }));
                if (noteErr) console.error(`[SYNC-MISSING] Could not note the orders missing from the ${rtom} worklist:`, noteErr);
                else if (noted?.count) console.log(`[SYNC-MISSING] ${noted.count} order(s) newly noted as off the ${rtom} portal worklist (status unchanged).`);
            }
        }

        // A new SO number for the same connection: link it to the order it replaced
        if (!scopedToRange) await safe(this.linkReplacedOrders(opmcId));

        if (blockedByAuthority > 0) {
            const sample = authorityProtected.slice(0, 5).join(', ');
            console.log(`[SYNC-AUTHORITY] ${rtom}: live worklist reopen refused for ${blockedByAuthority} closed SOD(s)${authorityProtected.length > 5 ? ` (${sample}, ...)` : ` (${sample})`}.`);
        }

        if (created > 0 || updated > 0) {
            const [queueErr] = await safe(addJob(statsUpdateQueue, `stats-${opmcId}`, { opmcId, type: 'SINGLE_OPMC' }));
            if (queueErr) {
                console.warn(`[SYNC] Failed to queue stats update for OPMC ${opmcId} (Redis offline):`, queueErr);
            }
        }

        if (created > 0 || updated > 0) {
            const [err] = await safe((async () => {
                const { NotificationService } = await import('@/services/notification/notification.service');

                let title = `Service Orders Synced (${rtom})`;
                let message = '';
                if (created > 0 && updated > 0) {
                    message = `${created} new service orders were synced and ${updated} existing orders were updated for RTOM ${rtom}.`;
                } else if (created > 0) {
                    title = `New Service Orders Synced (${rtom})`;
                    message = `${created} new pending service orders were synced for RTOM ${rtom}.`;
                } else {
                    title = `Service Orders Updated (${rtom})`;
                    message = `${updated} existing service orders were updated for RTOM ${rtom}.`;
                }

                await NotificationService.notifyByAudience({
                    audience: 'SOD_PROJECT',
                    title,
                    message,
                    type: 'SYSTEM',
                    priority: 'MEDIUM',
                    link: `/service-orders?rtom=${encodeURIComponent(rtom)}&opmcId=${opmcId}`,
                    opmcId,
                    metadata: { count: created + updated, created, updated, opmcId, rtom },
                    // One row per recipient per RTOM per Master Tick bucket (was 80 events per RTOM
                    // per four hours): repeats inside the same bucket bump groupedCount on the row
                    // instead of inserting another alert.
                    dedupKey: `sod-sweep:${rtom}:${tickWindow().start.toISOString()}`
                });
            })());
            if (err) {
                console.error('[SYNC-NOTIFY] Failed to broadcast SOD notifications:', err);
            }
        }

        return { fetched: sltData.length, created, updated, skippedNoChange, blockedByPolicy: blockedByAuthority, decisions: statusDecisions };
    }

    /**
     * Parse scraped master details
     */
    // deepParse has been moved to SodUtils

    /**
     * Process bridge sync from chrome extension
     */
    static async bridgeSync(payload: {
        soNum?: string;
        allTabs?: Record<string, Record<string, string>>;
        teamDetails?: Record<string, string>;
        forensicAudit?: unknown[];
        materialDetails?: MaterialDetailInput[];
        currentUser?: string;
        activeTab?: string;
        url?: string;
        commentsList?: { date?: string; user?: string; comment?: string }[];
    }) {
        const { soNum, allTabs, teamDetails, forensicAudit } = payload;
        if (!soNum) return;

        const masterData: Record<string, string> = {};
        if (allTabs) {
            Object.values(allTabs).forEach((tabData) => {
                if (tabData && typeof tabData === 'object') {
                    Object.assign(masterData, tabData);
                }
            });
        }

        const deepData = SodUtils.deepParse(masterData);

        // Scraper header-leak guard: the plain-text capture can grab an adjacent
        // portal label as the value (CIRCUIT -> 'STATUS', ORDER TYPE -> 'LINE TYPE').
        // Reject junk before it overwrites synced portal truth; a voice number must
        // carry digits, an order/service type must not be one of the portal labels.
        const HEADER_LABELS = new Set(['STATUS', 'LINE TYPE', 'ORDER TYPE', 'SERVICE TYPE', 'SERVICE', 'TYPE', 'TEST TYPE', 'RECEIVED DATE', 'STATUS DATE', 'STATUSDATE', 'CIRCUIT', 'VOICE NUMBER', 'VOICENUMBER', 'PRIMARY', 'LEA', 'RTOM', 'PACKAGE', 'TASK', 'CUSTOMER NAME', 'ADDRESS', 'CONTRACTOR', 'CONTACT NO', 'CONNECTION DETAIL']);
        const isPlausibleVoice = (v: unknown): v is string => typeof v === 'string' && /\d{7,}/.test(v.replace(/\s/g, ''));
        const isPlausibleLabel = (v: unknown): v is string => typeof v === 'string' && v.trim().length >= 2 && !HEADER_LABELS.has(v.trim().toUpperCase());

        const mapping: Partial<Prisma.ServiceOrderUncheckedUpdateInput> = {
            rtom: masterData['RTOM'] || masterData['CON_RTOM'] || deepData['RTOM'],
            lea: masterData['LEA'],
            voiceNumber: [masterData['VOICENUMBER'], masterData['CIRCUIT'], masterData['VOICE NUMBER'], deepData['CIRCUIT'], masterData['PRIMARY']].find(isPlausibleVoice),
            orderType: [masterData['ORDER_TYPE'], masterData['ORDER TYPE'], deepData['ORDER TYPE']].find(isPlausibleLabel),
            serviceType: [masterData['S_TYPE'], masterData['SERVICE TYPE'], masterData['SERVICE'], deepData['SERVICE']].find(isPlausibleLabel),
            customerName: masterData['CON_CUS_NAME'] || masterData['CUS_NAME'] || masterData['CUSTOMER NAME'] || deepData['CUSTOMER NAME'],
            techContact: masterData['CON_TEC_CONTACT'] || masterData['CONTACT NO'] || masterData['CONTACT NUMBER'] || deepData['CONTACT NO'],
            address: masterData['ADDRE'] || masterData['ADDRESS'] || deepData['ADDRESS'],
            package: masterData['PKG'] || masterData['PACKAGE'] || deepData['PACKAGE'],
            iptv: masterData['IPTV'],
            dpDetails: masterData['DP'] || masterData['DP LOOP'] || deepData['DP LOOP'] || masterData['DP_DETAILS'] || masterData['CONNECTION POINT (DP)'],
            sales: masterData['SALES PERSON'] || masterData['SALES'] || deepData['SALES PERSON'],
        };

        let ontVal = masterData['ONT_ROUTER_SERIAL_NUMBER'] || masterData['ONT_ROUTER_SERIAL_NUMBER_'] || masterData['ONT'] || masterData['SERIAL'];
        const iptvSerials: string[] = [];

        Object.entries(masterData).forEach(([k, v]) => {
            const key = k.toLowerCase();
            const val = String(v).trim();
            if (!val || val.length < 5) return;

            // Match exact or startsWith to avoid picking up long concatenated table headers
            if (!ontVal && (key.startsWith('ont_router_serial') || key === 'ont serial' || key === 'serial')) {
                ontVal = val;
            }
            if (key.includes('iptv_cpe_serial') || key.includes('stb_serial') || key === 'stb serial') {
                if (!iptvSerials.includes(val)) iptvSerials.push(val);
            }
        });

        if (ontVal) mapping.ontSerialNumber = ontVal;

        const serviceOrder = await prisma.serviceOrder.findUnique({
            where: { soNum },
            include: { materialUsage: true }
        });

        // ── SLT API Fallback: fill missing header fields from portal data ──
        // Bridge extension may only capture material/team data (plain text headers missed)
        const missingCriticalFields = (!mapping.rtom && !mapping.customerName && !mapping.address) ||
            !mapping.voiceNumber || !mapping.orderType;
        if (missingCriticalFields) {
            try {
                // Try to resolve RTOM from PAT status record first
                let fallbackRtom = serviceOrder?.rtom && serviceOrder.rtom !== 'UNKNOWN' ? serviceOrder.rtom : null;
                if (!fallbackRtom) {
                    const patRecord = await prisma.sLTPATStatus.findFirst({
                        where: { soNum },
                        select: { rtom: true }
                    });
                    fallbackRtom = patRecord?.rtom || null;
                }
                if (fallbackRtom) {
                    // Search active, completed, and returned SODs for this RTOM
                    // Use last 180 days for completed/returned queries
                    const now = new Date();
                    const startDate = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
                    const endDate = now.toISOString().split('T')[0];
                    const [activeData, completedData, returnedData] = await Promise.all([
                        sltApiService.fetchServiceOrders(fallbackRtom).catch(() => []),
                        sltApiService.fetchCompletedSODs(fallbackRtom, startDate, endDate).catch(() => []),
                        sltApiService.fetchReturnedSODs(fallbackRtom, startDate, endDate).catch(() => [])
                    ]);
                    const allPortalData = [...activeData, ...completedData, ...returnedData];
                    const portalMatch = allPortalData.find(r => r.SO_NUM === soNum);
                    if (portalMatch) {
                        if (!mapping.rtom && portalMatch.RTOM) mapping.rtom = portalMatch.RTOM;
                        if (!mapping.customerName && portalMatch.CON_CUS_NAME) mapping.customerName = portalMatch.CON_CUS_NAME;
                        if (!mapping.address && portalMatch.ADDRE) mapping.address = portalMatch.ADDRE;
                        if (!mapping.voiceNumber && portalMatch.VOICENUMBER) {
                            mapping.voiceNumber = portalMatch.VOICENUMBER;
                        }
                        if (!mapping.orderType && portalMatch.ORDER_TYPE) mapping.orderType = portalMatch.ORDER_TYPE;
                        if (!mapping.serviceType && portalMatch.S_TYPE) mapping.serviceType = portalMatch.S_TYPE;
                        if (!mapping.techContact && portalMatch.CON_TEC_CONTACT) mapping.techContact = portalMatch.CON_TEC_CONTACT;
                        if (!mapping.package && portalMatch.PKG) mapping.package = portalMatch.PKG;
                        if (!mapping.lea && portalMatch.LEA) mapping.lea = portalMatch.LEA;
                        console.log(`[bridgeSync] Filled missing header fields for ${soNum} from SLT API (RTOM: ${fallbackRtom})`);
                    }
                }
            } catch (e) {
                console.warn(`[bridgeSync] SLT API fallback failed for ${soNum}:`, (e as Error).message);
            }
        }

        const capturedContractorName = masterData['CON_NAME'] || masterData['CONTRACTOR'] || masterData['CONTRACTOR NAME'] || masterData['CONTRACTOR_NAME'];
        if (capturedContractorName && (!mapping.contractorId || mapping.contractorId === "")) {
            const contractor = await prisma.contractor.findFirst({
                where: { name: { contains: capturedContractorName.trim(), mode: 'insensitive' } }
            });
            if (contractor) mapping.contractorId = contractor.id;
        }

        const portalStatus = (masterData['CON_STATUS'] || masterData['STATUS'] || deepData['STATUS'] || '').toString().toUpperCase();

        // Resolve normalized currentStatus early to avoid leftover portal form fields overriding active SODs
        const KNOWN_PORTAL_STATUSES = new Set([
            'COMPLETED', 'INSTALL_CLOSED', 'INSTALLCLOSED', 'PAT_OPMC_PASSED', 'PAT_PASSED', 'PAT_PASSED_OPMC', 'PATOPMC',
            'RETURN', 'RETURN_PENDING', 'RETURNPENDING', 'ASSIGN', 'ASSIGNED', 'INPROGRESS',
            'PROV_CLOSED', 'PROVCLOSED', 'CANCELLED', 'REJECTED', 'PENDING'
        ]);
        let rawStatusStr = (masterData['CON_STATUS'] || masterData['STATUS'] || deepData['STATUS'] || '').toString().toUpperCase().trim();
        if (!KNOWN_PORTAL_STATUSES.has(rawStatusStr)) {
            const urlStatusMatch = (payload.url || '').match(/sod=[A-Z0-9]+_([A-Z_]+)_\d+/i);
            const urlStatus = urlStatusMatch?.[1]?.toUpperCase();
            if (urlStatus && KNOWN_PORTAL_STATUSES.has(urlStatus)) {
                rawStatusStr = urlStatus;
            }
        }

        // Canonical normalization: resolve underscore-less tokens from SLT Portal
        const compactStatus = rawStatusStr.replace(/[\s_-]/g, '');
        let currentStatus = rawStatusStr;
        if (compactStatus === 'INSTALLCLOSED') {
            currentStatus = 'INSTALL_CLOSED';
        } else if (compactStatus === 'PROVCLOSED') {
            currentStatus = 'PROV_CLOSED';
        } else if (compactStatus === 'RETURNPENDING') {
            currentStatus = 'RETURN_PENDING';
        } else if (compactStatus === 'PATOPMC' || compactStatus === 'PATPASSED') {
            currentStatus = 'PAT_OPMC_PASSED';
        }

        const isActiveOrClosed = ['COMPLETED', 'INSTALL_CLOSED', 'PROV_CLOSED', 'INPROGRESS', 'ASSIGNED', 'ASSIGN', 'PENDING', 'PAT_OPMC_PASSED'].includes(currentStatus);

        const isServiceReturn = !isActiveOrClosed && (
            masterData['SERVICE RETURN'] === 'on' ||
            masterData['IS_RETURN'] === 'on' ||
            portalStatus.includes('RETURN') ||
            portalStatus.includes('REJECT') ||
            (SOD_RETURN_STATUSES as readonly string[]).includes(currentStatus)
        );

        if (isServiceReturn) {
            const rawReasonCandidate = [
                masterData['RETREASON_HIDDEN'],
                masterData['RTRESONALL_HIDDEN'],
                masterData['SOD RETURN'],
                masterData['RETURN REASON'],
                masterData['RETURNED REASON'],
                masterData['REASON'],
                masterData['rtresonall'],
                masterData['rt_reason'],
                portalStatus
            ].find(val => {
                const s = String(val || '').trim();
                return s && !s.includes('--Return Reason--');
            }) || 'NO OSP NW/PRIMARY/SECONDARY';

            const rawReason = String(rawReasonCandidate).trim();

            const rawCommentCandidate = [
                masterData['RETCMT_HIDDEN'],
                masterData['RTCMTALL_HIDDEN'],
                masterData['RETURN COMMENT'],
                masterData['RETURNED COMMENT'],
                masterData['COMMENT'],
                masterData['rtcmtall'],
                masterData['rt_comment']
            ].find(val => {
                const s = String(val || '').trim();
                return s && !s.includes('--Return Reason--');
            }) || '';

            const rawComment = String(rawCommentCandidate).trim();

            const classification = SODReturnClassifierService.classify(`${rawReason} ${rawComment}`);
            const formattedReason = rawReason.toUpperCase().trim();
            const commentPart = rawComment && rawComment.toUpperCase() !== formattedReason ? ` - ${rawComment}` : '';
            mapping.returnReason = formattedReason || rawComment
                ? `${formattedReason}${commentPart} (${classification.category})`
                : classification.category;

            const combinedComment = `Reason: ${rawReason}${rawComment ? ` | Comment: ${rawComment}` : ''}`;
            mapping.comments = serviceOrder?.comments
                ? (serviceOrder.comments.includes(combinedComment) ? serviceOrder.comments : `${serviceOrder.comments}\n${combinedComment}`)
                : combinedComment;

            if (!serviceOrder?.completedDate) mapping.completedDate = new Date();
        }

        const materialDetails = payload.materialDetails || [];
        const dropWireItem = materialDetails.find((m: MaterialDetailInput) => {
            const type = (m.TYPE || m.NAME || "").toUpperCase();
            return type && (type.includes('DROP WIRE') || type.includes('DWIRE') || type.includes('DW'));
        });

        if (dropWireItem && (dropWireItem.QTY !== undefined || dropWireItem.qty !== undefined)) {
            const qty = parseFloat(String(dropWireItem.QTY ?? dropWireItem.qty));
            if (!isNaN(qty)) mapping.dropWireDistance = qty;
        }

        let opmcId = serviceOrder?.opmcId;

        // Resolve the assigned portal team early — it drives both the OPMC
        // (region) fallback and the contractor/team linkage below. Portal team
        // names look like "SLTSKON_T14 - Anuradha".
        const teamName = (teamDetails?.['SELECTED TEAM'] || masterData['MOBILE_TEAM_DETAILS'] || masterData['TEAM_DETAILS'] || masterData['ASSIGNED_TEAM']) as string | undefined;
        let resolvedTeam: { id: string; contractorId: string; opmcId: string | null; opmc: { rtom: string } | null } | null = null;
        if (teamName) {
            const teamCode = teamName.split('-')[0].trim();
            resolvedTeam = await prisma.contractorTeam.findFirst({
                where: {
                    OR: [
                        { name: { contains: teamName.trim(), mode: 'insensitive' } },
                        { sltCode: teamCode.trim().toUpperCase() }
                    ]
                },
                select: { id: true, contractorId: true, opmcId: true, opmc: { select: { rtom: true } } }
            });
        }

        // RTOM sanity: the scraper can capture a neighbouring UI label (e.g.
        // "SERVICE ORDER") as the RTOM value on sod_details pages. Only accept
        // real RTOM codes (R-XX / R-XXX / R-XXXX).
        const isValidRtom = (v: unknown): v is string => typeof v === 'string' && /^R-[A-Z]{2,4}$/.test(v.trim().toUpperCase());
        const rtomVal = [mapping.rtom, serviceOrder?.rtom].find(isValidRtom)?.trim().toUpperCase();

        let resolvedRtom = rtomVal;

        // Priority 1: Use exact match or validated RTOM code from iShamp portal scraper (e.g. R-KX)
        if (!opmcId && rtomVal) {
            const opmc = await prisma.oPMC.findFirst({
                where: { rtom: rtomVal }
            }) || await prisma.oPMC.findFirst({
                where: { rtom: { contains: rtomVal.substring(0, 4), mode: 'insensitive' } }
            });
            if (opmc) {
                opmcId = opmc.id;
                resolvedRtom = opmc.rtom;
            }
        }

        // Priority 2: Fallback to assigned team's OPMC only if portal RTOM is missing/unmatched
        if (!opmcId && resolvedTeam?.opmcId) {
            opmcId = resolvedTeam.opmcId;
            resolvedRtom = resolvedTeam.opmc?.rtom || resolvedRtom;
        }

        // Never silently default to an arbitrary OPMC (previously the first
        // OPMC alphabetically, which dumped unknown-region SODs into R-AD):
        // a new SOD whose region cannot be resolved rejects the push instead.
        // The extension retry queue surfaces it as FAILED for manual triage.
        if (!opmcId) {
            throw AppError.validation(
                `Cannot determine region (OPMC) for SOD ${soNum}: portal RTOM missing/invalid and team "${teamName ?? 'N/A'}" is not mapped to an OPMC. Assign the region manually before re-syncing.`
            );
        }

        const isOffline = (payload.url && payload.url.toLowerCase().includes('offline')) ||
            (masterData['COMPLETION_MODE'] && String(masterData['COMPLETION_MODE']).toUpperCase().includes('OFFLINE'));

        const dataToUpdate: Partial<Prisma.ServiceOrderUncheckedUpdateInput> = {
            ...mapping,
            completionMode: isOffline ? 'OFFLINE' : (mapping.completionMode || serviceOrder?.completionMode || 'Standard'),
            rtom: resolvedRtom || rtomVal || serviceOrder?.rtom || 'UNKNOWN',
            opmcId,
            updatedAt: new Date(),
        };

        const rcvDate = SodUtils.safeParseDate(masterData['RECEIVED DATE'] || SodUtils.deepParse(masterData)['RECEIVED DATE']);
        if (rcvDate && !serviceOrder?.receivedDate) dataToUpdate.receivedDate = rcvDate;

        const stDate = SodUtils.safeParseDate(masterData['STATUS DATE'] || SodUtils.deepParse(masterData)['STATUS DATE']);
        if (stDate) dataToUpdate.statusDate = stDate;

        const isCompletedStatus =
            [SodStatus.COMPLETED, 'INSTALL_CLOSED', 'PAT_OPMC_PASSED', 'PAT_PASSED', 'PAT_PASSED_OPMC'].includes(currentStatus);

        if (isCompletedStatus && !isServiceReturn) {
            dataToUpdate.sltsStatus = currentStatus === 'INSTALL_CLOSED' ? SodStatus.INSTALL_CLOSED : SodStatus.COMPLETED;
            // Keep status field in sync with sltsStatus (fixes display on completed/install-closed pages)
            if (currentStatus === 'INSTALL_CLOSED') {
                dataToUpdate.status = 'INSTALL_CLOSED';
            } else {
                dataToUpdate.status = 'COMPLETED';
            }

            // 1. Work Done Date (INSTALL_CLOSED Date - Physical Field Work Completion)
            let installDate = serviceOrder?.completedDate;
            if (!installDate) {
                installDate = SodUtils.safeParseDate(masterData['INSTALL_CLOSED_DATE'] || masterData['COMPLETED DATE'] || masterData['COMPLETED_DATE'] || stDate);
            }

            if (!installDate && Array.isArray(payload.commentsList)) {
                const completionLog = payload.commentsList.find(c => {
                    const commentText = String(c.comment || c.user || '').toLowerCase();
                    return commentText.includes('install closed') || commentText.includes('service order completed') || commentText.includes('completed');
                });
                if (completionLog && completionLog.date) {
                    const parsedLogDate = SodUtils.safeParseDate(completionLog.date);
                    if (parsedLogDate) {
                        installDate = parsedLogDate;
                    }
                }
            }

            // Only set a completion date we actually know. The contractor-view
            // scrape carries no completion date field; fabricating the push time
            // would bucket the SOD into the push month (born-completed SODs whose
            // real completion was months earlier would surface on the wrong
            // completed page). Leave unset — completed-sod-sync enriches it from
            // the portal's CON_STATUS_DATE, and the completed page buckets
            // strictly by completedDate.
            // Last resort: the portal status date already stored for this row (CON_STATUS_DATE, the time the portal closed it).
            // Never the push time. Without this, a finished row the completed feed never re-lists kept no completion date and
            // dropped out of every report and invoice that filters by completedDate (62 rows found by the audit of 28 Nov 2026).
            if (!installDate && serviceOrder?.statusDate) installDate = serviceOrder.statusDate;
            if (installDate) {
                dataToUpdate.completedDate = installDate;
            }

            // 2. PAT Approval / OPMC System Completion Date (Caught by Extension)
            let patDate = SodUtils.safeParseDate(masterData['PAT_APPROVED_DATE'] || masterData['OPMC_PASSED_DATE'] || masterData['STATUS DATE'] || masterData['STATUS_DATE']);
            if (!patDate && Array.isArray(payload.commentsList)) {
                const patLog = payload.commentsList.find(c => {
                    const commentText = String(c.comment || c.user || '').toLowerCase();
                    return commentText.includes('pat') || commentText.includes('opmc') || commentText.includes('passed') || commentText.includes('approved');
                });
                if (patLog && patLog.date) {
                    const parsedPatDate = SodUtils.safeParseDate(patLog.date);
                    if (parsedPatDate) {
                        patDate = parsedPatDate;
                    }
                }
            }
            if (!patDate) patDate = new Date();

            // Store PAT System Completion Date explicitly
            if (['PAT_OPMC_PASSED', 'PAT_PASSED', 'PAT_PASSED_OPMC'].includes(currentStatus)) {
                dataToUpdate.opmcPatDate = patDate;
                dataToUpdate.sltsPatDate = patDate;
                // PAT_PASSED is the only value the approval chain and invoicing accept (PASSED is not)
                dataToUpdate.opmcPatStatus = 'PAT_PASSED';
                dataToUpdate.sltsPatStatus = 'PAT_PASSED';
                dataToUpdate.patStatus = 'PAT_OPMC_PASSED';
            }
        } else if (isServiceReturn || (SOD_RETURN_STATUSES as readonly string[]).includes(currentStatus)) {
            dataToUpdate.sltsStatus = SodStatus.RETURN;
            // The mapping block above already captured the raw portal reason + comment
            // (richer: includes rt_comment). Only fill gaps when it did not run
            // (status-token returns with no master return fields).
            if (!mapping.returnReason) {
                const rawReason = masterData['RETURN REASON'] || masterData['REJECTION REASON'] || rawStatusStr || 'Returned in external portal';
                const rawComment = String(masterData['RETCMT_HIDDEN'] || masterData['RTCMTALL_HIDDEN'] || masterData['RETURN COMMENT'] || masterData['rtcmtall'] || masterData['rt_comment'] || '').trim();
                const classification = SODReturnClassifierService.classify(`${rawReason} ${rawComment}`);
                const formattedReason = String(rawReason).toUpperCase().trim();
                const commentPart = rawComment && rawComment.toUpperCase() !== formattedReason ? ` - ${rawComment}` : '';
                dataToUpdate.returnReason = formattedReason || rawComment
                    ? `${formattedReason}${commentPart} (${classification.category})`
                    : classification.category;
                const fallbackComment = `[AI_CLASSIFIED] Reason: ${rawReason}${rawComment ? ` | Comment: ${rawComment}` : ''}`;
                dataToUpdate.comments = serviceOrder?.comments
                    ? (serviceOrder.comments.includes(fallbackComment) ? serviceOrder.comments : `${serviceOrder.comments}\n${fallbackComment}`)
                    : fallbackComment;
            }
            // Return date = the ERP capture time: when the bridge first learned the return
            // (new row) or caught the transition (active -> RETURN). Re-pushes of an
            // already-RETURN SOD touch nothing.
            if (!serviceOrder || serviceOrder.sltsStatus !== 'RETURN') {
                dataToUpdate.completedDate = new Date();
                dataToUpdate.returnedAt = new Date();
            }
            dataToUpdate.revenueAmount = null;
            dataToUpdate.contractorAmount = null;
        } else if (currentStatus === 'ASSIGN' || currentStatus === 'ASSIGNED') {
            dataToUpdate.sltsStatus = SodStatus.ASSIGNED;
            dataToUpdate.status = 'ASSIGNED';
        } else if (currentStatus === 'INPROGRESS') {
            dataToUpdate.sltsStatus = SodStatus.INPROGRESS;
            dataToUpdate.status = 'INPROGRESS';
        } else if (currentStatus === 'PENDING') {
            dataToUpdate.sltsStatus = SodStatus.PENDING;
            dataToUpdate.status = 'PENDING';
        } else if (currentStatus === 'PROV_CLOSED') {
            dataToUpdate.sltsStatus = SodStatus.PROV_CLOSED;
            dataToUpdate.status = SodStatus.PROV_CLOSED;
        }

        // When portal restores a RETURNED SOD to active status, clear return-specific fields
        const isActiveStatus = ['INPROGRESS', 'ASSIGNED', 'ASSIGN', 'PENDING', 'PROV_CLOSED'].includes(currentStatus);
        const isRestoring = (serviceOrder?.sltsStatus === 'RETURN' && isActiveStatus);
        if (isRestoring) {
            dataToUpdate.returnReason = null;
            dataToUpdate.completedDate = null; // Return date no longer applies once reactivated
            dataToUpdate.receivedDate = stDate || rcvDate || new Date();
            const prevReturnReason = serviceOrder.returnReason || 'Previous Return';
            const restoreDate = (stDate || new Date()).toLocaleDateString();
            const existingComments = serviceOrder.comments || '';
            if (!existingComments.includes('[SYNC-RESTORED]') || !existingComments.includes(restoreDate)) {
                const restoreComment = `[SYNC-RESTORED] Prev Return: ${prevReturnReason} | Reactivated: ${restoreDate}`;
                dataToUpdate.comments = existingComments ? `${existingComments}\n${restoreComment}` : restoreComment;
            }
            console.log(`[bridgeSync] Restoring RETURNED SOD ${soNum} to ${currentStatus} (prev: ${prevReturnReason}, reactivated: ${restoreDate})`);
        }

        // Team linkage reuses the team resolved during OPMC resolution above
        if (teamName) {
            dataToUpdate.directTeam = teamName.trim();
            if (resolvedTeam) {
                dataToUpdate.teamId = resolvedTeam.id;
                dataToUpdate.contractorId = resolvedTeam.contractorId;
            }
        }

        const oldStatus = serviceOrder?.sltsStatus || null;
        let syncedOrder: ServiceOrder | null = null;

        if (serviceOrder) {
            const isReturning = (dataToUpdate.sltsStatus === 'RETURN' && oldStatus !== 'RETURN');
            const isCompleting = (dataToUpdate.sltsStatus === 'COMPLETED' && oldStatus !== 'COMPLETED');
            syncedOrder = await prisma.$transaction(async (tx) => {
                const updated = await tx.serviceOrder.update({
                    where: { id: serviceOrder.id },
                    data: dataToUpdate
                });

                if (iptvSerials.length > 0) {
                    const txClient = tx as unknown as { sODIptvSerial: { deleteMany: (args: unknown) => Promise<unknown>; createMany: (args: unknown) => Promise<unknown> } };
                    await txClient.sODIptvSerial.deleteMany({
                        where: { serviceOrderId: serviceOrder.id }
                    });
                    await txClient.sODIptvSerial.createMany({
                        data: iptvSerials.map(sn => ({
                            serviceOrderId: serviceOrder.id,
                            serialNumber: sn
                        }))
                    });
                }

                if (isReturning) {
                    await SODMaterialService.rollbackMaterialUsage(tx, serviceOrder.id, 'BRIDGE_SYNC');
                    await LedgerService.rollbackSodTransaction(tx, serviceOrder.id);
                }

                const existingManualMaterials = (serviceOrder?.materialUsage || []).filter(
                    m => m.usageType !== 'PORTAL_SYNC'
                );
                const hasExistingManualUsage = existingManualMaterials.length > 0;

                if (hasExistingManualUsage) {
                    console.log(`[BRIDGE-SYNC] Preserving ${existingManualMaterials.length} manual material record(s) for SO ${soNum}. Portal material overwrite skipped.`);
                } else if (isCompleting || (updated.sltsStatus === SodStatus.COMPLETED && materialDetails.length > 0)) {
                    // SLT-reported material is stored by recordSltReportedMaterial (reference only). Stock and the
                    // consumption ledger are driven by the manual entry, never by this push.
                    if (updated.revenueAmount) {
                        await LedgerService.logSodRevenue(tx, updated.id, Number(updated.revenueAmount));
                    }

                    // The bridge is another completion writer. Keep its
                    // contractor cost posting identical to the manual path;
                    // the ledger idempotency key makes retries/replays safe.
                    if (isCompleting && updated.contractorAmount) {
                        const contractor = updated.contractorId
                            ? await tx.contractor.findUnique({
                                where: { id: updated.contractorId },
                                select: { name: true },
                            })
                            : null;
                        await LedgerService.logContractorAccrual(
                            tx,
                            updated.id,
                            Number(updated.contractorAmount),
                            contractor?.name || 'Unknown Contractor'
                        );
                    }
                }

                return updated;
            }, {
                timeout: 20000
            });
        } else {
            const createdSltsStatus = (dataToUpdate.sltsStatus as string) || 'INPROGRESS';
            // Workflow status must mirror the portal status coherently. The
            // SOD_STATUS_INVARIANT trigger only guards UPDATE, so an incoherent
            // born-terminal row is accepted at CREATE but becomes permanently
            // update-locked afterwards (every later write rejects). Map the
            // workflow status to the same terminal value on create.
            const createdWorkflowStatus =
                createdSltsStatus === 'RETURN' ? 'RETURN' as const
                    : createdSltsStatus === 'INSTALL_CLOSED' ? 'INSTALL_CLOSED' as const
                        : createdSltsStatus === 'PROV_CLOSED' ? 'PROV_CLOSED' as const
                            : ['COMPLETED', 'PAT_OPMC_PASSED', 'PAT_PASSED', 'PAT_PASSED_OPMC'].includes(createdSltsStatus) ? 'COMPLETED' as const
                                : createdSltsStatus === 'ASSIGNED' ? 'ASSIGNED' as const
                                    : 'PENDING' as const;
            syncedOrder = await (prisma.serviceOrder as unknown as { create: (args: { data: unknown }) => Promise<import('@prisma/client').ServiceOrder> }).create({
                data: {
                    ...dataToUpdate,
                    soNum: soNum || "",
                    status: createdWorkflowStatus,
                    sltsStatus: createdSltsStatus,
                    iptvSerials: iptvSerials.length > 0 ? {
                        create: iptvSerials.map(sn => ({ serialNumber: sn }))
                    } : undefined
                }
            });
            // Born-RETURN bridge creates bypass handlePostUpdate — seed the RETURN
            // history entry so Work History shows the return event.
            if (syncedOrder.sltsStatus === 'RETURN') {
                const [histErr] = await safe(prisma.serviceOrderStatusHistory.create({
                    data: { serviceOrderId: syncedOrder.id, status: 'RETURN', statusDate: syncedOrder.completedDate ?? new Date() }
                }));
                if (histErr) console.error('[BRIDGE-SYNC] Failed to seed born-RETURN history:', histErr);
            }
        }

        // Sync comments list to ServiceOrderComment table if present in payload
        const payloadRecord = payload as Record<string, unknown>;
        const rawHistory = (payloadRecord.history as Array<Record<string, unknown>> | undefined) || [];
        const commentsList = (payload.commentsList as Array<Record<string, unknown>> | undefined) || rawHistory;
        if (syncedOrder && commentsList.length > 0) {
            const [commentErr] = await safe((async () => {
                for (const cItem of commentsList) {
                    const c = cItem as Record<string, unknown>;
                    const dateStr = (c.date || c.DATE || c.TIME) as string | undefined;
                    const parsedDate = dateStr ? new Date(dateStr) : new Date();
                    const userStr = (c.user || c.USER || c.NAME || c['UPDATED BY'] || 'Unknown') as string;
                    const commentStr = (c.comment || c.REMARKS || c.COMMENT || c.STATUS || '') as string;
                    if (!commentStr) continue;
                    const formattedComment = `[Portal Comment by ${userStr}]: ${commentStr}`;

                    const existingComment = await prisma.serviceOrderComment.findFirst({
                        where: {
                            serviceOrderId: syncedOrder.id,
                            comment: formattedComment
                        }
                    });

                    if (!existingComment) {
                        await prisma.serviceOrderComment.create({
                            data: {
                                serviceOrderId: syncedOrder.id,
                                comment: formattedComment,
                                createdAt: isNaN(parsedDate.getTime()) ? new Date() : parsedDate
                            }
                        });
                    }
                }
            })());
            if (commentErr) {
                console.error('[BRIDGE-SYNC] Failed to sync comments history:', commentErr);
            }
        }

        if (syncedOrder && syncedOrder.sltsStatus !== oldStatus) {
            await safe((async () => {
                // Audit trail: single-SOD bridge pushes bypass handlePostUpdate on purpose
                // (publishing sod.status_changed here would double-fire the notification below)
                // Event-date discipline: never label a completion event with the push
                // time. A born-terminal SOD (the extension saw it already completed)
                // carries no truthful completion date — completed-sod-sync seeds its
                // history event later, dated with the portal's real date. Writing
                // COMPLETED@push-time here made the Daily Report count the birth day
                // instead of the actual completion day.
                const bornTerminalWithoutDate =
                    [SodStatus.COMPLETED, SodStatus.INSTALL_CLOSED].includes(syncedOrder.sltsStatus as SodStatus) &&
                    !syncedOrder.completedDate && !syncedOrder.statusDate;
                if (!bornTerminalWithoutDate) {
                    const { ServiceOrderRepository } = await import('@/repositories/service-order.repository');
                    await ServiceOrderRepository.createStatusHistory({
                        serviceOrderId: syncedOrder.id,
                        status: syncedOrder.sltsStatus,
                        statusDate: syncedOrder.completedDate || syncedOrder.statusDate || new Date()
                    });
                }
                const { StatsService } = await import('@/lib/stats.service');
                await StatsService.handleStatusChange(syncedOrder.opmcId, oldStatus, syncedOrder.sltsStatus);

                if (syncedOrder.sltsStatus === 'RETURN') {
                    const { NotificationService } = await import('@/services/notification/notification.service');
                    await NotificationService.notifyByAudience({
                        audience: 'PROJECT_MANAGERS',
                        title: 'SOD Returned (Bridge Sync)',
                        message: `Service Order ${syncedOrder.soNum} was marked as RETURN via Extension. Reason: ${mapping.returnReason || 'N/A'}.`,
                        type: 'PROJECT',
                        priority: 'HIGH',
                        link: '/service-orders/work-order/return',
                        opmcId: syncedOrder.opmcId,
                        metadata: { soNum: syncedOrder.soNum, id: syncedOrder.id, opmcId: syncedOrder.opmcId }
                    });
                }
            })());
        }

        const voiceStatus = masterData['VOICE_TEST_RESULT'] || masterData['VOICE TEST'] || null;

        let finalForensicAudit = forensicAudit || [];
        if (!finalForensicAudit || finalForensicAudit.length === 0) {
            const extractedAudit = [];
            for (let i = 1; i <= 50; i++) {
                const name = masterData[`${i}IMGDN_HIDDEN`];
                const uuid = masterData[`${i}IMGN_HIDDEN`];
                if (name) {
                    extractedAudit.push({
                        name: name,
                        status: uuid ? 'OK' : 'MISSING',
                        uuid: uuid || undefined
                    });
                }
            }
            if (extractedAudit.length > 0) {
                finalForensicAudit = extractedAudit;
            }
        }

        if (finalForensicAudit && finalForensicAudit.length > 0 && soNum) {
            await prisma.sODForensicAudit.upsert({
                where: { soNum },
                update: { auditData: finalForensicAudit as Prisma.InputJsonValue, voiceTestStatus: voiceStatus, updatedAt: new Date() },
                create: { soNum, auditData: finalForensicAudit as Prisma.InputJsonValue, voiceTestStatus: voiceStatus }
            });
        }

        // SLT-reported material: kept as reference data for the manual-vs-SLT deviation check.
        // It never creates SODMaterialUsage rows, moves stock or posts to the ledger.
        if (materialDetails.length > 0 && syncedOrder) {
            const [reportErr] = await safe(SODSltReportedMaterialService.record(prisma as unknown as import('@/types/inventory/inventory-service.types').TransactionClient, syncedOrder.id, materialDetails, {
                materialSource: syncedOrder.materialSource,
                source: 'EXTENSION',
                reportedBy: payload.currentUser || null,
            }));
            if (reportErr) console.error(`[BRIDGE-SYNC] Failed to record SLT-reported material for SO ${soNum}:`, reportErr);
        }

        await safe((async () => {
            if (soNum) {
                const existing = await prisma.extensionRawData.findFirst({
                    where: { soNum }
                });
                if (existing) {
                    await prisma.extensionRawData.update({
                        where: { id: existing.id },
                        data: {
                            sltUser: payload.currentUser || null,
                            activeTab: payload.activeTab || 'SYNC_PUSH',
                            url: payload.url || null,
                            scrapedData: payload as unknown as Prisma.InputJsonValue,
                            updatedAt: new Date()
                        }
                    });
                } else {
                    await prisma.extensionRawData.create({
                        data: {
                            soNum,
                            sltUser: payload.currentUser || null,
                            activeTab: payload.activeTab || 'SYNC_PUSH',
                            url: payload.url || null,
                            scrapedData: payload as unknown as Prisma.InputJsonValue
                        }
                    });
                }
            }
        })());

        return {
            success: true,
            id: syncedOrder?.id,
            soNum: syncedOrder?.soNum,
            message: 'Bridge sync successful.'
        };
    }
}
