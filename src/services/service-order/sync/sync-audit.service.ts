/**
 * Sync audit recorder - one SyncRun row per feed pass.
 *
 * Two jobs:
 *  1. Observability. Every pass reports fetched/created/updated/skipped/blocked plus the verdict
 *     tally, so rollout decisions come from a table instead of grepping container logs.
 *  2. Idempotency. `SyncRun(feed, windowKey)` is unique, and windowKey is derived from the feed
 *     plus the deterministic window start. A double-fired Master Tick inside the same minute
 *     therefore resolves to the same key and is refused instead of running the same window twice.
 *
 * Errors are written to SystemErrorLog as well as returned in `errors[]`: sync failures used to be
 * invisible to the error log (defect O7 - 54 portal "Photo evidence" failures in 1.5h, zero rows).
 */

import { primaryClient } from '@/lib/prisma';
import { SystemMonitoringService } from '@/services/admin/system-monitoring.service';
import { syncStatusPolicyMode } from '@/lib/constants/sod-status-policy';
import { SYNC_FEEDS } from './types';
import type { SyncCounters, SyncFeed, SyncWindow } from './types';

/** A run row still unfilled after this long is a crash artifact, not a live pass. */
const STALE_RUN_MS = 15 * 60 * 1000;

export type RunStartState =
    /** Fresh window - do the work. */
    | 'STARTED'
    /** Same window is being executed right now - the caller must not run it again. */
    | 'IN_FLIGHT'
    /** Same window already completed - a replay (double cron fire). */
    | 'REPLAY';

export interface StartedRun {
    readonly runId: string;
    readonly state: RunStartState;
    readonly windowKey: string;
}

function minuteKey(d: Date | null): string {
    if (!d) return 'full';
    return new Date(d.getTime() - (d.getTime() % 60_000)).toISOString();
}

/** Deterministic window identity. Deliberately excludes anything that varies per attempt. */
export function windowKeyFor(feed: SyncFeed, rtom: string | null | undefined, window: SyncWindow): string {
    return `${rtom || '-' }|${minuteKey(window.start)}|${minuteKey(window.end)}`;
}

/** Cadence and dedup bucket of the completed/approved sync (5 minutes since 3 Dec 2026); both must be the same value. */
export const COMPLETED_SYNC_EVERY_MS = 5 * 60 * 1000;

/**
 * The pass identity for a scheduled feed: the Master Tick bucket it belongs to.
 *
 * A feed whose *data* window is long (the completed feed walks the whole current month) must not
 * use that range as its dedup key, or every 20-minute run after the first would look like a replay
 * of the same window and be refused. The bucket is what makes a pass unique: one row per feed per
 * tick, and a double-fired tick inside the same bucket collides - which is exactly the duplicate
 * this guard exists to catch.
 *
 * `start` is narrowed to a non-null Date because a bucket always begins somewhere; callers use it
 * as a notification dedup key, where a nullable instant would silently merge unrelated ticks.
 */
export function tickWindow(now: Date = new Date(), bucketMs = 10 * 60 * 1000): SyncWindow & { start: Date } {
    return { start: new Date(Math.floor(now.getTime() / bucketMs) * bucketMs), end: null };
}

export interface RunOutcome {
    counters?: Partial<SyncCounters>;
    decisions?: Record<string, number>;
    errors?: string[];
}

/**
 * Outcome picker for the feeds that already return the standard counter vocabulary
 * (`syncServiceOrders` and its callers). Feeds reporting in their own terms (PAT `total`,
 * HO `totalCached`) pass an explicit mapper instead, so nothing here guesses at field meanings.
 */
export const syncCountersOf = (r: Partial<SyncCounters> & { decisions?: Record<string, number> }): RunOutcome => ({
    counters: {
        fetched: r.fetched ?? 0,
        created: r.created ?? 0,
        updated: r.updated ?? 0,
        skippedNoChange: r.skippedNoChange ?? 0,
        blockedByPolicy: r.blockedByPolicy ?? 0,
    },
    decisions: r.decisions,
});

