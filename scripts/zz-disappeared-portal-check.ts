import { config } from 'dotenv'; config({ path: '.env.local' });
/* eslint-disable @typescript-eslint/no-explicit-any */
// Read-only: for every SOD now DISAPPEARED, look it up in the portal lists (open worklist, completed, returned,
// OPMC rejected, PAT results) per RTOM. Writes nothing to the DB. usage: pnpm exec tsx scripts/zz-disappeared-portal-check.ts [outFile]
import { writeFileSync } from 'node:fs';

async function main() {
    const { prisma } = await import('../src/lib/prisma');
    const { SLTApiService } = await import('../src/services/slt/slt-api.service');
    const api = new SLTApiService();
    const rows = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return tx.$queryRawUnsafe<any[]>(`SELECT so."soNum", o.rtom, so.status::text AS status, so."updatedAt", so."receivedDate"
            FROM "ServiceOrder" so JOIN "OPMC" o ON o.id = so."opmcId" WHERE so."sltsStatus" = 'DISAPPEARED' ORDER BY o.rtom`);
    });
    const byRtom = new Map<string, any[]>();
    for (const r of rows) byRtom.set(r.rtom, [...(byRtom.get(r.rtom) ?? []), r]);
    console.log(`DISAPPEARED: ${rows.length} in ${byRtom.size} RTOMs`);

    const start = '2026-07-01';
    const end = new Date().toISOString().slice(0, 10);
    const result: any[] = [];
    const failures: string[] = [];
    for (const [rtom, list] of byRtom) {
        const reads = await Promise.allSettled([
            api.fetchServiceOrders(rtom),
            api.fetchCompletedSODs(rtom, start, end, { strict: true }),
            api.fetchReturnedSODs(rtom, start, end, { strict: true }),
            api.fetchOpmcRejected(rtom, { strict: true }),
            api.fetchPATResults(rtom),
        ]);
        const names = ['open', 'completed', 'returned', 'opmcRejected', 'pat'];
        const maps = reads.map((r, i) => {
            if (r.status === 'rejected') failures.push(`${rtom} ${names[i]}: ${r.reason?.message ?? r.reason}`);
            const m = new Map<string, string>();
            if (r.status === 'fulfilled') for (const it of r.value as any[]) m.set(it.SO_NUM, `${it.CON_STATUS}@${it.CON_STATUS_DATE ?? ''}`);
            return m;
        });
        const read = reads.map((r) => r.status === 'fulfilled');
        for (const so of list) {
            const found = names.filter((_, i) => maps[i].has(so.soNum)).map((n, _i) => `${n}=${maps[names.indexOf(n)].get(so.soNum)}`);
            result.push({ soNum: so.soNum, rtom, erpStatus: so.status, updatedAt: so.updatedAt, foundIn: found, listsRead: read.every(Boolean) });
        }
        console.log(`${rtom}: ${list.length} disappeared, lists read=${read.map((b, i) => `${names[i]}:${b ? 'ok' : 'FAIL'}`).join(' ')}, found=${result.filter((x) => x.rtom === rtom && x.foundIn.length).length}`);
    }
    const out = process.argv[2] ?? 'disappeared-check.json';
    writeFileSync(out, JSON.stringify({ failures, result }, null, 1));
    const summary: Record<string, number> = {};
    for (const r of result) {
        const k = r.foundIn.length ? r.foundIn.map((f: string) => f.split('=')[0] + ':' + f.split('=')[1].split('@')[0]).join('+') : (r.listsRead ? 'NOT_FOUND' : 'NOT_FOUND_LIST_FAILED');
        summary[k] = (summary[k] ?? 0) + 1;
    }
    console.log('SUMMARY', JSON.stringify(summary, null, 1));
    console.log('FAILURES', failures.length, failures.slice(0, 10));
    await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
