import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portalCompletedAtFromRow } from '../../src/lib/sod-portal-completed';
import { classifySodDayActivity } from '../../src/services/core/daily-report-activity';

test('the portal completion moment comes only from a COMPLETED row, read as Sri Lanka time', () => {
    const now = new Date('2026-12-02T00:00:00Z');
    assert.equal(portalCompletedAtFromRow('COMPLETED', '12/01/2026 04:47:06 PM', now)?.toISOString(), '2026-12-01T11:17:06.000Z');
    assert.equal(portalCompletedAtFromRow('COMPLETED', '12/01/2026 12:05:00 AM', now)?.toISOString(), '2026-11-30T18:35:00.000Z');
    assert.equal(portalCompletedAtFromRow('PAT_PASSED', '12/01/2026 04:47:06 PM', now), null);
    assert.equal(portalCompletedAtFromRow('COMPLETED', 'not a date', now), null);
    assert.equal(portalCompletedAtFromRow('COMPLETED', '12/31/2026 10:00:00 AM', now), null); // future
});

test('the Completed column counts the portal completion day, also for an order the ERP keeps INSTALL_CLOSED', () => {
    const window = { start: new Date('2026-11-30T18:30:00Z'), end: new Date('2026-12-01T18:29:59.999Z') };
    const base = {
        status: 'INSTALL_CLOSED', sltsStatus: 'INSTALL_CLOSED', createdAt: new Date('2026-11-20T05:00:00Z'),
        receivedDate: new Date('2026-11-20T05:00:00Z'), statusDate: new Date('2026-11-25T05:00:00Z'),
        completedDate: new Date('2026-11-25T05:00:00Z'), wiredOnly: false, statusHistory: [], materialUsage: [],
    };
    assert.equal(classifySodDayActivity({ ...base, portalCompletedAt: new Date('2026-12-01T11:17:06Z') }, window).portalCompletedToday, true);
    assert.equal(classifySodDayActivity({ ...base, portalCompletedAt: new Date('2026-11-29T11:17:06Z') }, window).portalCompletedToday, false);
    assert.equal(classifySodDayActivity({ ...base, portalCompletedAt: null }, window).portalCompletedToday, false);
});
