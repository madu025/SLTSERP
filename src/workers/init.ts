/**
 * Background Worker Initialization
 * 
 * This file initializes all background processes when the server starts.
 * It is called by Next.js instrumentation.ts.
 */

const REDIS_RECOVERY_INTERVAL_MS = 60_000;
let redisRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let backgroundWorkersStarted = false;
let completedFallbackStarted = false;

function scheduleRedisRecovery(): void {
    if (redisRecoveryTimer || backgroundWorkersStarted) return;

    redisRecoveryTimer = setTimeout(() => {
        redisRecoveryTimer = null;
        void initializeBackgroundWorkers();
    }, REDIS_RECOVERY_INTERVAL_MS);
    redisRecoveryTimer.unref?.();
    console.warn(`[WORKERS] Redis recovery check scheduled in ${REDIS_RECOVERY_INTERVAL_MS / 1000}s.`);
}

async function waitForRedis(): Promise<void> {
    const { redis } = await import('../lib/redis');
    const deadline = Date.now() + 5000;
    let lastError: unknown;

    while (Date.now() < deadline) {
        try {
            if (redis.status === 'ready') {
                const pong = await Promise.race([
                    redis.ping(),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error('Redis ping timeout')), 1000)
                    ),
                ]);
                if (pong === 'PONG') return;
            } else if (['wait', 'end', 'close'].includes(redis.status)) {
                await redis.connect();
            }
        } catch (error) {
            lastError = error;
        }

        await new Promise((resolve) => setTimeout(resolve, 250));
    }

    throw lastError instanceof Error
        ? lastError
        : new Error(`Redis did not become ready (status: ${(await import('../lib/redis')).redis.status})`);
}

