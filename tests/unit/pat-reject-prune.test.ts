import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustedRejectFeedSoNums } from '../../src/lib/pat-reject-prune';

test('an empty or failed reject feed is never trusted, so nothing is pruned', () => {
    assert.equal(trustedRejectFeedSoNums([]), null);
    assert.equal(trustedRejectFeedSoNums(null), null);
    assert.equal(trustedRejectFeedSoNums(undefined), null);
});

test('a feed with any row lacking an SO number is not trusted', () => {
    assert.equal(trustedRejectFeedSoNums([{ SO_NUM: 'AN202608030052206' }, { SO_NUM: '' }]), null);
    assert.equal(trustedRejectFeedSoNums([{ SO_NUM: 'AN202608030052206' }, {}]), null);
});

test('a good feed gives the unique SO numbers that are still rejected', () => {
    const soNums = trustedRejectFeedSoNums([{ SO_NUM: 'AN1' }, { SO_NUM: 'KX2' }, { SO_NUM: 'AN1' }]);
    assert.deepEqual(soNums, ['AN1', 'KX2']);
});
