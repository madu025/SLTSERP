import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesColumnFilters, sortSodRows } from '../../src/lib/sod-table-view';

const rows = [
    { id: 'a', soNum: 'SO10', sltsStatus: 'INSTALL_CLOSED', completedDate: new Date('2026-11-05T04:00:00Z'), installClosedAt: null, contractor: { name: 'Zeta' } },
    { id: 'b', soNum: 'SO2', sltsStatus: 'INSTALL_CLOSED', completedDate: new Date('2026-11-20T04:00:00Z'), installClosedAt: new Date('2026-11-01T20:00:00Z'), contractor: null },
    { id: 'c', soNum: 'SO3', sltsStatus: 'INSTALL_CLOSED', completedDate: null, installClosedAt: null, statusDate: null, contractor: { name: 'alpha' } },
];
const ids = (list: { id: string }[]) => list.map((r) => r.id).join('');

describe('sortSodRows', () => {
    it('sorts by the date the cell shows, empty last in both directions', () => {
        assert.equal(ids(sortSodRows(rows, 'completedDate', 'asc', 'install_closed')), 'bac');
        assert.equal(ids(sortSodRows(rows, 'completedDate', 'desc', 'install_closed')), 'abc');
    });
    it('compares numbers inside text naturally and contractors by name', () => {
        assert.equal(ids(sortSodRows(rows, 'soNum', 'asc', 'pending')), 'bca');
        assert.equal(ids(sortSodRows(rows, 'contractorId', 'asc', 'pending')), 'cab');
    });
});

describe('matchesColumnFilters', () => {
    it('matches the Sri Lanka day shown in the cell', () => {
        const kept = rows.filter((r) => matchesColumnFilters(r, { installClosedAt: '02/11' }, 'completed'));
        assert.equal(ids(kept), 'b');
    });
    it('leaves the filters the database applies alone', () => {
        assert.equal(rows.every((r) => matchesColumnFilters(r, { soNum: 'zzz' }, 'completed')), true);
    });
});

describe('the Status column of the Completed page', () => {
    const done = [
        { id: 'x', status: 'COMPLETED', sltsStatus: 'COMPLETED', portalStatus: 'PAT_PASSED' },
        { id: 'y', status: 'COMPLETED', sltsStatus: 'COMPLETED', portalStatus: null },
    ];
    it('filters and sorts by the label the cell shows', () => {
        assert.equal(ids(done.filter((r) => matchesColumnFilters(r, { status: 'pat_passed' }, 'completed'))), 'x');
        assert.equal(ids(sortSodRows(done, 'status', 'asc', 'completed')), 'yx');
    });
});
