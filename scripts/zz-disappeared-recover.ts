import { config } from 'dotenv'; config({ path: '.env.local' });
/* eslint-disable @typescript-eslint/no-explicit-any */
// Moves DISAPPEARED SODs that the portal still lists back to their portal status, the same way the sync's
// DISAPPEARED recovery does (PAT_* -> COMPLETED, ASSIGNED -> ASSIGNED, RETURN_* -> RETURN).
// usage: pnpm exec tsx scripts/zz-disappeared-recover.ts <checkJson> <backupFile> [--apply]
// Without --apply everything runs inside one transaction that is rolled back at the end.
import { readFileSync, writeFileSync } from 'node:fs';

class DryRun extends Error {}

async function main() {
    const [checkFile, backupFile] = process.argv.slice(2);
    const apply = process.argv.includes('--apply');
    const { prisma } = await import('../src/lib/prisma');
    const { sltApiService } = await import('../src/services/slt/slt-api.service');
    const { SODLifecycleService, SERVICE_ORDER_STATUS_VALUES } = await import('../src/services/service-order/sod.lifecycle.service');
    const { applySodStatus } = await import('../src/services/service-order/sync/sod-status.writer');
    const { authorityActorFor } = await import('../src/lib/constants/sod-status-policy');
    const { SODMaterialService } = await import('../src/services/service-order/sod.material.service');
    const { LedgerService } = await import('../src/services/finance/ledger.service');

    const found = (JSON.parse(readFileSync(checkFile, 'utf8')).result as any[]).filter((r) => r.foundIn.length);
    const soNums = found.map((r) => r.soNum);
    const rows = await prisma.serviceOrder.findMany({ where: { soNum: { in: soNums } } });
    if (!apply) writeFileSync(backupFile, JSON.stringify(rows, null, 1));
    console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${rows.length} rows, backup ${apply ? 'kept from dry run' : 'written'}`);

    const plan = found.map((f) => {
        const row = rows.find((r) => r.soNum === f.soNum)!;
        // prefer the open worklist, then returned, then completed / rejected (latest truth first)
        const pick = ['open', 'returned', 'completed', 'opmcRejected', 'pat'].map((n) => (f.foundIn as string[]).find((x) => x.startsWith(n + '='))).find(Boolean)!;
        const [, val] = pick.split('=');
        const [ext, dateStr] = val.split('@');
        let next: string = SODLifecycleService.mapExternalStatusToSltsStatus(ext);
        if (next === 'INPROGRESS') next = 'COMPLETED';
        return { row, ext, next, date: sltApiService.parseStatusDate(dateStr) || new Date() };
    });

    try {
        await prisma.$transaction(async (tx) => {
            for (const p of plan) {
                if (p.row.sltsStatus !== 'DISAPPEARED') { console.log(`skip ${p.row.soNum}: now ${p.row.sltsStatus}`); continue; }
                const write = await applySodStatus({
                    sodId: p.row.id, soNum: p.row.soNum!, opmcId: p.row.opmcId,
                    next: {
                        sltsStatus: p.next as any,
                        status: (SERVICE_ORDER_STATUS_VALUES.has(p.next) ? p.next : p.next) as any,
                        completedDate: p.next === 'COMPLETED' || p.next === 'INSTALL_CLOSED' ? p.date : (p.next === 'RETURN' ? new Date() : null),
                        returnReason: p.next === 'RETURN' ? (p.row.returnReason || `Portal Returned: ${p.ext}`) : null,
                    } as any,
                    // an order back on the open worklist is a downgrade with an older anchor, which every feed actor is
                    // refused (STALE_ANCHOR); this owner-approved repair writes it as the API.
                    anchor: p.date, actor: ['COMPLETED', 'INSTALL_CLOSED', 'RETURN'].includes(p.next) ? authorityActorFor(p.next as any) : 'API',
                    reason: 'DISAPPEARED_RECOVERY_MANUAL', tx: tx as any,
                });
                await tx.serviceOrder.update({ where: { id: p.row.id }, data: { comments: null, ...(p.next === 'RETURN' ? { revenueAmount: null, contractorAmount: null } : {}) } });
                if (p.next === 'RETURN') {
                    await SODMaterialService.rollbackMaterialUsage(tx as any, p.row.id, 'SYNC_SERVICE');
                    await LedgerService.rollbackSodTransaction(tx as any, p.row.id);
                }
                const after = await tx.serviceOrder.findUnique({ where: { id: p.row.id }, select: { sltsStatus: true, status: true, completedDate: true } });
                console.log(`${p.row.soNum} ${p.ext} -> ${after?.sltsStatus}/${after?.status} completed=${after?.completedDate?.toISOString().slice(0, 10) ?? '-'} decision=${write.decision} refused=${write.refusedByPolicy}`);
            }
            if (!apply) throw new DryRun('rollback');
        }, { timeout: 60_000 });
    } catch (e) {
        if (!(e instanceof DryRun)) throw e;
        const still = await prisma.serviceOrder.count({ where: { soNum: { in: soNums }, sltsStatus: 'DISAPPEARED' } });
        console.log(`rolled back; still DISAPPEARED in DB: ${still}`);
    }
    await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
