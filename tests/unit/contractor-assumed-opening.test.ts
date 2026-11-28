import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assumedOpeningEnabled, assumedOpeningShortage, assumedOpeningBatchNumber } from '../../src/lib/contractor-assumed-opening';

test('the rule is on unless the setting says off', () => {
    assert.equal(assumedOpeningEnabled(undefined), true);
    assert.equal(assumedOpeningEnabled('ON'), true);
    assert.equal(assumedOpeningEnabled('off'), false);
    assert.equal(assumedOpeningEnabled(' false '), false);
});

test('only the part the contractor does not hold is assumed, never for a serial item, an automated writer, or when off', () => {
    const base = { required: 45, available: 20, hasSerial: false, enabled: true, byPerson: true };
    assert.equal(assumedOpeningShortage(base), 25);
    assert.equal(assumedOpeningShortage({ ...base, available: 45 }), 0);
    assert.equal(assumedOpeningShortage({ ...base, available: -3 }), 45);
    assert.equal(assumedOpeningShortage({ ...base, required: 0.3, available: 0.1 }), 0.2);
    assert.equal(assumedOpeningShortage({ ...base, hasSerial: true }), 0);
    assert.equal(assumedOpeningShortage({ ...base, enabled: false }), 0);
    assert.equal(assumedOpeningShortage({ ...base, byPerson: false }), 0);
});

test('the batch number names the order', () => {
    assert.equal(assumedOpeningBatchNumber('WT202611260083336', 'x'), 'OPEN-AUTO-WT202611260083336');
    assert.equal(assumedOpeningBatchNumber(null, 'abc'), 'OPEN-AUTO-abc');
});

test('the completion deduction adds the assumed opening balance before it picks from the contractor, in the same transaction', () => {
    const svc = readFileSync('src/services/service-order/sod.material.service.ts', 'utf8');
    const add = svc.indexOf('assumedOpeningShortage(');
    const pick = svc.indexOf('inventoryService.pickContractorBatchesFIFO(');
    assert.ok(add > 0 && pick > add, 'the shortage is added before the FIFO pick');
    assert.ok(svc.includes("action: 'CONTRACTOR_ASSUMED_OPENING'"), 'each assumption leaves an audit entry');
    assert.ok(svc.includes('tx.auditLog.create'), 'the audit entry is written in the completion transaction');
});
