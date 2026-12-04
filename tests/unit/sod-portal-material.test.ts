import { composePoleTag, isCompletePoleTag, parsePoleTag } from '../../src/lib/pole-tag';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isWorkNotMaterial, materialState, nextMaterialCheck, nextMaterialRetry, dropWireEnteredAt, parsePortalMaterialPage, portalLinesToMatrix } from '@/lib/portal-material';
import { SOD_STANDARD_MATRIX_CONFIG } from '@/config/sod-matrix-config';
import { compareMaterial, isPortalMaterialEligible } from '@/lib/portal-material-deviation';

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

test('a failed read is retried after 1, 3 and 6 hours, then daily, and never given up', () => {
    const now = new Date('2026-12-03T00:00:00Z');
    const hours = [1, 2, 3, 4, 20].map((n) => (nextMaterialRetry(now, n).getTime() - now.getTime()) / 3600000);
    assert.deepEqual(hours, [1, 3, 6, 24, 24]);
});

test('the install close of a skipped order is dated by the first drop wire entry', () => {
    const line = (at: string, message: string) => ({ at, user: 'u', message });
    assert.equal(dropWireEnteredAt([
        line('12/03/2026 09:00:00 AM', 'Meterial Updated FTTH-DW 90'),
        line('11/30/2026 03:00:46 PM', 'Meterial Inserted FTTH-DW 80'),
        line('11/01/2026 10:00:00 AM', 'Meterial Inserted DW-RT 2'),
    ]), '11/30/2026 03:00:46 PM');
    assert.equal(dropWireEnteredAt([line('11/30/2026 03:00:46 PM', 'Service Order Completed A1')]), null);
});