export class SyncAuditService {
    /**
     * Close crash artifacts that belong to windows no caller will ever retry again.
     *
     * startRun() reclaims a stale row only when that exact deterministic window is attempted again.
     * Older windows therefore accumulated forever after a process died, making the invariant report
     * a false operational alarm even though the current feed could continue. Marking them closed
     * with an explicit error preserves the audit trail and keeps them out of the clean-success view.
     */
    static async reclaimStaleRuns(): Promise<number> {
        const cutoff = new Date(Date.now() - STALE_RUN_MS);
        const result = await primaryClient.syncRun.updateMany({
            where: { finishedAt: null, startedAt: { lt: cutoff } },
            data: {
                finishedAt: new Date(),
                errors: ['STALE_RUN_RECLAIMED: previous process ended before the pass completed'],
            },
        });
        if (result.count > 0) {
            console.warn(`[SYNC-AUDIT] Reclaimed ${result.count} stale unfinished SyncRun row(s).`);
        }
        return result.count;
    }

    /**
     * Claim a window. Returns IN_FLIGHT / REPLAY when another execution already owns the key, in
     * which case the caller must skip the pass. A stale unfinished row (crashed process) is
     * reclaimed so the feed cannot deadlock.
     *
     * The claim is a conditional insert: `skipDuplicates` answers "did I create this window?" with
     * the row count, atomically against the unique index. It used to be an `upsert`, which cannot
     * tell an insert from a match, so the code fell through to the age test with the row it had just
     * written itself: age 0, verdict IN_FLIGHT, every pass refusing its own window. Measured on
     * production 2026-09-05 - 129 RTOM sweep windows claimed, 129 refused, zero executed, and the
     * census rows stayed open because nothing ever finished.
     */
    static async startRun(params: {
        feed: SyncFeed;
        rtom?: string | null;
        opmcId?: string | null;
        window?: SyncWindow;
    }): Promise<StartedRun> {
        const { feed, rtom = null, opmcId = null } = params;
        const window = params.window ?? { start: null, end: null };
        const key = windowKeyFor(feed, rtom, window);
        const now = new Date();

        const inserted = await primaryClient.syncRun.createMany({
            data: {
                feed,
                windowKey: key,
                rtom,
                opmcId,
                windowStart: window.start,
                windowEnd: window.end,
                startedAt: now,
                mode: syncStatusPolicyMode(),
            },
            skipDuplicates: true,
        });
        if (inserted.count === 1) {
            const mine = await primaryClient.syncRun.findUnique({
                where: { feed_windowKey: { feed, windowKey: key } },
                select: { id: true },
            });
            // count 1 means we wrote it and the key is unique, so the row is there.
            if (mine) return { runId: mine.id, state: 'STARTED', windowKey: key };
        }

        const run = await primaryClient.syncRun.findUnique({
            where: { feed_windowKey: { feed, windowKey: key } },
            select: { id: true, startedAt: true, finishedAt: true },
        });
        if (!run) {
            // Only reachable if retention deleted the row between the failed insert and this read.
            // Refusing one pass out loud beats running it with no row to close.
            console.warn(`[SYNC-RUN] ${feed} window ${key} vanished between claim and read - pass refused`);
            return { runId: '', state: 'IN_FLIGHT', windowKey: key };
        }

        if (run.finishedAt) {
            // This exact window already ran to completion: a double-fired tick. The census row is
            // left exactly as it was, so the duplicate attempt is itself visible in the table.
            return { runId: run.id, state: 'REPLAY', windowKey: key };
        }
        if (now.getTime() - run.startedAt.getTime() <= STALE_RUN_MS) {
            // Another process owns this window. Skip; do not touch its row (its counters live there).
            return { runId: run.id, state: 'IN_FLIGHT', windowKey: key };
        }

        // Crashed pass older than the stale bound: reclaim the row and reset the counters, so it
        // describes this retry instead of a corpse. Without this a feed could deadlock forever.
        await primaryClient.syncRun.update({
            where: { id: run.id },
            data: {
                startedAt: now,
                finishedAt: null,
                windowStart: window.start,
                windowEnd: window.end,
                fetched: 0, created: 0, updated: 0, skippedNoChange: 0, blockedByPolicy: 0,
                decisions: {}, errors: [], mode: syncStatusPolicyMode(),
            },
        });
        return { runId: run.id, state: 'STARTED', windowKey: key };
    }

