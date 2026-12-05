import test from 'node:test';
import assert from 'node:assert/strict';
import { HO_PAT_PASSED, PAST_INSTALL_CLOSE, hoApprovedRows, portalStatusRows, shownSodStatus } from '../../src/lib/sod-portal-status';
import { installClosedIn } from '../../src/lib/billing-date';
import { readFileSync } from 'node:fs';

const parse = (v: string) => new Date(v);

test('one row per order, the newest status; unknown statuses and unreadable dates are left out', () => {
    const rows = portalStatusRows([
        { SO_NUM: 'A', CON_STATUS: 'INSTALL_CLOSED', CON_STATUS_DATE: '2026-11-01T10:00:00Z' },
        { SO_NUM: 'A', CON_STATUS: 'pat_passed', CON_STATUS_DATE: '2026-11-09T10:00:00Z' },
        { SO_NUM: 'B', CON_STATUS: 'SOMETHING_ELSE', CON_STATUS_DATE: '2026-11-01T10:00:00Z' },
        { SO_NUM: 'C', CON_STATUS: 'COMPLETED', CON_STATUS_DATE: 'not a date' },
    ], parse);
    assert.deepEqual(rows.map((r) => [r.soNum, r.status]), [['A', 'PAT_PASSED']]);
});

test('install closed is the only listed status that stays on the Install Closed page', () => {
    assert.ok(!PAST_INSTALL_CLOSE.includes('INSTALL_CLOSED'));
    for (const s of ['COMPLETED', 'PAT_PASSED', 'PAT_OPMC_PASSED', 'OPMC_PAT_SKIP', 'PAT_REJECTED']) assert.ok(PAST_INSTALL_CLOSE.includes(s), s);
});

test('only PAT_PASSED rows of the approved list count as an HO pass', () => {
    const rows = hoApprovedRows([
        { SO_NUM: 'A', CON_STATUS: 'PAT_PASSED', CON_STATUS_DATE: '2026-01-26T09:23:02Z' },
        { SO_NUM: 'B', CON_STATUS: 'PAT_OPMC_PASSED', CON_STATUS_DATE: '2026-01-26T09:23:02Z' },
        { SO_NUM: 'C', CON_STATUS: 'PAT_PASSED', CON_STATUS_DATE: '' },
    ], parse);
    assert.deepEqual(rows.map((r) => r.soNum), ['A']);
});

test('the Install Closed month filter uses the status date only for an order with no other date', () => {
    const range = { gte: new Date('2026-07-01T00:00:00+05:30'), lt: new Date('2026-08-01T00:00:00+05:30') };
    assert.deepEqual(installClosedIn(range).OR, [
        { installClosedAt: range },
        { installClosedAt: null, completedDate: range },
        { installClosedAt: null, completedDate: null, statusDate: range },
    ]);
});

test('an order whose HO PAT passed is not on the Install Closed list', () => {
    assert.deepEqual([...HO_PAT_PASSED], ['PAT_PASSED', 'PASSED']);
    const query = readFileSync('src/services/service-order/sod.query.service.ts', 'utf8');
    assert.match(query, /hoPatStatus: \{ notIn: \[\.\.\.HO_PAT_PASSED\] \}/);
});

test('the Status column of a finished order shows where the portal has it', () => {
    const done = { status: 'COMPLETED', sltsStatus: 'COMPLETED' };
    assert.equal(shownSodStatus({ ...done, portalStatus: 'PAT_PASSED' }), 'PAT passed');
    assert.equal(shownSodStatus({ ...done, portalStatus: 'COMPLETED' }), 'Completed');
    assert.equal(shownSodStatus({ status: 'PAT_OPMC_PASSED', sltsStatus: 'COMPLETED', portalStatus: null, hoPatStatus: 'PAT_PASSED' }), 'PAT passed');
    assert.equal(shownSodStatus({ ...done, portalStatus: null }), 'COMPLETED');
    // a returned order does not take the position the portal had before
    assert.equal(shownSodStatus({ status: 'INPROGRESS', sltsStatus: 'RETURN', portalStatus: 'COMPLETED' }), 'RETURN');
});