test('the portal material never touches stock usage, and the API checks the OPMC scope', () => {
    const service = readFileSync('src/services/service-order/sod-portal-material.service.ts', 'utf8');
    assert.doesNotMatch(service, /sODMaterialUsage|inventoryStock|\.update\(\{\s*where: \{ code/);
    const route = readFileSync('src/app/api/service-orders/portal-materials/route.ts', 'utf8');
    assert.equal(route.match(/await assertInScope\(/g)?.length, 3);
});

test('a status date comes from an input value too, and a following label is never taken as the date', () => {
    const header = (value: string) => parsePortalMaterialPage(`${page}<label>STATUS DATE</label>${value}<label>ORDER TYPE</label><p>CREATE</p>`, 'SOD123');
    assert.equal(header('<input value="12/03/2026 02:51:22 PM">')?.statusDate, '12/03/2026 02:51:22 PM');
    assert.equal(header('<p></p>')?.statusDate, null);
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

test('the drop wire metres of the page become a drop wire line', () => {
    const result = parsePortalMaterialPage(`${page.replace('value="55"', 'value="FTTH-DW"')}<input id="dwvalue" value="93">`, 'SOD123');
    assert.deepEqual(result?.items.at(-1), { code: 'FTTH-DW', description: 'Drop wire (metres)', quantity: 93, existing: false, reused: false });
});

test('the completion form gets F1 and the listed items from the portal; G1 and wastage are never filled', () => {
    const line = (code: string, quantity: number, erp: string | null, isWork = false) => ({ code, quantity, isWork, erp: erp ? { code: erp } : null });
    const { values, manual } = portalLinesToMatrix([
        line('FTTH-DW', 93, 'OSP-HC-CBL-DW'), line('DW-RT', 8, 'OSP-NC-ACC-DWRETNER'),
        line('Internal Wire', 2, 'OSP-CC-CAB-INTNALTC-1X0.65MM'), line('OSPWIR011', 3, 'OSP-CC-CAB-INTNALTC-1X0.65MM'),
        line('OSPACC005', 4, null), line('FT-DP-VP-ID', 1, null, true),
    ], SOD_STANDARD_MATRIX_CONFIG);
    assert.deepEqual(values, { F1: 93, DW_RT: 8, IN_W_SINGLE_PAIR: 5 });
    assert.deepEqual(manual, ['OSPACC005 x 4']);
});

test('i-Shamp against ERP: only portal items are compared, F1 not G1 or wastage; eligibility starts 1 November 2026', () => {
    const portal = [{ code: 'FTTH-DW', quantity: 93 }, { code: 'DW-RT', quantity: 8 }, { code: 'FT-DP-VP-ID', quantity: 1 }];
    const erp = [
        { code: 'OSP-HC-CBL-DW', quantity: 110, usageType: 'USED_F1' }, { code: 'OSP-HC-CBL-DW', quantity: 20, usageType: 'USED_G1' },
        { code: 'OSP-HC-CBL-DW', quantity: 5, usageType: 'WASTAGE' }, { code: 'OSP-NC-ACC-DWRETNER', quantity: 8, usageType: 'USED' },
        { code: 'HDB-HDW-CTIE-4', quantity: 3, usageType: 'USED' },
    ];
    const result = compareMaterial(portal, erp);
    assert.deepEqual(result.differences, [{ code: 'OSP-HC-CBL-DW', portalQty: 93, erpQty: 110, difference: 17 }]);
    assert.equal(result.g1, 20);
    assert.equal(result.wastage, 5);
    assert.equal(isPortalMaterialEligible({ completedDate: '2026-10-31T18:00:00Z' }), false);
    assert.equal(isPortalMaterialEligible({ completedDate: '2026-10-31T18:30:00Z' }), true);
    assert.equal(isPortalMaterialEligible({ installClosedAt: '2026-10-20T05:00:00Z', completedDate: '2026-11-20T05:00:00Z' }), false);
});

test('existing material is filled as Existing and never expected as used; re-used is used', () => {
    const lines = [
        { code: 'FAC-1', quantity: 2, existing: true, erp: { code: 'OSP-HC-ACC-FAC' } },
        { code: 'DW-RT', quantity: 4, existing: false, reused: true, erp: { code: 'OSP-NC-ACC-DWRETNER' } },
    ];
    const config = [
        { key: 'FAC', companyCode: 'OSP-HC-ACC-FAC', sltCode: 'x', usageType: 'USED' },
        { key: 'RT', companyCode: 'OSP-NC-ACC-DWRETNER', sltCode: 'y', usageType: 'USED' },
    ];
    assert.deepEqual(portalLinesToMatrix(lines, config), { values: { FAC: 2, RT: 4 }, existing: ['FAC'], manual: [] });
    assert.deepEqual(compareMaterial(lines, [{ code: 'OSP-NC-ACC-DWRETNER', quantity: 4, usageType: 'USED' }, { code: 'OSP-HC-ACC-FAC', quantity: 2, usageType: 'EXISTING' }]).differences, []);
});

test('poles are read with their serial number, and their count is never taken as drop wire metres', () => {
    const html = `${page}<label>DROP WIRE</label><input id="dw" value="FTTH-DW"><input id="dwvalue" value="63">
        <label style="color: #0dcaf0">POLES</label><input value="NUMBER OF POLES" disabled><input type="number" id="dwvalue" value="1" disabled>
        <input type="text" value="PL-C-5.6-CE" id="untdesig125" disabled ><input type="number" value="1" id="qty125" disabled ><input type="text" value="407" id="srlno125" >`;
    const items = parsePortalMaterialPage(html, 'SOD123')!.items;
    assert.equal(items.find((i) => i.code === 'FTTH-DW')?.quantity, 63);
    assert.deepEqual(items.find((i) => i.code === 'PL-C-5.6-CE'), { code: 'PL-C-5.6-CE', description: 'Pole', quantity: 1, existing: false, reused: false, serial: '407' });
});

test('a pole tag is the maker prefix, the number and LL; only a known prefix with a number is complete', () => {
    const makers = [{ name: 'Nes', prefix: 'SLT-NES' }];
    assert.equal(composePoleTag('SLT-NES', '3263'), 'SLT-NES-3263-LL');
    assert.deepEqual(parsePoleTag('SLT-AGGA-3048-LL'), { prefix: 'SLT-AGGA', number: '3048' });
    assert.deepEqual(parsePoleTag(composePoleTag('SLT-ICW', '')), { prefix: 'SLT-ICW', number: '' });
    assert.deepEqual(parsePoleTag('407'), { prefix: '', number: '407' });
    assert.ok(isCompletePoleTag('SLT-NES-3263-LL', makers));
    assert.ok(!isCompletePoleTag('407', makers) && !isCompletePoleTag('SLT-NES--LL', makers) && !isCompletePoleTag('SLT-ICW-723-LL', makers));
});