    /**
     * Run a whole pass under a SyncRun row: claim the window, execute, persist the counters, and on
     * throw log the error to the row plus SystemErrorLog before rethrowing.
     *
     * Returns null when the window was refused, which is the caller's signal to skip its own work.
     * Any *scheduling* hop must stay outside the body: a pass refused because another process owns
     * the window would otherwise drop the hop and kill a self-chaining sweep for the rest of the day.
     */
    static async tracedRun<T>(
        params: { feed: SyncFeed; rtom?: string | null; opmcId?: string | null; window?: SyncWindow },
        body: () => Promise<T>,
        toOutcome: (result: T) => RunOutcome = () => ({}),
    ): Promise<T | null> {
        const { feed } = params;
        const run = await this.startRun(params);
        if (run.state !== 'STARTED') {
            console.log(`[SYNC-RUN] ${feed} pass refused (${run.state}, key ${run.windowKey})`);
            return null;
        }

        try {
            const result = await body();
            const outcome = toOutcome(result) || {};
            await this.finishRun(run.runId, outcome);
            return result;
        } catch (error) {
            const line = await this.recordError({ feed, context: `${feed} pass`, error, runId: run.runId });
            // Close the row even on failure: an unfinished run is indistinguishable from a crash
            // until STALE_RUN_MS passes, and the next legitimate window has a different key anyway.
            await this.finishRun(run.runId, { errors: [line] });
            throw error;
        }
    }

    /** Persist one feed result. Never throws - an audit failure must not fail the feed. */
    static async finishRun(runId: string, result: RunOutcome): Promise<void> {
        try {
            await primaryClient.syncRun.update({
                where: { id: runId },
                data: {
                    finishedAt: new Date(),
                    ...(result.counters || {}),
                    decisions: result.decisions ? JSON.parse(JSON.stringify(result.decisions)) : undefined,
                    errors: result.errors ? JSON.parse(JSON.stringify(result.errors.slice(0, 50))) : undefined,
                },
            });
        } catch (err) {
            console.error(`[SYNC-AUDIT] Failed to close run ${runId}:`, err);
        }
    }

    /**
     * Record a feed failure where it can actually be seen: the run row, the returned error list,
     * and SystemErrorLog. `path` is namespaced by feed so the admin error screen can filter it.
     */
    static async recordError(params: {
        feed: SyncFeed;
        context: string;
        error: unknown;
        runId?: string | null;
        metadata?: Record<string, unknown>;
    }): Promise<string> {
        const { feed, context, error, runId = null } = params;
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : undefined;
        const line = `${context}: ${message}`;

        if (runId) {
            // Json columns have no atomic push in Prisma, so this is read-modify-write. Losing one
            // line to a concurrent writer is acceptable here; failing the feed for an audit row is not.
            try {
                const row = await primaryClient.syncRun.findUnique({ where: { id: runId }, select: { errors: true } });
                const current = Array.isArray(row?.errors) ? (row.errors as unknown[]) : [];
                await primaryClient.syncRun.update({
                    where: { id: runId },
                    data: { errors: JSON.parse(JSON.stringify([...current, line].slice(-50))) },
                });
            } catch (err) {
                console.error(`[SYNC-AUDIT] Failed to append error to run ${runId}:`, err);
            }
        }

        try {
            await SystemMonitoringService.logError({
                statusCode: 502,
                errorCode: `SYNC_${feed}`,
                message: `[${feed}] ${line}`,
                stackTrace: stack,
                path: `sync/${feed.toLowerCase()}`,
                method: 'WORKER',
                metadata: params.metadata,
            });
        } catch (err) {
            console.error(`[SYNC-AUDIT] Failed to log ${feed} error to SystemErrorLog:`, err);
        }

        return line;
    }

