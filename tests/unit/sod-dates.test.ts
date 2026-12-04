import test from 'node:test';
import assert from 'node:assert/strict';
import { datesFromPortalLog, portalWorkDate, onPortalCompleted, shownCompletedDate } from '../../src/lib/sod-dates';

const d = (s: string) => new Date(s);

test('only a COMPLETED or INSTALL_CLOSED row dates the work; a PAT row never does', () => {
    assert.equal(portalWorkDate({ CON_STATUS: 'COMPLETED', CON_STATUS_DATE: '2026-10-03T10:00:00Z' }, d)?.toISOString(), '2026-10-03T10:00:00.000Z');
    assert.equal(portalWorkDate({ CON_STATUS: 'install_closed', CON_STATUS_DATE: '2026-09-28T10:00:00Z' }, d)?.toISOString(), '2026-09-28T10:00:00.000Z');
    for (const status of ['PAT_PASSED', 'PAT_OPMC_PASSED', 'OPMC_PAT_SKIP', 'PAT_CORRECTED', 'PAT_REJECTED']) {
        assert.equal(portalWorkDate({ CON_STATUS: status, CON_STATUS_DATE: '2026-11-15T10:00:00Z' }, d), null, status);
    }
});

const line = (at: string, message: string) => ({ at, user: 'x', message });

test('the portal log gives the completed date and the drop wire date; without drop wire the completed date is the install close', () => {
    const done = line('2026-10-03T10:00:00Z', 'Service Order Completed XX1');
    const wire = line('2026-09-28T10:00:00Z', 'Meterial Inserted FTTH-DW 100');
    assert.deepEqual(datesFromPortalLog([done, wire]), { completed: d('2026-10-03T10:00:00Z'), installClosed: d('2026-09-28T10:00:00Z') });
    assert.deepEqual(datesFromPortalLog([done]), { completed: d('2026-10-03T10:00:00Z'), installClosed: d('2026-10-03T10:00:00Z') });
    assert.deepEqual(datesFromPortalLog([done, line('2026-11-01T10:00:00Z', 'Meterial Updated FTTH-DW 100')])?.installClosed, d('2026-10-03T10:00:00Z'));
    assert.equal(datesFromPortalLog([wire]), null);
});

test('portal completion keeps the install close date and sets the completed date', () => {
    const installed = d('2026-09-28T10:00:00Z');
    const completed = d('2026-10-03T10:00:00Z');
    assert.deepEqual(onPortalCompleted({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, installClosedAt: null }, completed), { installClosedAt: installed, completedDate: completed });
    assert.deepEqual(onPortalCompleted({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, installClosedAt: installed }, completed), { installClosedAt: installed, completedDate: completed });
    assert.equal(onPortalCompleted({ sltsStatus: 'COMPLETED', completedDate: installed, installClosedAt: null }, completed), null);
    assert.equal(onPortalCompleted({ sltsStatus: 'INSTALL_CLOSED', completedDate: null, installClosedAt: null }, completed), null);
    assert.equal(onPortalCompleted({ sltsStatus: 'INSTALL_CLOSED', completedDate: completed, installClosedAt: null }, installed), null);
});

test('the Completed Date column never shows an install close as a completion', () => {
    const installed = d('2026-09-28T10:00:00Z');
    const completed = d('2026-10-03T10:00:00Z');
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, installClosedAt: installed }), null);
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, installClosedAt: null }), null);
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: completed, installClosedAt: installed }), completed);
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, portalCompletedAt: completed }), completed);
    assert.equal(shownCompletedDate({ sltsStatus: 'COMPLETED', completedDate: completed }), completed);
});
