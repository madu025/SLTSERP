import { patFieldsFromCompletedFeed } from '@/lib/sod-pat-from-feed';
import { hoApprovedRows, portalStatusRows } from '@/lib/sod-portal-status';
import { onPortalCompleted, portalWorkDate } from '@/lib/sod-dates';
import { SODPortalStatusService } from './sod-portal-status.service';
import { portalCompletedAtFromRow } from '@/lib/sod-portal-completed';
import { prisma } from '@/lib/prisma';
import { Prisma } from '@prisma/client';
import { sltApiService } from '@/services/slt/slt-api.service';
import { SODLifecycleService, SERVICE_ORDER_STATUS_VALUES } from '@/services/service-order/sod.lifecycle.service';
import { SodStatus, backfillReceiptDate } from '@/lib/constants/sod-constants';
import { format, endOfMonth, subDays } from 'date-fns';
import { applySodStatus, countDecision } from './sync/sod-status.writer';
import { isTerminalSltsStatus, workflowStatusFor } from '@/lib/constants/sod-status-policy';
import { SyncAuditService, tickWindow, COMPLETED_SYNC_EVERY_MS } from './sync/sync-audit.service';
import { emptySyncCounters } from './sync/types';
import { safe } from '@/utils/safe-await.util';

/** Set after the one run that read the portal status of every order closed since November 2026. */
const PORTAL_STATUS_BACKFILL_KEY = 'PORTAL_STATUS_BACKFILL';

