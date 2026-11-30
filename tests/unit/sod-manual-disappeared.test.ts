import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serviceOrderPatchSchema } from '../../src/lib/validations/service-order.schema';
import { SODLifecycleService } from '../../src/services/service-order/sod.lifecycle.service';

const old = { sltsStatus: 'INPROGRESS', status: 'INPROGRESS', statusDate: null, comments: null, returnReason: null };

test('a person can set DISAPPEARED or PENDING from the Status dropdown (the request is accepted)', () => {
    assert.equal(serviceOrderPatchSchema.safeParse({ id: 'x', sltsStatus: 'DISAPPEARED' }).success, true);
    assert.equal(serviceOrderPatchSchema.safeParse({ id: 'x', sltsStatus: 'PENDING' }).success, true);
    assert.equal(serviceOrderPatchSchema.safeParse({ id: 'x', sltsStatus: 'NOT_A_STATUS' }).success, false);
});

test('marking an order DISAPPEARED moves both status fields, clears the completion date and the portal note, and keeps a reason', async () => {
    const u = await SODLifecycleService.prepareStatusTransition(old as never, { sltsStatus: 'DISAPPEARED' } as never);
    assert.equal(u.sltsStatus, 'DISAPPEARED');
    assert.equal(u.status, 'DISAPPEARED');
    assert.equal(u.completedDate, null);
    assert.equal(u.portalMissingSince, null);
    assert.match(String(u.returnReason), /Disappeared/);
    const withReason = await SODLifecycleService.prepareStatusTransition(old as never, { sltsStatus: 'DISAPPEARED', returnReason: 'Customer moved' } as never);
    assert.equal(withReason.returnReason, 'Customer moved');
});