    /** Tells administrators, once a day per RTOM, when its last three passes of a feed all failed. Never throws. */
    static async alertRepeatedFailure(feed: SyncFeed, rtom: string): Promise<void> {
        try {
            const last = await primaryClient.syncRun.findMany({
                where: { feed, rtom, finishedAt: { not: null } },
                orderBy: { startedAt: 'desc' },
                take: 3,
                select: { errors: true },
            });
            if (last.length < 3 || !last.every((r) => Array.isArray(r.errors) && r.errors.length > 0)) return;
            const { NotificationService } = await import('@/services/notification');
            await NotificationService.notifyByAudience({
                audience: 'ADMINISTRATORS',
                title: `SLT sync is failing for ${rtom}`,
                message: `The last three worklist reads for ${rtom} failed. Its Pending and Install Closed orders are not being updated.`,
                type: 'SYSTEM',
                priority: 'HIGH',
                metadata: { source: 'sod-sync-failure', feed, rtom },
                dedupKey: `sod-sync-failure:${feed}:${rtom}:${new Date().toISOString().slice(0, 10)}`,
            });
        } catch (err) {
            console.error(`[SYNC-AUDIT] Could not report repeated ${feed} failures for ${rtom}:`, err);
        }
    }

    /**
     * Read helper for the health probe: the newest clean successful SyncRun per feed.
     *
     * "Successful" = the pass finished (`finishedAt` set) with an empty `errors` array. This scans
     * PER FEED (`distinct: ['feed']` over the canonical SYNC_FEEDS vocabulary, newest `finishedAt`
     * first) instead of a flat `take: N` of the newest rows. The flat cap was the bug: RTOM_SWEEP
     * writes one row per RTOM per 10-minute window (~516 rows/24h measured), so a `take: 400` scan
     * covered < 24h and the low-volume feeds (DAILY_REPORT 1/day, NOTIFICATION_CLEANUP weekly) fell
     * outside it entirely - they came back absent, and because the caller only mapped returned rows
     * an absent feed read as healthy (never stale). `distinct` guarantees one candidate per feed
     * regardless of how many high-volume rows sit on top of it. A feed still absent from the result
     * has NO clean successful run inside the retained window; the caller (health route) seeds it from
     * the SYNC_FEEDS vocabulary and reports it {stale:true, lastSuccessAt:null}. Cheap, read-only,
     * and it lives here because this service owns the SyncRun table, so the health route keeps its
     * no-direct-prisma-in-controller discipline.
     */
    static async latestSuccessfulRuns(): Promise<Array<{ feed: string; lastSuccessAt: Date }>> {
        const rows = await primaryClient.syncRun.findMany({
            where: { feed: { in: [...SYNC_FEEDS] }, finishedAt: { not: null } },
            select: { feed: true, finishedAt: true, errors: true },
            distinct: ['feed'],
            orderBy: { finishedAt: 'desc' },
        });
        const newest = new Map<string, Date>();
        for (const row of rows) {
            if (!row.finishedAt) continue;
            const errs = Array.isArray(row.errors) ? (row.errors as unknown[]) : [];
            // distinct returns the newest FINISHED row per feed. If that newest pass logged errors it
            // is not a clean success, so the feed is omitted here and the caller seeds it as stale -
            // a currently-erroring feed must not borrow freshness from an older clean run.
            if (errs.length > 0) continue;
            newest.set(row.feed, row.finishedAt);
        }
        return [...newest.entries()].map(([feed, lastSuccessAt]) => ({ feed, lastSuccessAt }));
    }

    /** Retention: SyncRun is an operational table, not a history archive. */
    static async pruneRuns(retentionDays = 14): Promise<{ deleted: number; oldestKept: string }> {
        const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
        const deleted = await primaryClient.syncRun.deleteMany({ where: { startedAt: { lt: cutoff } } });
        return { deleted: deleted.count, oldestKept: cutoff.toISOString() };
    }
}