export class CompletedSODSyncService {
    /**
     * Sync completed SODs based on PAT success data
     * This uses the existing PAT success endpoint which works
     *
     * Census: one SyncRun row per Master Tick bucket. The data window is deliberately wide (the whole
     * current month, so late-arriving closures are never missed), which is why the dedup key is the
     * tick bucket and not the date range - see tickWindow(). A double-fired tick inside the same
     * bucket resolves to the same key and is refused instead of re-walking and re-notifying.
     */
    static async syncCompletedSODs(customStartDate?: string, customEndDate?: string): Promise<{
        checked: number;
        completed: number;
        enriched: number;
        blockedByPolicy: number;
        errors: string[];
    }> {
        const window = customStartDate
            ? { start: new Date(customStartDate), end: customEndDate ? new Date(customEndDate) : new Date() }
            : tickWindow(new Date(), COMPLETED_SYNC_EVERY_MS);
        const run = await SyncAuditService.startRun({ feed: 'COMPLETED', window });
        if (run.state !== 'STARTED') {
            console.log(`[COMPLETED-SOD-SYNC] Pass refused (${run.state}, key ${run.windowKey})`);
            return { checked: 0, completed: 0, enriched: 0, blockedByPolicy: 0, errors: [] };
        }

        console.log(`[COMPLETED-SOD-SYNC] Starting sync... (Mode: ${customStartDate ? 'FULL HISTORY' : 'BACKGROUND/RECENT'})`);

        const today = new Date();

        let startDate: string;
        let endDate: string;
        if (customStartDate) {
            startDate = customStartDate;
            endDate = customEndDate || format(endOfMonth(today), 'yyyy-MM-dd');
        } else if (!(await prisma.systemSetting.findUnique({ where: { key: PORTAL_STATUS_BACKFILL_KEY } }))) {
            // Once: the portal status of the orders closed since November 2026
            startDate = '2026-11-01';
            endDate = format(endOfMonth(today), 'yyyy-MM-dd');
        } else {
            // Every run reads the portal status changes of the last 5 days. Once a night (the first run after 00:00 on the
            // server clock) it reads the last 45 days, so a status the portal dates back, also into the previous month, is
            // still picked up. (Until 1 Dec 2026: 3 days, and the current month only at midnight and on days 1-3.)
            const isNightlyWideRun = today.getHours() === 0 && today.getMinutes() < 10;
            startDate = format(subDays(today, isNightlyWideRun ? 45 : 5), 'yyyy-MM-dd');
            endDate = customEndDate || format(endOfMonth(today), 'yyyy-MM-dd');
        }

        const errors: string[] = [];
        const counters = emptySyncCounters();
        const decisions: Record<string, number> = {};
        let completedCount = 0;
        let enrichedCount = 0;
        let checkedCount = 0;
        let blockedByPolicy = 0;

        try {
            // Get all OPMCs with RTOM
            const opmcs = await prisma.oPMC.findMany({
                select: { id: true, name: true, rtom: true },
                orderBy: { rtom: 'asc' }
            });

            for (const opmc of opmcs) {
                try {
                    console.log(`[COMPLETED-SOD-SYNC] [DEBUG] 🔍 Checking OPMC: ${opmc.name} (${opmc.rtom}) from ${startDate}`);

                    // 1. Fetch Completed SODs
                    const completedResults = await sltApiService.fetchCompletedSODs(opmc.rtom, startDate, endDate);

                    // 2. Fetch APPROVED (PAT_PASSED) SODs — fully completed, merge into same processing
                    const approvedResults = await sltApiService.fetchApprovedSODs(opmc.rtom, startDate, endDate);

                    const allResults = [...completedResults, ...approvedResults];
                    checkedCount += allResults.length;

                    // Deduplicate results to prevent collisions in the loop
                    const uniqueCompletedMap = new Map();
                    allResults.forEach(r => {
                        if (r.SO_NUM) {
                            uniqueCompletedMap.set(r.SO_NUM, r);
                        }
                    });
                    const uniqueResults = Array.from(uniqueCompletedMap.values());

                    // Read from every row: the approved row replaces the COMPLETED one in the merged list.
                    const portalDone = new Map<string, Date>();
                    for (const r of allResults) {
                        const at = portalCompletedAtFromRow(r.CON_STATUS, r.CON_STATUS_DATE);
                        if (r.SO_NUM && at) portalDone.set(r.SO_NUM, at);
                    }

                    // The approved row of an order replaces its completed row above; the work date comes only from a row that dates the work.
                    const workDates = new Map<string, Date>();
                    for (const r of allResults) {
                        const at = portalWorkDate(r, (v) => sltApiService.parseStatusDate(v));
                        if (r.SO_NUM && at) workDates.set(r.SO_NUM, at);
                    }

                    console.log(`[COMPLETED-SOD-SYNC] [DEBUG] 📡 Found ${uniqueResults.length} unique completed records for ${opmc.rtom}`);

                    // Batch query matching local service orders to resolve N+1 issue
                    const allSoNums = uniqueResults.map(r => r.SO_NUM);
                    const localSODsBatch = allSoNums.length > 0 ? await prisma.serviceOrder.findMany({
                        where: { soNum: { in: allSoNums } },
                        select: { id: true, soNum: true, opmcId: true, sltsStatus: true, status: true, completedDate: true, customerName: true, ontSerialNumber: true, receivedDate: true, statusDate: true, orderType: true, package: true, serviceType: true, lea: true, woroTaskName: true, woroSeit: true, ftthInstSeit: true, ftthWifi: true, iptv: true, dropWireDistance: true, revenueAmount: true, contractorAmount: true, opmcPatStatus: true, opmcPatDate: true, sltsPatStatus: true, hoPatStatus: true, portalCompletedAt: true, installClosedAt: true }
                    }) : [];

                    // Group local service orders by soNum in-memory
                    type LocalSodRow = { id: string, soNum: string | null, opmcId: string, sltsStatus: string, status: string, completedDate: Date | null, customerName: string | null, ontSerialNumber: string | null, receivedDate: Date | null, statusDate: Date | null, orderType: string | null, package: string | null, serviceType: string | null, lea: string | null, woroTaskName: string | null, woroSeit: string | null, ftthInstSeit: string | null, ftthWifi: string | null, iptv: string | null, dropWireDistance: unknown, revenueAmount: unknown, contractorAmount: unknown, opmcPatStatus: string | null, opmcPatDate: Date | null, sltsPatStatus: string | null, hoPatStatus: string | null, portalCompletedAt: Date | null, installClosedAt: Date | null };
                    const localSODsMap = new Map<string, LocalSodRow[]>();
                    localSODsBatch.forEach(sod => {
                        const key = sod.soNum;
                        if (key) {
                            if (!localSODsMap.has(key)) {
                                localSODsMap.set(key, []);
                            }
                            localSODsMap.get(key)!.push(sod);
                        }
                    });

                    const resolveSltsStatus = (conStatus: string): SodStatus => {
                        const statusUpper = (conStatus || '').toUpperCase();
                        // Preserve INSTALL_CLOSED explicitly
                        if (statusUpper === 'INSTALL_CLOSED') return SodStatus.INSTALL_CLOSED;
                        // PAT_OPMC_REJECTED from COMPLETED_SLTS endpoint means work is done (quality issue only)
                        // Per domain rule: all records from COMPLETED_SLTS are work-order complete
                        if (statusUpper === 'PAT_OPMC_REJECTED') return SodStatus.COMPLETED;
                        // Delegate the rest to the canonical mapper. Deliberately not forced to
                        // COMPLETED: an unrecognised portal string resolves to INPROGRESS, and this feed
                        // must not back-complete a row that is genuinely still open (completedDate drives
                        // billing recognition). Rows that are already closed are protected at the write
                        // site by `preserveTerminal`.
                        return SODLifecycleService.mapExternalStatusToSltsStatus(statusUpper) as SodStatus;
                    };

                    // Batch objects
                    const missingSodsToCreate: Prisma.ServiceOrderCreateManyInput[] = [];
                    // Mark C1: birth-history seed metadata for CASE B rows, kept parallel to
                    // missingSodsToCreate. Only the status is captured; D-C2 dates every birth event at
                    // the row's ERP createdAt after createMany (see the seed block below), never the
                    // portal CON_STATUS_DATE, so a born-terminal SOD cannot inflate the Daily Report.
                    const missingSeedMeta: { soNum: string; status: string }[] = [];

                    // Process each unique completed SOD record sequentially for existing (to protect ledger tx)
                    // and collect missing ones for a single bulk insert
                    for (const sltData of uniqueResults) {
                        try {
                            const finalSltsStatus = resolveSltsStatus(sltData.CON_STATUS);
                            const isWiredOnly = finalSltsStatus === SodStatus.PROV_CLOSED;

                            // CHECK MAP: Look for ANY record with this SO_NUM
                            const localSODs = localSODsMap.get(sltData.SO_NUM) || [];

                            const isTransitioningToInstallClosed = finalSltsStatus === SodStatus.INSTALL_CLOSED && localSODs[0] && !isTerminalSltsStatus(localSODs[0].sltsStatus);
                            const hasStaleCompletedDate = finalSltsStatus === SodStatus.INSTALL_CLOSED && localSODs[0] && (
                                !localSODs[0].completedDate ||
                                (localSODs[0].receivedDate && Math.abs(localSODs[0].completedDate.getTime() - localSODs[0].receivedDate.getTime()) < 1000)
                            );
                            const portalDate = sltApiService.parseStatusDate(sltData.CON_STATUS_DATE) || new Date();
                            const workDate = workDates.get(sltData.SO_NUM) ?? null;
                            const rawCompletedDate = workDate ?? portalDate;
                            // For returned SODs that are re-completed, CON_STATUS_DATE might be the original date
                            // Use receivedDate (reactivation date) if it's later than CON_STATUS_DATE
                            // The portal's own status date, also when the order turns INSTALL_CLOSED here only now (a late sync or a
                            // backfill): stamping the sync time put a January installation in November's list.
                            const anchoredDate = (localSODs[0]?.receivedDate && rawCompletedDate < localSODs[0].receivedDate)
                                ? localSODs[0].receivedDate
                                : rawCompletedDate;
                            // Never a completion in the future (a misread date put one order on 31 Dec)
                            const completedDate = anchoredDate.getTime() > Date.now() ? new Date() : anchoredDate;
                            const isCompletionStatus = finalSltsStatus === SodStatus.COMPLETED || finalSltsStatus === SodStatus.INSTALL_CLOSED;
                            // Receipt anchor: the portal sends no received-on value for closed
                            // records, and stamping the completion instant as the receipt date made
                            // August jobs show up as "Received Today". Use the date embedded in the
                            // SOD number (never later than the completion).
                            const receiptDate = backfillReceiptDate(sltData.SO_NUM, completedDate);
                            // Enum-guard legacy status — raw portal strings outside the enum must not hit Prisma
                            // For the `status` field: fall back to finalSltsStatus when legacyStatus is undefined
                            // (e.g. PROV_CLOSED is valid for sltsStatus but may not be in the legacy status enum)
                            const rawStatus = (sltData.CON_STATUS || '').toUpperCase();
                            const isPatPassedStatus = rawStatus.includes('PAT_PASSED') || rawStatus.includes('APPROVED') || rawStatus === 'PAT_OPMC_PASSED';
                            const legacyStatus = workflowStatusFor(SERVICE_ORDER_STATUS_VALUES.has(rawStatus) ? rawStatus : finalSltsStatus, finalSltsStatus);
                            const distanceStr = sltData.FTTH_INST_SIET?.replace(/[^0-9.]/g, '');
                            const dropWireDistance = distanceStr ? parseFloat(distanceStr) : undefined;

                            if (localSODs.length > 0) {
                                // CASE A: Exists
                                // Update if status differs or completedDate missing
                                for (const localSOD of localSODs) {
                                    // An install-closed order turns COMPLETED when the portal says it is completed or at a PAT step
                                    // (owner, 5 Dec 2026). Any other feed value leaves it install closed.
                                    const preserveInstallClosed = localSOD.sltsStatus === 'INSTALL_CLOSED' && finalSltsStatus !== SodStatus.COMPLETED;
                                    // A record from the completion feed never reopens a closed row. An
                                    // unmapped CON_STATUS resolves to INPROGRESS, and honouring it demoted
                                    // a measured 73 SODs from COMPLETED every pass, only for the disappeared
                                    // recovery later in the same pass to write them back—two history rows
                                    // and one duplicate completion notification per SOD per pass. Keeping the
                                    // stored status makes the door return NO_CHANGE, so nothing is written.
                                    const preserveTerminal = isTerminalSltsStatus(localSOD.sltsStatus) && !isTerminalSltsStatus(finalSltsStatus);
                                    const effectiveSltsStatus = preserveTerminal
                                        ? localSOD.sltsStatus as SodStatus
                                        : preserveInstallClosed ? SodStatus.INSTALL_CLOSED : finalSltsStatus;
                                    const effectiveLegacyStatus = preserveTerminal
                                        ? localSOD.status as string
                                        : preserveInstallClosed ? 'INSTALL_CLOSED' : legacyStatus;

                                    // D-M8: preserveTerminal is a second, stricter gate that runs BEFORE the
                                    // policy door and is NOT gated by SYNC_STATUS_POLICY (defaults enforce), so
                                    // its suppressions were invisible to the SyncRun census and blockedByPolicy.
                                    // Record a REAL TERMINAL_PROTECTED block whenever it holds the row back from
                                    // the feed's status (blockedWouldBe=false: it truly blocks in every mode, it
                                    // is not hypothetical). RETURN alignment: this feed's actor is always
                                    // PORTAL_COMPLETED (applySodStatus below) and policy rule 3 exempts ONLY
                                    // actor PORTAL_RETURN, so rule 3 already refuses COMPLETED->RETURN here -
                                    // preserveTerminal is aligned with rule 3 and needs no exemption of its own.
                                    // Core suppression behaviour is unchanged. Residual: when the row also lacks a
                                    // completedDate the applySodStatus call below still runs to backfill it and
                                    // records its own NO_CHANGE, so the census shows TERMINAL_PROTECTED +
                                    // NO_CHANGE for that row; blockedByPolicy is not double-counted because the
                                    // writer returns refusedByPolicy=false for NO_CHANGE.
                                    if (preserveTerminal && finalSltsStatus !== localSOD.sltsStatus) {
                                        countDecision(decisions, { allow: false, reason: 'TERMINAL_PROTECTED' }, false);
                                        blockedByPolicy++;
                                    }

                                    // Only the status and dates move then: comments, amounts and PAT fields stay as they are
                                    const completingInstallClose = localSOD.sltsStatus === 'INSTALL_CLOSED' && effectiveSltsStatus === SodStatus.COMPLETED;
                                    // The completion first read, else this pass's: a later row can restate the date. One dated before the
                                    // install is not this one
                                    const installedAt = localSOD.installClosedAt ?? localSOD.completedDate;
                                    const portalCompletion = [localSOD.portalCompletedAt, portalDone.get(sltData.SO_NUM)]
                                        .find((at): at is Date => !!at && (!installedAt || at >= installedAt)) ?? null;

                                    const needsDateHealing = isCompletionStatus && (
                                        !localSOD.completedDate ||
                                        (localSOD.receivedDate && Math.abs(localSOD.completedDate.getTime() - localSOD.receivedDate.getTime()) < 1000)
                                    );

                                    if (localSOD.sltsStatus !== effectiveSltsStatus || needsDateHealing) {
                                        // If SOD was previously DISAPPEARED, clear the stale
                                        // "[AUTO-SYNC] Disappeared from active portal list" comment
                                        const wasDisappeared = localSOD.sltsStatus === SodStatus.DISAPPEARED;
                                    
                                        // Status identity goes through the single writer (defect O10: this
                                        // feed used to write status through the facade and then patch it
                                        // again with a raw update). Everything else stays a normal update.
                                        const write = await applySodStatus({
                                            sodId: localSOD.id,
                                            soNum: localSOD.soNum as string,
                                            opmcId: localSOD.opmcId,
                                            next: {
                                                sltsStatus: effectiveSltsStatus,
                                                status: effectiveLegacyStatus,
                                                completedDate: completingInstallClose
                                                    ? portalCompletion ?? localSOD.completedDate
                                                    : isCompletionStatus && workDate ? completedDate : localSOD.completedDate,
                                                completionDateUnknown: completingInstallClose ? !portalCompletion : !workDate,
                                            },
                                            // the row's own date may be a PAT date: without a completion the stored dates stay
                                            anchor: completingInstallClose ? portalCompletion ?? localSOD.statusDate : completedDate,
                                            historyAt: completingInstallClose && !portalCompletion ? new Date() : undefined,
                                            actor: 'PORTAL_COMPLETED',
                                            reason: 'COMPLETED_FEED',
                                        });
                                        countDecision(decisions, write.decision, write.wouldHaveBlocked);
                                        if (!write.changed) counters.skippedNoChange++;
                                    
                                        // Direct lightweight update with minimal select to prevent N+1 relation fetch and RETURNING * egress
                                        const distance = dropWireDistance ?? 0;
                                        const { SODInvoicingService } = await import('./sod.invoicing.service');
                                        const amounts = await safe(SODInvoicingService.calculateAmounts(localSOD.opmcId, distance));
                                        const revenueAmount = amounts[1]?.revenueAmount;
                                        const contractorAmount = amounts[1]?.contractorAmount;

                                        // CON_WORO_SEIT is the SEIT, the equipment serial (it fills ontSerialNumber below), not the team that did the
                                        // work. It used to be stored as directTeam and looked up as a team code: 2,233 of 2,291 finished orders of
                                        // Nov 2026 showed their ONT serial as the "portal team" (owner, 28 Nov 2026). The completed feed carries no
                                        // team, so it no longer sets team, contractor or directTeam.

                                        if (!completingInstallClose) {
                                            await prisma.serviceOrder.update({
                                                where: { id: localSOD.id },
                                                data: {
                                                    wiredOnly: isWiredOnly,
                                                    dpDetails: sltData.DP,
                                                    ontSerialNumber: localSOD.ontSerialNumber ? localSOD.ontSerialNumber : (sltData.CON_WORO_SEIT || undefined),
                                                    dropWireDistance: dropWireDistance,
                                                    revenueAmount: revenueAmount ?? undefined,
                                                    contractorAmount: contractorAmount ?? undefined,
                                                    ...(isPatPassedStatus ? { opmcPatStatus: 'PAT_PASSED', sltsPatStatus: 'PAT_PASSED', opmcPatDate: completedDate } : {}),
                                                    comments: wasDisappeared ? null : `Auto-updated via Sync (${sltData.CON_STATUS})`,
                                                },
                                                select: { id: true }
                                            });

                                            if (sltData.IPTV && String(sltData.IPTV).trim().length > 5) {
                                                const iptvSerial = String(sltData.IPTV).trim();
                                                await prisma.sODIptvSerial.deleteMany({ where: { serviceOrderId: localSOD.id } });
                                                await prisma.sODIptvSerial.create({
                                                    data: { serviceOrderId: localSOD.id, serialNumber: iptvSerial }
                                                });
                                            }
                                        }

                                        if (write.refusedByPolicy) {
                                            blockedByPolicy++;
                                            console.log(`[COMPLETED-SYNC] ${localSOD.soNum} refused by the status policy (${write.decision.reason}${write.wouldHaveBlocked ? ', logonly: written anyway' : ''}).`);
                                        }
                                        completedCount++;
                                    } else if (!localSOD.customerName && sltData.CON_CUS_NAME) {
                                        // Identity backfill: bridge-born SODs completed via the contractor
                                        // portal view are created without customer fields (the contr/sod_details
                                        // scrape carries no CON_CUS_NAME/ADDRE, and the SLT API fallback is
                                        // skipped on create because the RTOM is not yet resolvable), and the
                                        // status guard above skips them forever once COMPLETED with a date.
                                        // Null-fill identity fields from the OPMC completed record —
                                        // existing values are never overwritten.
                                        await prisma.serviceOrder.update({
                                            where: { id: localSOD.id },
                                            data: {
                                                customerName: sltData.CON_CUS_NAME,
                                                ...(sltData.ADDRE ? { address: sltData.ADDRE } : {}),
                                                ...(sltData.CON_TEC_CONTACT ? { techContact: sltData.CON_TEC_CONTACT } : {}),
                                                ...(isPatPassedStatus ? { opmcPatStatus: 'PAT_PASSED', sltsPatStatus: 'PAT_PASSED', opmcPatDate: completedDate } : {}),
                                            },
                                            select: { id: true }
                                        });
                                        enrichedCount++;
                                    }

                                    // When SLT completed the order in the portal. The ERP keeps INSTALL_CLOSED, so this date is the only record of the
                                    // portal completion; the daily report's Completed column counts by it (1 Dec 2026: report 10, portal 350).
                                    // Only a COMPLETED row carries that date: a later PAT row restates CON_STATUS_DATE as the PAT date.
                                    const portalCompletedAt = portalDone.get(sltData.SO_NUM) ?? null;
                                    if (portalCompletedAt && !localSOD.portalCompletedAt) {
                                        const current = await prisma.serviceOrder.findUnique({ where: { id: localSOD.id }, select: { sltsStatus: true, completedDate: true, installClosedAt: true } });
                                        const dates = current ? onPortalCompleted(current, portalCompletedAt) : null;
                                        await prisma.serviceOrder.update({ where: { id: localSOD.id }, data: { portalCompletedAt, ...dates }, select: { id: true } });
                                    }

                                    // PAT moves on in the portal while an order keeps its (terminal) status here: PAT_OPMC_PASSED passes the OPMC PAT, and
                                    // COMPLETED / PAT_CORRECTED after a rejection means it was corrected. Without this an order already INSTALL_CLOSED kept
                                    // "PAT rejected" for good (voice 0112142618 and 0112537917, 30 Nov 2026).
                                    const patFix = patFieldsFromCompletedFeed(sltData.CON_STATUS, rawCompletedDate, localSOD);
                                    if (Object.keys(patFix).length > 0) {
                                        await prisma.serviceOrder.update({ where: { id: localSOD.id }, data: patFix, select: { id: true } });
                                        enrichedCount++;
                                    }

                                    // Field backfill for a finished row whose status did not change here. Most orders reach INSTALL_CLOSED first
                                    // through the RTOM sweep (PROV_CLOSED -> INSTALL_CLOSED), so when this feed sees them the status already
                                    // matches and the full update above never runs: 3,942 of 6,218 Install Closed orders of Nov 2026 had no ONT
                                    // serial, drop wire or revenue (owner, 28 Nov 2026). Null-fill only: a stored value or comment is never changed.
                                    const ranFullUpdate = !completingInstallClose && (localSOD.sltsStatus !== effectiveSltsStatus || needsDateHealing);
                                    const seit = sltData.CON_WORO_SEIT?.trim() || null;
                                    const missingSerial = !localSOD.ontSerialNumber && !!seit;
                                    const missingDistance = localSOD.dropWireDistance == null && dropWireDistance != null;
                                    if (!ranFullUpdate && isTerminalSltsStatus(effectiveSltsStatus) && (missingSerial || missingDistance)) {
                                        const fill: { ontSerialNumber?: string; dropWireDistance?: number; revenueAmount?: number; contractorAmount?: number } = {};
                                        if (missingSerial && seit) fill.ontSerialNumber = seit;
                                        if (missingDistance && dropWireDistance != null) fill.dropWireDistance = dropWireDistance;
                                        if (localSOD.revenueAmount == null) {
                                            const { SODInvoicingService } = await import('./sod.invoicing.service');
                                            const amounts = await safe(SODInvoicingService.calculateAmounts(localSOD.opmcId, dropWireDistance ?? Number(localSOD.dropWireDistance ?? 0)));
                                            if (amounts[1]?.revenueAmount != null) fill.revenueAmount = amounts[1].revenueAmount;
                                            if (localSOD.contractorAmount == null && amounts[1]?.contractorAmount != null) fill.contractorAmount = amounts[1].contractorAmount;
                                        }
                                        await prisma.serviceOrder.update({ where: { id: localSOD.id }, data: fill, select: { id: true } });
                                        if (sltData.IPTV && String(sltData.IPTV).trim().length > 5) {
                                            const hasIptv = await prisma.sODIptvSerial.count({ where: { serviceOrderId: localSOD.id } });
                                            if (!hasIptv) await prisma.sODIptvSerial.create({ data: { serviceOrderId: localSOD.id, serialNumber: String(sltData.IPTV).trim() } });
                                        }
                                        enrichedCount++;
                                    }

                                    // Born-terminal event seeding: a bridge-born SOD created already
                                    // COMPLETED/INSTALL_CLOSED has no truthful completion event
                                    // (bridgeSync skips the history row rather than label it with
                                    // the push time). The guard above fired because completedDate
                                    // was missing — now that the portal's true date is known, seed
                                    // the event once, dated with the real completion date. The
                                    // findFirst guard also skips rows whose status change already
                                    // wrote the event via the lifecycle path.
                                    if (localSOD.sltsStatus === effectiveSltsStatus && !localSOD.completedDate && workDate) {
                                        const existingEvent = await prisma.serviceOrderStatusHistory.findFirst({
                                            where: { serviceOrderId: localSOD.id, status: effectiveSltsStatus }
                                        });
                                        if (!existingEvent) {
                                            await prisma.serviceOrderStatusHistory.create({
                                                data: {
                                                    serviceOrderId: localSOD.id,
                                                    status: effectiveSltsStatus,
                                                    statusDate: completedDate
                                                }
                                            });
                                        }
                                    }

                                    // Born-row detail backfill: the contractor-view scrape carries
                                    // no orderType/package/serviceType (etc.), so bridge-born SODs
                                    // display "-" everywhere and land in the Daily Report's DT
                                    // catch-all. Null-fill every field the OPMC completed record
                                    // carries — existing values are never overwritten. receivedDate
                                    // and statusDate follow the CASE B convention: the order-raise
                                    // date from the SOD number, and the portal closure instant.
                                    const bornDetailFill = {
                                        ...(!localSOD.orderType && sltData.ORDER_TYPE ? { orderType: sltData.ORDER_TYPE } : {}),
                                        ...(!localSOD.package && sltData.PKG ? { package: sltData.PKG } : {}),
                                        ...(!localSOD.serviceType && sltData.S_TYPE ? { serviceType: sltData.S_TYPE } : {}),
                                        ...(!localSOD.lea && sltData.LEA ? { lea: sltData.LEA } : {}),
                                        ...(!localSOD.woroTaskName && sltData.CON_WORO_TASK_NAME ? { woroTaskName: sltData.CON_WORO_TASK_NAME } : {}),
                                        ...(!localSOD.woroSeit && sltData.CON_WORO_SEIT ? { woroSeit: sltData.CON_WORO_SEIT } : {}),
                                        ...(!localSOD.ftthInstSeit && sltData.FTTH_INST_SIET ? { ftthInstSeit: sltData.FTTH_INST_SIET } : {}),
                                        ...(!localSOD.ftthWifi && sltData.FTTH_WIFI ? { ftthWifi: sltData.FTTH_WIFI } : {}),
                                        ...(!localSOD.iptv && sltData.IPTV && String(sltData.IPTV).trim().length > 5 ? { iptv: sltData.IPTV } : {}),
                                        ...(!localSOD.receivedDate && receiptDate ? { receivedDate: receiptDate } : {}),
                                        ...(!localSOD.statusDate && completedDate ? { statusDate: completedDate } : {}),
                                    };
                                    if (Object.keys(bornDetailFill).length > 0) {
                                        await prisma.serviceOrder.update({
                                            where: { id: localSOD.id },
                                            data: bornDetailFill,
                                            select: { id: true }
                                        });
                                    }
                                }
                            } else {
                                // CASE B: DOES NOT EXIST (Missing History)
                                missingSodsToCreate.push({
                                    opmcId: opmc.id,
                                    rtom: sltData.RTOM || opmc.rtom,
                                    soNum: sltData.SO_NUM,
                                    lea: sltData.LEA,
                                    voiceNumber: sltData.VOICENUMBER,
                                    orderType: sltData.ORDER_TYPE,
                                    serviceType: sltData.S_TYPE,
                                    customerName: sltData.CON_CUS_NAME,
                                    techContact: sltData.CON_TEC_CONTACT,
                                    address: sltData.ADDRE,
                                    dp: sltData.DP,
                                    package: sltData.PKG,
                                    ospPhoneClass: sltData.CON_OSP_PHONE_CLASS,
                                    phonePurchase: sltData.CON_PHN_PURCH,
                                    sales: sltData.CON_SALES,
                                    woroTaskName: sltData.CON_WORO_TASK_NAME,
                                    iptv: sltData.IPTV,
                                    woroSeit: sltData.CON_WORO_SEIT,
                                    ftthInstSeit: sltData.FTTH_INST_SIET,
                                    ftthWifi: sltData.FTTH_WIFI,

                                    // Status fields (enum-safe: fall back to resolved sltsStatus, never raw portal strings)
                                    status: (legacyStatus || finalSltsStatus) as Prisma.ServiceOrderCreateManyInput['status'],
                                    sltsStatus: finalSltsStatus,
                                    ...(isPatPassedStatus ? { opmcPatStatus: 'PAT_PASSED', sltsPatStatus: 'PAT_PASSED', opmcPatDate: completedDate } : {}),

                                    // Dates — receivedDate is the order-raise date, never the
                                    // closure instant (see receiptDate above).
                                    receivedDate: receiptDate,
                                    statusDate: completedDate,
                                    completedDate: isCompletionStatus && workDate ? completedDate : null,
                                    installClosedAt: finalSltsStatus === SodStatus.INSTALL_CLOSED && workDate ? completedDate : null,
                                    portalCompletedAt: portalCompletedAtFromRow(sltData.CON_STATUS, sltData.CON_STATUS_DATE),

                                    // Other
                                    comments: 'Auto-created from Missing History Sync',
                                    dropWireDistance: dropWireDistance,
                                    wiredOnly: isWiredOnly,
                                });
                                // Mark C1: seed this COMPLETED_SLTS-feed birth the same way the per-RTOM
                                // sweep does (batch seed after createMany, below).
                                missingSeedMeta.push({ soNum: sltData.SO_NUM, status: finalSltsStatus });
                            }
                        } catch (err) {
                            console.error(`[COMPLETED-SOD-SYNC] [ERROR] Processing SOD ${sltData.SO_NUM} failed:`, err);
                            errors.push(`Processing specific SOD ${sltData.SO_NUM} failed: ${(err as Error).message}`);
                        }
                    }

                    // Perform Batch Insert for all missing SODs
                    if (missingSodsToCreate.length > 0) {
                        try {
                            const result = await prisma.serviceOrder.createMany({
                                data: missingSodsToCreate,
                                skipDuplicates: true
                            });
                            completedCount += result.count;
                            counters.created += result.count;

                            // Mark C1 / D-C2: give COMPLETED_SLTS-feed births the SAME non-inflating
                            // birth-history treatment as the per-RTOM sweep. Resolve the rows actually
                            // written (scoped to THIS OPMC - Ryan S4 - and derived from rows resolved, not
                            // missingSodsToCreate.length, so skipDuplicates cannot overstate) and batch-seed
                            // ONE birth event each, dated at the row's own ERP `createdAt` (NOT the portal
                            // CON_STATUS_DATE), so daily-report-activity.ts excludes it from closure-evidence
                            // and a born-terminal SOD discovered today cannot flip completedToday/
                            // installClosedToday. D-M7: ONE findMany + ONE batched createMany, not 2N
                            // sequential round-trips against the 15-session pooler. Best-effort in its own
                            // try/catch so a seed failure is never mislabelled a batch-insert failure.
                            if (missingSeedMeta.length > 0) {
                                try {
                                    const seedStatusBySoNum = new Map(missingSeedMeta.map(m => [m.soNum, m.status]));
                                    const createdRows = await prisma.serviceOrder.findMany({
                                        where: { opmcId: opmc.id, soNum: { in: [...seedStatusBySoNum.keys()] } },
                                        select: { id: true, soNum: true, createdAt: true }
                                    });
                                    const seedItems: { serviceOrderId: string; status: string; statusDate: Date }[] = [];
                                    for (const row of createdRows) {
                                        const status = row.soNum ? seedStatusBySoNum.get(row.soNum) : undefined;
                                        if (!status) continue;
                                        seedItems.push({ serviceOrderId: row.id, status, statusDate: row.createdAt });
                                    }
                                    if (seedItems.length > 0) {
                                        await SODLifecycleService.seedBirthHistoryBatch(seedItems);
                                    }
                                } catch (seedErr) {
                                    console.error(`[COMPLETED-SOD-SYNC] Birth-history seed failed for OPMC ${opmc.name}:`, seedErr);
                                }
                            }
                        } catch (batchErr) {
                            console.error(`[COMPLETED-SOD-SYNC] [BATCH-ERROR] OPMC ${opmc.name} Batch Insert Failed:`, batchErr);
                            errors.push(`Batch Insert for OPMC ${opmc.name} failed: ${(batchErr as Error).message}`);
                        }
                    }

                    // after the inserts, so a new order gets its portal status too
                    await SODPortalStatusService.record(portalStatusRows(uniqueResults, (v) => sltApiService.parseStatusDate(v)));
                    await SODPortalStatusService.recordHoApproved(hoApprovedRows(approvedResults, (v) => sltApiService.parseStatusDate(v)));
                } catch (opmcErr) {
                    console.error(`[COMPLETED-SOD-SYNC] [OPMC-ERROR] OPMC ${opmc.name}:`, opmcErr);
                    errors.push(`Processing OPMC ${opmc.name} failed: ${(opmcErr as Error).message}`);
                }
            }

            console.log(`[COMPLETED-SOD-SYNC] Completed ${completedCount} SODs from ${checkedCount} SLT records (${blockedByPolicy} policy refusals)`);

            if (startDate <= '2026-11-01' && checkedCount > 0) {
                await prisma.systemSetting.upsert({ where: { key: PORTAL_STATUS_BACKFILL_KEY }, update: {}, create: { key: PORTAL_STATUS_BACKFILL_KEY, value: { at: new Date().toISOString() } } });
            }

            counters.fetched = checkedCount;
            counters.updated = completedCount - counters.created;
            counters.blockedByPolicy = blockedByPolicy;
            await SyncAuditService.finishRun(run.runId, { counters, decisions, errors });

            return {
                checked: checkedCount,
                completed: completedCount,
                enriched: enrichedCount,
                blockedByPolicy,
                errors
            };

        } catch (error) {
            await SyncAuditService.recordError({ feed: 'COMPLETED', context: 'syncCompletedSODs', error, runId: run.runId });
            counters.fetched = checkedCount;
            await SyncAuditService.finishRun(run.runId, { counters, decisions, errors });
            return {
                checked: 0,
                completed: 0,
                enriched: 0,
                blockedByPolicy,
                errors: [error instanceof Error ? error.message : 'Unknown error']
            };
        }
    }

