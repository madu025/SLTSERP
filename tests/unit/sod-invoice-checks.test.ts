import test from 'node:test';
import assert from 'node:assert/strict';
import { invoiceChecks, invoiceStage, checkDone, shortOrderType } from '../../src/lib/sod-invoice-checks';

test('a portal order with nothing done shows every check open', () => {
    assert.deepEqual(invoiceChecks({}), { contractor: 'missing', sltsPat: 'wait', opmcPat: 'wait', hoPat: 'wait', material: 'missing', photos: 'missing' });
});

test('only PAT_PASSED counts; a rejection is told apart from a wait; old PASSED values still wait', () => {
    const c = invoiceChecks({ sltsPatStatus: 'PAT_PASSED', opmcPatStatus: 'PAT_OPMC_REJECTED', hoPatStatus: 'PASSED' });
    assert.equal(c.sltsPat, 'ok');
    assert.equal(c.opmcPat, 'rejected');
    assert.equal(c.hoPat, 'wait');
});

test('a hand-entered order has no PAT: the PAT checks do not apply and count as done', () => {
    const c = invoiceChecks({ isManualEntry: true, contractorId: 'x', materialLines: 3, photosCheckedAt: '2026-11-28' });
    assert.equal(c.sltsPat, 'na');
    assert.ok(Object.values(c).every(checkDone));
});

test('invoice stage and order type in plain words', () => {
    assert.equal(invoiceStage({ invoiced: true, sodApprovalStage: 'READY' }), 'invoiced');
    assert.equal(invoiceStage({ sodApprovalStage: 'CONFIRMED' }), 'ready');
    assert.equal(invoiceStage({ sodApprovalStage: 'CHECK' }), 'not_ready');
    assert.equal(shortOrderType('CREATE-UPGRD SAME NO'), 'Upgrade');
    assert.equal(shortOrderType('CREATE'), 'New');
    assert.equal(shortOrderType('MODIFY-LOCATION'), 'Relocate');
    assert.equal(shortOrderType(null), '-');
});
