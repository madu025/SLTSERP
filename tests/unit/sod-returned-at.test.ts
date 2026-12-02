import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifySodDayActivity } from '../../src/services/core/daily-report-activity';

const window = { start: new Date('2026-11-30T18:30:00Z'), end: new Date('2026-12-01T18:29:59.999Z') };
const base = {
    status: 'RETURN', sltsStatus: 'RETURN', createdAt: new Date('2026-11-26T06:50:00Z'),
    receivedDate: new Date('2026-11-26T06:50:00Z'), statusDate: new Date('2026-11-26T06:05:37Z'),
    completedDate: null, wiredOnly: false, statusHistory: [], materialUsage: [],
};

test('a return counts on the day it really happened, not on the stale portal statusDate (KX202611260074857)', () => {
    // statusDate is the portal's old worklist date (26 Nov); the order really returned on 1 Dec at 18:41 Sri Lanka time
    assert.equal(classifySodDayActivity({ ...base, returnedAt: new Date('2026-12-01T13:11:04Z') }, window).returnedToday, true);
    assert.equal(classifySodDayActivity({ ...base, returnedAt: new Date('2026-11-26T06:30:00Z') }, window).returnedToday, false);
});

test('a return without returnedAt keeps the older evidence', () => {
    assert.equal(classifySodDayActivity({ ...base, returnedAt: null, statusDate: new Date('2026-12-01T05:00:00Z') }, window).returnedToday, true);
    assert.equal(classifySodDayActivity({ ...base, returnedAt: null }, window).returnedToday, false);
});

test('only a RETURN order is a return of the day', () => {
    assert.equal(classifySodDayActivity({ ...base, sltsStatus: 'INPROGRESS', status: 'INPROGRESS', returnedAt: new Date('2026-12-01T13:11:04Z') }, window).returnedToday, false);
});

test('the status writer stamps returnedAt once on the move into RETURN and clears it when the portal reopens the order', () => {
    const src = readFileSync('src/services/service-order/sync/sod-status.writer.ts', 'utf8');
    assert.match(src, /if \(stored\.sltsStatus !== SodStatus\.RETURN\) \{\s*data\.returnedAt = /);
    assert.match(src, /if \(stored\.sltsStatus === SodStatus\.RETURN && incoming && incoming !== SodStatus\.RETURN\) data\.returnedAt = null;/);
});

test('the Return list buckets by returnedAt first, and shows it as the Return Date', () => {
    const src = readFileSync('src/services/service-order/sod.query.service.ts', 'utf8');
    assert.match(src, /\[\{ returnedAt: \{ gte: startDate, lt: nextMonth \} \}\]/);
    assert.match(src, /primaryOrderBy = \{ returnedAt: \{ sort: 'desc', nulls: 'last' \} \}/);
    assert.match(src, /completedDate: item\.returnedAt \?\? item\.completedDate \?\? item\.statusDate/);
});

test('every figure that counts returns by a date uses returnedAt, not the portal statusDate or the cleared completedDate', () => {
    const files = [
        'src/lib/stats.service.ts',
        'src/services/contractor/contractor-scorecard.service.ts',
        'src/services/service-order/ops-scoreboard.service.ts',
        'src/services/service-order/sod-performance.service.ts',
        'src/services/service-order/area-overview.service.ts',
        'src/services/service-order/sod-dashboard.service.ts',
        'src/services/automation/index.ts',
    ];
    for (const f of files) {
        const src = readFileSync(f, 'utf8');
        assert.match(src, /returnedAt/, `${f} should count returns by returnedAt`);
        assert.doesNotMatch(src, /'RETURN'[^\n]{0,60}statusDate: \{ gte/, `${f} still counts returns by statusDate`);
        assert.doesNotMatch(src, /"sltsStatus"::text = 'RETURN' AND so\."statusDate"/, `${f} still counts returns by statusDate (SQL)`);
    }
});