export async function initializeBackgroundWorkers() {
    if (backgroundWorkersStarted) return;

    console.log('==================================================');
    console.log('[WORKERS] 🔄 BACKGROUND WORKER INIT STARTING... ');
    console.log('==================================================');
    console.log(`[WORKERS] Runtime: ${process.env.NEXT_RUNTIME}`);
    console.log(`[WORKERS] Redis URL: ${process.env.REDIS_URL || 'NOT SET'}`);

    // Pre-check if Redis is reachable before attempting BullMQ Worker instantiation.
    // The shared client runs with enableOfflineQueue: false, so ioredis rejects any command
    // issued before the socket is 'ready' ("Stream isn't writeable and enableOfflineQueue
    // options is false"). Worker init happens during boot, i.e. while the connect is still in
    // flight, so a bare ping() reported a healthy Redis as unreachable and the entire worker
    // pool was skipped. Wait for 'ready' first, then confirm with a ping.
    try {
        // Poll the shared client instead of attaching a new `ready` listener on every
        // recovery attempt. Coolify may start the web container before Redis is ready;
        // listener-based retries accumulated across attempts and could miss the ready event.
        await waitForRedis();
    } catch (error) {
        console.warn(
            `[WORKERS] ⚠️ Redis is not reachable, background workers skipped. ${error instanceof Error ? error.message : String(error)}`
        );
        // The completed portal census is long-running and normally belongs to BullMQ. A dedicated
        // persistent Coolify worker can still run that one feed safely without Redis when explicitly
        // opted in; SyncRun's (feed, windowKey) uniqueness prevents overlap with a Vercel tick or a
        // later queue-backed run. Keep this disabled by default so a developer machine never starts
        // an unexpected background portal crawl.
        if (process.env.COMPLETED_SYNC_FALLBACK === 'true') {
            const { CompletedSODSyncService } = await import('../services/service-order/completed-sod-sync.service');
            CompletedSODSyncService.startPeriodicSync();
            completedFallbackStarted = true;
            console.warn('[WORKERS] COMPLETED_SYNC_FALLBACK=true - started the persistent completed-SOD fallback.');
        }
        scheduleRedisRecovery();
        return;
    }

    if (redisRecoveryTimer) {
        clearTimeout(redisRecoveryTimer);
        redisRecoveryTimer = null;
    }

    // Redis recovered after boot: hand scheduling back to BullMQ and stop the Redis-free
    // completed-feed fallback so both paths cannot crawl the portal at the same time.
    if (completedFallbackStarted) {
        const { CompletedSODSyncService } = await import('../services/service-order/completed-sod-sync.service');
        CompletedSODSyncService.stopPeriodicSync();
        completedFallbackStarted = false;
        console.log('[WORKERS] Redis recovered; stopped the Redis-free completed-SOD fallback.');
    }

    const { sodSyncQueue, systemQueue } = await import('../lib/queue');
    const { enqueueCronJob } = await import('../lib/cron-enqueue');

    // 🚀 INITIALIZE BULLMQ WORKERS
    try {
        await import('./import.worker');
        await import('./sod-sync.worker');
        await import('./stats-update.worker');
        await import('./system.worker');
        await import('./notification.worker');
        backgroundWorkersStarted = true;
        console.log('[WORKERS] ✅ All BullMQ Workers (Import, Sync, Stats, System, Notifications) initialized');
        // Restarts the app when the workers stop taking jobs (27 Nov 2026 stall)
        const { startQueueWatchdog } = await import('./watchdog');
        startQueueWatchdog();
    } catch (err) {
        console.error('[WORKERS] ❌ Worker initialization failed:', err);
        scheduleRedisRecovery();
        return;
    }

    // 🕊️ ONE CLOCK ONLY - no internal scheduler is registered here any more.
    //
    // Scheduling comes from the external cron (cron-job.org, every 10 minutes, 24h) hitting
    // /api/cron/sync-all. That tick seeds everything (SODSyncService.runPendingSyncTick): the
    // per-RTOM sweep window, the bucket-aligned 20/30-minute cadences, the wall-clock dailies and
    // the terminal-status self-heal.
    //
    // BullMQ repeatables survive in Redis even after their registration code is deleted, so they
    // are cleared once at boot - leaving them would silently double every portal call.
    try {
        const cleared = (await sodSyncQueue.removeRepeatableJobs()) + (await systemQueue.removeRepeatableJobs());
        console.log(cleared > 0
            ? `[WORKERS] 🧹 Cleared ${cleared} legacy BullMQ repeatable job(s); the external 10-minute cron tick is now the only scheduler.`
            : '[WORKERS] No internal repeatables registered - scheduling is owned by the external 10-minute cron tick.');
    } catch (err) {
        console.error('[WORKERS] ❌ Clearing legacy repeatable jobs failed:', err);
    }

    // INTERNAL CLOCK (1 Dec 2026): the worker now ticks itself every 5 minutes, so the Pending sweep no longer depends on
    // the external cron. The external cron may keep calling /api/cron/sync-all as a backup: every tick is idempotent (the
    // per-RTOM windows, bucket jobs and dailies use deterministic job ids and the tick holds a lease), so two clocks firing
    // in the same window run the portal work once. The tick job itself has a per-window id, so two app instances add one
    // tick per window between them. INTERNAL_SYNC_CLOCK=false turns it off.
    if (process.env.INTERNAL_SYNC_CLOCK !== 'false' && !internalClockStarted) {
        internalClockStarted = true;
        const { SODSyncService } = await import('../services/service-order/sod.sync.service');
        const windowMs = SODSyncService.RTOM_SWEEP_WINDOW_MS;
        const seedTick = async () => {
            const win = Math.floor(Date.now() / windowMs);
            try {
                await enqueueCronJob(sodSyncQueue, 'cron-tick', { type: 'PERIODIC_PENDING_SYNC' }, {
                    jobId: `internal-tick-${win}`,
                    removeOnComplete: { age: 3600 },
                    removeOnFail: { age: 24 * 3600 },
                });
            } catch (err) {
                console.error('[WORKERS] Internal sync tick could not be queued; the external cron still drives sync:', err);
            }
        };
        // first tick shortly after boot, then on every window boundary (+5 s so the window key has turned)
        setTimeout(seedTick, 20000);
        const untilNext = windowMs - (Date.now() % windowMs) + 5000;
        setTimeout(() => { void seedTick(); setInterval(seedTick, windowMs); }, untilNext);
        console.log(`[WORKERS] ⏱️ Internal sync clock started: a tick every ${windowMs / 60000} minutes.`);
    }

    // G2 BOOT KICKSTART (one-shot, NOT a scheduler).
    //
    // After a self-hosted worker restart the process boots fresh, but the external Master Tick may
    // be up to 10 minutes away, so sync would sit idle until then. Seed ONE PERIODIC_PENDING_SYNC
    // tick with a short delay to make recovery near-immediate. This runs only on a persistent
    // worker tier: instrumentation.ts skips initializeBackgroundWorkers entirely when VERCEL=1 or
    // DISABLE_BACKGROUND_WORKERS=true, so the serverless tier (which has no drainer) never sees it.
    //
    // Guarded against double-running with the first external tick two ways:
    //  1. A deterministic per-window job id (`boot-kickstart-<10-min window>`), so two boots inside
    //     the same window collapse to a single queued kickstart.
    //  2. runPendingSyncTick is itself idempotent - its per-RTOM/bucket/daily child jobs use
    //     deterministic ids and its SyncRun windows dedupe - so even if the external tick fires in
    //     the same window, no portal work runs twice.
    // No interval, no repeatable, no cadence change: the external 10-minute tick stays the one clock.
    //
    // Opt-in: WORKER_BOOT_KICKSTART==='true'. Nothing in the current Vercel-only production path
    // sets this flag, so the kickstart is dormant. A future self-hosted worker deploy can enable
    // it explicitly; leaving it off keeps scripts/run-worker.ts on a laptop from seeding a boot tick
    // against a shared queue and becoming a SECOND tick source alongside the external cron.
    if (process.env.WORKER_BOOT_KICKSTART === 'true') {
        try {
            const kickWindow = Math.floor(Date.now() / (10 * 60 * 1000));
            const kickJobId = `boot-kickstart-${kickWindow}`;
            const kick = await enqueueCronJob(sodSyncQueue, 'cron-tick', { type: 'PERIODIC_PENDING_SYNC' }, {
                jobId: kickJobId,
                delay: 15000,
                removeOnComplete: { age: 20 * 60 },
            });
            console.log(kick.accepted
                ? `[WORKERS] Boot kickstart tick seeded (${kickJobId}, +15s) for fast post-restart recovery.`
                : `[WORKERS] Boot kickstart tick NOT accepted (${kickJobId}); the external Master Tick will drive sync.`);
        } catch (err) {
            console.error('[WORKERS] Boot kickstart seed failed:', err);
        }
    } else {
        console.log('[WORKERS] Boot kickstart disabled (set WORKER_BOOT_KICKSTART=true to enable fast post-restart recovery).');
    }

    console.log('[WORKERS] Background system initialization complete');
}

let internalClockStarted = false;

/** Time given to requests in hand after a stop signal, before the process is ended. */
const SHUTDOWN_GRACE_MS = 8000;

export function shutdownBackgroundWorkers() {
    console.log('[WORKERS] Shutting down background processes...');
    // Queue and Redis connections keep the process alive, so a deploy waited the whole 30 s stop limit for the old container.
    // An unfinished queue job is picked up again as stalled. The timer does not itself keep the process alive.
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
}

// Handle graceful shutdown
if (typeof process !== 'undefined') {
    process.on('SIGTERM', shutdownBackgroundWorkers);
    process.on('SIGINT', shutdownBackgroundWorkers);
}