    /**
     * Start periodic sync (every 1 hour)
     */
    private static intervalId: NodeJS.Timeout | null = null;

    static startPeriodicSync(): void {
        if (this.intervalId) {
            console.log('[COMPLETED-SOD-SYNC] Already running');
            return;
        }

        console.log('[COMPLETED-SOD-SYNC] Starting periodic sync (10-minute intervals)');
        let running = false;

        const run = async () => {
            if (running) {
                console.warn('[COMPLETED-SOD-SYNC] Previous pass is still running; skipping this interval.');
                return;
            }
            running = true;
            try {
                await SyncAuditService.reclaimStaleRuns();
            } catch (err: unknown) {
                console.warn('[COMPLETED-SOD-SYNC] Stale SyncRun reclaim failed:', err instanceof Error ? err.message : String(err));
            }
            try {
                await this.syncCompletedSODs();
            } catch (err: unknown) {
                // Keep the timer alive after a transient portal/database failure. The next
                // interval retries the pass, while the health endpoint can still signal a
                // persistent outage to the container supervisor.
                console.error('[COMPLETED-SOD-SYNC] Periodic pass failed; next interval will retry:', err instanceof Error ? err.message : String(err));
            } finally {
                running = false;
            }
        };

        // Run immediately
        void run();

        // Then every 10 minutes
        this.intervalId = setInterval(() => {
            void run();
        }, 10 * 60 * 1000);
    }

    static stopPeriodicSync(): void {
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
            console.log('[COMPLETED-SOD-SYNC] Stopped');
        }
    }
}
