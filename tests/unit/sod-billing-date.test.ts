import test from 'node:test';
import assert from 'node:assert/strict';
import { billingDate, billedIn } from '../../src/lib/billing-date';

test('a skipped install close is billed by its own date, every other order by the completed date', () => {
    const completedDate = new Date('2026-12-01T05:00:00Z');
    const installClosedAt = new Date('2026-11-30T09:00:00Z');
    assert.equal(billingDate({ completedDate, installClosedAt })?.toISOString(), installClosedAt.toISOString());
    assert.equal(billingDate({ completedDate, installClosedAt: null })?.toISOString(), completedDate.toISOString());
    const range = { lt: completedDate };
    assert.deepEqual(billedIn(range), { OR: [{ installClosedAt: range }, { installClosedAt: null, completedDate: range }] });
});
