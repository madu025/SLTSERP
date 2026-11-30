import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replacedOrderOf, replacingOrderOf, sameCustomer, type OrderRef } from '../../src/lib/sod-replacement';

const ref = (soNum: string, sltsStatus: string, day: number, over: Partial<OrderRef> = {}): OrderRef => ({
    soNum, sltsStatus, opmcId: 'kx', voiceNumber: '0112883276', customerName: 'A B Perera', createdAt: new Date(Date.UTC(2026, 10, day)), ...over,
});

test('a new SO with the old voice number replaces the earlier open or DISAPPEARED order', () => {
    const old = ref('HC202611170074226', 'DISAPPEARED', 17);
    const fresh = ref('KX202611180008523', 'ASSIGNED', 18);
    assert.equal(replacedOrderOf(fresh, [old, fresh])?.soNum, 'HC202611170074226');
    assert.equal(replacingOrderOf(old, [old, fresh])?.soNum, 'KX202611180008523');
});

test('an earlier order that is finished or returned is a real earlier order, not a replaced one', () => {
    const fresh = ref('KX202611180008523', 'ASSIGNED', 18);
    assert.equal(replacedOrderOf(fresh, [ref('A1', 'INSTALL_CLOSED', 10), ref('A2', 'RETURN', 12), ref('A3', 'COMPLETED', 14)]), null);
    assert.equal(replacingOrderOf(ref('A1', 'INSTALL_CLOSED', 10), [fresh]), null);
});

test('another RTOM, another voice number or a different customer is never linked', () => {
    const fresh = ref('KX202611180008523', 'ASSIGNED', 18);
    assert.equal(replacedOrderOf(fresh, [ref('B1', 'DISAPPEARED', 17, { opmcId: 'md' })]), null);
    assert.equal(replacedOrderOf(fresh, [ref('B2', 'DISAPPEARED', 17, { voiceNumber: '0112883277' })]), null);
    assert.equal(replacedOrderOf(fresh, [ref('B3', 'DISAPPEARED', 17, { customerName: 'Somebody Else' })]), null);
    assert.equal(sameCustomer(ref('x', 'ASSIGNED', 1, { customerName: null }), ref('y', 'ASSIGNED', 1)), true);
});

test('only an order seen within 60 days earlier is a replacement candidate, and the newest one is chosen', () => {
    const fresh = ref('N', 'ASSIGNED', 30);
    const tooOld = ref('OLD', 'DISAPPEARED', 30, { createdAt: new Date(Date.UTC(2026, 6, 1)) });
    assert.equal(replacedOrderOf(fresh, [tooOld]), null);
    const a = ref('A', 'DISAPPEARED', 10);
    const b = ref('B', 'INPROGRESS', 20);
    assert.equal(replacedOrderOf(fresh, [a, b])?.soNum, 'B');
});
