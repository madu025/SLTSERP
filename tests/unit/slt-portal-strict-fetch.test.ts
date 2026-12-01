import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SLTApiService } from '../../src/services/slt/slt-api.service';

// A failed portal read must not look like "no orders": the DISAPPEARED inference reads these lists with strict.
const realFetch = globalThis.fetch;
const withFetch = async (impl: typeof fetch, fn: () => Promise<void>) => {
    globalThis.fetch = impl;
    try { await fn(); } finally { globalThis.fetch = realFetch; }
};
const down = (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
const http500 = (async () => new Response('err', { status: 500 })) as unknown as typeof fetch;
const empty = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch;

test('strict completed / returned / rejected reads throw when the portal cannot be read', async () => {
    const api = new SLTApiService();
    await withFetch(down, async () => {
        await assert.rejects(api.fetchCompletedSODs('R-XX', '2026-10-01', '2026-11-30', { strict: true }), /PORTAL_FETCH_FAILED/);
        await assert.rejects(api.fetchReturnedSODs('R-XX', '2026-10-01', '2026-11-30', { strict: true }), /PORTAL_FETCH_FAILED/);
        await assert.rejects(api.fetchOpmcRejected('R-XX', { strict: true }), /PORTAL_FETCH_FAILED/);
    });
    await withFetch(http500, async () => {
        await assert.rejects(api.fetchCompletedSODs('R-XX', '2026-10-01', '2026-11-30', { strict: true }), /PORTAL_FETCH_FAILED/);
        await assert.rejects(api.fetchOpmcRejected('R-XX', { strict: true }), /PORTAL_FETCH_FAILED/);
    });
});

test('a real empty answer is still an empty list, and non-strict callers keep the old behaviour', async () => {
    const api = new SLTApiService();
    await withFetch(empty, async () => {
        assert.deepEqual(await api.fetchCompletedSODs('R-XX', '2026-10-01', '2026-11-30', { strict: true }), []);
        assert.deepEqual(await api.fetchOpmcRejected('R-XX', { strict: true }), []);
    });
    await withFetch(down, async () => {
        assert.deepEqual(await api.fetchCompletedSODs('R-XX', '2026-10-01', '2026-11-30'), []);
        assert.deepEqual(await api.fetchOpmcRejected('R-XX'), []);
    });
});

test('the sync notes an order as off the portal list only when every portal list was read', () => {
    const src = readFileSync('src/services/service-order/sod.sync.service.ts', 'utf8');
    assert.match(src, /fetchCompletedSODs\(rtom, startDate, endDate, \{ strict: true \}\)/);
    assert.match(src, /fetchOpmcRejected\(rtom, \{ strict: true \}\)/);
    // The RETURNED_SLTS feed is not read for status: the portal does not keep it up to date (owner, 1 Dec 2026).
    // A return comes only from the signed-in i-Shamp search.
    assert.doesNotMatch(src, /fetchReturnedSODs\(rtom,/);
    assert.match(src, /await SODSyncService\.resolveMissingByPortalSearch\(disappearedSods, externalStatusMap, rtom\)/);
    assert.match(src, /\} else if \(!allPortalListsRead\) \{[\s\S]{0,200}continue;[\s\S]{0,80}\} else \{\s*\/\/ Off the worklist and not in the completed/);
});

test('a returned order the worklist reopens leaves RETURN in both status fields', () => {
    const src = readFileSync('src/services/service-order/sod.sync.service.ts', 'utf8');
    const restore = src.slice(src.indexOf("if (isRestoring && ['INPROGRESS', 'ASSIGNED', 'PENDING', 'PROV_CLOSED'].includes(initialSltsStatus))"));
    assert.match(restore.slice(0, 1500), /updatePayload\.status = initialSltsStatus as /);
});
