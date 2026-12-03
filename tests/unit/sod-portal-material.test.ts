import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isWorkNotMaterial, materialState, nextMaterialCheck, parsePortalMaterialPage } from '@/lib/portal-material';

const row = (code: string, qty: string, extra = '') =>
    `<tr><td>${code}</td> <td>desc ${code}</td> <td><input type="number" id="othvalue" value="${qty}" ></td> <td><input type="checkbox" ${extra}></td> <td><input type="checkbox" ></td></tr>`;
const page = `<h4>SOD123</h4><table><tr><th>Unit Designator</th></tr>${row('DW-RT', '4')}${row('FAC-1', '0')}${row('FWS-1', '1', 'checked')}</table><input id="dw" value="55">`;

test('the material table gives the lines with a quantity, their ticks and the drop wire fields', () => {
    const result = parsePortalMaterialPage(page, 'SOD123');
    assert.deepEqual(result?.items.map((i) => [i.code, i.quantity, i.existing]), [['DW-RT', 4, false], ['FWS-1', 1, true]]);
    assert.deepEqual(result?.readings, { dw: '55' });
    assert.equal(parsePortalMaterialPage(page, 'OTHER'), null);
    assert.equal(parsePortalMaterialPage('<script>document.location = "login.php";</script>SOD123', 'SOD123'), null);
});

test('package types are work; reads repeat until the same list twice, completion or the fourth read', () => {
    assert.equal(isWorkNotMaterial('FT-3P-BP-ID'), true);
    assert.equal(isWorkNotMaterial('FAC-1'), false);
    const now = new Date('2026-12-03T00:00:00Z');
    const base = { now, checks: 1, unchanged: false, hasMaterial: false, completed: false };
    assert.equal(nextMaterialCheck(base)?.toISOString(), '2026-12-03T18:00:00.000Z');
    assert.equal(nextMaterialCheck({ ...base, checks: 4 }), null);
    assert.equal(nextMaterialCheck({ ...base, hasMaterial: true, unchanged: true }), null);
    assert.equal(nextMaterialCheck({ ...base, hasMaterial: true, completed: true }), null);
});

test('the portal material never touches stock usage, and the API checks the OPMC scope', () => {
    const service = readFileSync('src/services/service-order/sod-portal-material.service.ts', 'utf8');
    assert.doesNotMatch(service, /sODMaterialUsage|inventoryStock|\.update\(\{\s*where: \{ code/);
    const route = readFileSync('src/app/api/service-orders/portal-materials/route.ts', 'utf8');
    assert.equal(route.match(/await assertInScope\(/g)?.length, 3);
});

test('the page header status and the LOGS entries are read; the list icon follows the snapshot', () => {
    const html = `${page}<div><label>STATUS</label><p>INSTALL_CLOSED</p><label>STATUS DATE</label><p>12/03/2026 02:51:22 PM</p></div>
        <div id="log"><h5>LOG DETAILS</h5><p>12/02/2026 11:46:44 AM</p><span>user1</span><p>Connection status change to inprogress</p><footer>Copyright</footer></div>`;
    const result = parsePortalMaterialPage(html, 'SOD123');
    assert.equal(result?.status, 'INSTALL_CLOSED');
    assert.equal(result?.statusDate, '12/03/2026 02:51:22 PM');
    assert.deepEqual(result?.log, [{ at: '12/02/2026 11:46:44 AM', user: 'user1', message: 'Connection status change to inprogress' }]);
    const read = { fetchedAt: new Date(), items: [{}] };
    assert.equal(materialState(null), 'NOT_SYNCED');
    assert.equal(materialState({ ...read, items: [] }), 'PROBLEM');
    assert.equal(materialState(read), 'PARTIAL');
    assert.equal(materialState({ ...read, readAsCompleted: true }), 'FINAL');
    assert.equal(materialState({ ...read, changedAfterVerify: true }), 'CHANGED');
    assert.equal(materialState({ ...read, verifiedAt: new Date() }), 'VERIFIED');
});
