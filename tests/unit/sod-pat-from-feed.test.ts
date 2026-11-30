import { test } from 'node:test';
import assert from 'node:assert/strict';
import { patFieldsFromCompletedFeed, type StoredPat } from '../../src/lib/sod-pat-from-feed';

const rejected: StoredPat = { opmcPatStatus: 'PAT_REJECTED', opmcPatDate: new Date('2026-11-25T11:01:32Z'), sltsPatStatus: 'PENDING', hoPatStatus: 'PENDING' };

test('PAT_OPMC_PASSED in the completed list passes the OPMC and SLTS PAT of an order that was rejected', () => {
    const f = patFieldsFromCompletedFeed('PAT_OPMC_PASSED', new Date('2026-11-29T04:00:00Z'), rejected);
    assert.equal(f.opmcPatStatus, 'PAT_PASSED');
    assert.equal(f.sltsPatStatus, 'PAT_PASSED');
    assert.equal(f.opmcPatDate?.toISOString(), '2026-11-29T04:00:00.000Z');
});

test('COMPLETED after a rejection (a later date) clears the rejection; an older completion line does not', () => {
    assert.equal(patFieldsFromCompletedFeed('COMPLETED', new Date('2026-11-30T06:34:00Z'), rejected).opmcPatStatus, 'PENDING');
    assert.deepEqual(patFieldsFromCompletedFeed('COMPLETED', new Date('2026-11-20T00:00:00Z'), rejected), {});
    assert.equal(patFieldsFromCompletedFeed('PAT_CORRECTED', new Date('2026-11-30T06:34:00Z'), rejected).opmcPatStatus, 'PENDING');
});

test('an HQ-approved order, an already passed order and unrelated statuses are left alone', () => {
    assert.deepEqual(patFieldsFromCompletedFeed('COMPLETED', new Date('2026-12-01T00:00:00Z'), { ...rejected, hoPatStatus: 'PAT_PASSED' }), {});
    assert.deepEqual(patFieldsFromCompletedFeed('PAT_OPMC_PASSED', new Date('2026-12-01T00:00:00Z'), { opmcPatStatus: 'PAT_PASSED', opmcPatDate: null, sltsPatStatus: 'PAT_PASSED', hoPatStatus: 'PENDING' }), {});
    assert.deepEqual(patFieldsFromCompletedFeed('INSTALL_CLOSED', new Date('2026-12-01T00:00:00Z'), rejected), {});
    assert.deepEqual(patFieldsFromCompletedFeed('COMPLETED', new Date('2026-12-01T00:00:00Z'), { ...rejected, opmcPatStatus: 'PENDING' }), {});
});
