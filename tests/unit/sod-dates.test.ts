import test from 'node:test';
import assert from 'node:assert/strict';
import { datesFromPortalLog, portalWorkDate, onPortalCompleted, shownCompletedDate, logSince, completionFromLog, closeDateFromPortal } from '../../src/lib/sod-dates';
import { sriLankaMonth } from '../../src/lib/billing-date';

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
    assert.deepEqual(onPortalCompleted({ sltsStatus: 'COMPLETED', completedDate: installed, installClosedAt: installed }, completed), { installClosedAt: installed, completedDate: completed });
    assert.equal(onPortalCompleted({ sltsStatus: 'INSTALL_CLOSED', completedDate: null, installClosedAt: null }, completed), null);
    assert.equal(onPortalCompleted({ sltsStatus: 'INSTALL_CLOSED', completedDate: completed, installClosedAt: null }, installed), null);
});

test('the Completed Date column never shows an install close as a completion', () => {
    const installed = d('2026-09-28T10:00:00Z');
    const completed = d('2026-10-03T10:00:00Z');
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, installClosedAt: installed }), null);
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, installClosedAt: null }), null);
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: completed, installClosedAt: installed }), null);
    assert.equal(shownCompletedDate({ sltsStatus: 'INSTALL_CLOSED', completedDate: installed, portalCompletedAt: completed }), completed);
    assert.equal(shownCompletedDate({ sltsStatus: 'COMPLETED', completedDate: completed }), completed);
});

test('after a return only what the log shows since then dates the order', () => {
    const log = [line('2026-11-02T10:00:00Z', 'Service Order Completed XX1'), line('2026-11-20T10:00:00Z', 'Service Order Completed XX1')];
    assert.equal(logSince(log, null).length, 2);
    assert.deepEqual(datesFromPortalLog(logSince(log, d('2026-11-10T00:00:00Z')))?.completed, d('2026-11-20T10:00:00Z'));
});

test('a billing month starts and ends at Sri Lanka midnight', () => {
    const { gte, lt } = sriLankaMonth(12, 2026);
    assert.equal(gte.toISOString(), '2026-11-30T18:30:00.000Z');
    assert.equal(lt.toISOString(), '2026-12-31T18:30:00.000Z');
});

test('a completed order whose completedDate is still the install close shows no completion date', () => {
    const installed = d('2026-11-04T10:00:00Z');
    assert.equal(shownCompletedDate({ sltsStatus: 'COMPLETED', completedDate: installed, installClosedAt: d('2026-11-04T10:00:00Z') }), null);
    assert.equal(shownCompletedDate({ sltsStatus: 'COMPLETED', completedDate: installed, installClosedAt: installed, portalCompletedAt: installed }), installed);
});

test('a completed order with no completion date takes it from the portal log', () => {
    const installed = d('2026-11-04T10:00:00Z');
    const completed = d('2026-11-06T10:00:00Z');
    const log = [line('2026-11-06T10:00:00Z', 'Service Order Completed XX1')];
    const order = { sltsStatus: 'COMPLETED', completedDate: installed, installClosedAt: installed, portalCompletedAt: null };
    assert.deepEqual(completionFromLog(order, log), { installClosedAt: installed, completedDate: completed, portalCompletedAt: completed });
    assert.equal(completionFromLog(order, [line('2026-11-06T10:00:00Z', 'PAT Results Completed CONFIRM')]), null);
    // a date that is already known, an install close still open here and a completion before this install stay as they are
    assert.equal(completionFromLog({ ...order, portalCompletedAt: completed }, log), null);
    assert.equal(completionFromLog({ ...order, completedDate: completed }, log), null);
    assert.equal(completionFromLog({ ...order, sltsStatus: 'INSTALL_CLOSED' }, log), null);
    assert.equal(completionFromLog(order, [line('2026-11-01T10:00:00Z', 'Service Order Completed XX1')]), null);
});

test('a portal date that is not after the receipt never dates a close by the receipt', () => {
    const received = d('2026-12-01T08:20:00Z');
    const stale = d('2026-12-01T08:15:00Z');
    const now = d('2026-12-05T06:48:00Z');
    const open = { sltsStatus: 'PROV_CLOSED', receivedDate: received, completedDate: null };
    assert.equal(closeDateFromPortal(stale, open, now), now);
    // the receipt date taken from this same portal date (contractor change, restore) is stale too
    assert.equal(closeDateFromPortal(received, open, now), now);
    // a real date is kept, a future one is not
    const real = d('2026-12-03T05:00:00Z');
    assert.equal(closeDateFromPortal(real, open, now), real);
    assert.equal(closeDateFromPortal(d('2026-12-31T00:00:00Z'), open, now), now);
    assert.equal(closeDateFromPortal(real, null, now), real);
});

test('a stale portal date does not move the date of an order already closed here', () => {
    const received = d('2026-11-19T06:30:00Z');
    const closed = d('2026-11-25T05:00:00Z');
    const now = d('2026-12-05T06:48:00Z');
    for (const sltsStatus of ['INSTALL_CLOSED', 'COMPLETED']) {
        const order = { sltsStatus, receivedDate: received, completedDate: closed };
        assert.equal(closeDateFromPortal(d('2026-11-19T06:29:00Z'), order, now), closed, sltsStatus);
        assert.equal(closeDateFromPortal(d('2026-11-26T05:00:00Z'), order, now).toISOString(), '2026-11-26T05:00:00.000Z', sltsStatus);
        assert.equal(closeDateFromPortal(d('2026-11-19T06:29:00Z'), { ...order, completedDate: null }, now), now, sltsStatus);
    }
    // born finished: the receipt date was taken from the close itself
    const born = { sltsStatus: 'INSTALL_CLOSED', receivedDate: closed, completedDate: closed };
    assert.equal(closeDateFromPortal(closed, born, now), closed);
});

