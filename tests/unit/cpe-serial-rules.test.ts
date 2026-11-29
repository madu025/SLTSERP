import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    normalizeSerial, serialFormatProblem, parseCpeType, readCpeLines, registerDecision, checkSerialForOrder, cpeReceiptGate, enforcementFor,
    type CpeSerialState,
} from '../../src/lib/cpe-serial-rules';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const state = (o: Partial<CpeSerialState> = {}): CpeSerialState => ({
    serialNumber: 'ZTEGC1234567', status: 'ISSUED', opmcId: 'kx', rtom: 'R-KX', cpeType: 'ONT', contractorId: 'c1', contractorName: 'Team One', sodId: null, issueCycle: 1, ...o,
});

test('one spelling for a serial: spaces, case and scanner prefixes are removed', () => {
    assert.equal(normalizeSerial(' ztegc 1234 567\r\n'), 'ZTEGC1234567');
    assert.equal(normalizeSerial('S/N: 32090w8004282'), '32090W8004282');
    assert.equal(serialFormatProblem(''), 'No serial number');
    assert.match(serialFormatProblem('AB1')!, /too short/);
    assert.match(serialFormatProblem('AB*123')!, /only letters, digits/);
    assert.equal(serialFormatProblem('3171041001502'), null);
    assert.equal(parseCpeType('router'), 'ONT');
    assert.equal(parseCpeType('IPTV set-top box'), 'STB');
    assert.equal(parseCpeType('voice phone'), 'PHONE');
    assert.equal(parseCpeType('modem'), null);
});

test('every line of a list says what is wrong with it; duplicates are marked on the second occurrence', () => {
    const lines = readCpeLines([
        { row: 1, serial: 'abc12345' }, { row: 2, serial: '' }, { row: 3, serial: 'ABC 12345' }, { row: 4, serial: 'XYZ99999', cpeType: 'STB' }, { row: 5, serial: 'QQQ11111', cpeType: 'ONT', model: 'TP LINK' },
    ], 'ONT');
    assert.deepEqual(lines.map((l) => l.problem), [null, 'No serial number', 'Same serial as row 1', 'This list is for ONT / Router; this line is IPTV STB', null]);
    assert.equal(lines[4].model, 'TP LINK');
});

test('a serial enters the register once; SLT may issue it again only after recovery, in the same RTOM', () => {
    assert.deepEqual(registerDecision(null, 'kx', 'ONT'), { kind: 'NEW' });
    assert.equal(registerDecision(state({ status: 'RECOVERED', issueCycle: 2 }), 'kx', 'ONT').kind, 'REISSUE');
    assert.deepEqual(registerDecision(state({ status: 'FAULTY', issueCycle: 2 }), 'kx', 'ONT'), { kind: 'REISSUE', nextCycle: 3 });
    const wrongArea = registerDecision(state({ status: 'RETURNED_TO_SLT' }), 'kd', 'ONT');
    assert.equal(wrongArea.kind === 'REFUSED' && wrongArea.code, 'CPE_SERIAL_WRONG_RTOM');
    const installed = registerDecision(state({ status: 'INSTALLED', soNum: 'KX2026' }), 'kx', 'ONT');
    assert.ok(installed.kind === 'REFUSED' && installed.code === 'CPE_SERIAL_ALREADY_REGISTERED' && /on order KX2026/.test(installed.message));
    const issued = registerDecision(state(), 'kx', 'ONT');
    assert.ok(issued.kind === 'REFUSED' && /With contractor: Team One/.test(issued.message));
    const wrongType = registerDecision(state({ status: 'RECOVERED' }), 'kx', 'STB');
    assert.equal(wrongType.kind === 'REFUSED' && wrongType.code, 'CPE_SERIAL_WRONG_TYPE');
});

test('on an order: only an SLT serial of the RTOM, with the order contractor, not installed elsewhere', () => {
    const ctx = { opmcId: 'kx', contractorId: 'c1', serviceOrderId: 'o1', cpeType: 'ONT' as const };
    assert.equal(checkSerialForOrder(state(), ctx).code, 'CPE_SERIAL_OK');
    assert.equal(checkSerialForOrder(null, ctx).code, 'CPE_SERIAL_NOT_FOUND');
    assert.equal(checkSerialForOrder(state({ opmcId: 'kd', rtom: 'R-KD' }), ctx).code, 'CPE_SERIAL_WRONG_RTOM');
    assert.equal(checkSerialForOrder(state({ contractorId: 'c2', contractorName: 'Other' }), ctx).code, 'CPE_SERIAL_NOT_WITH_CONTRACTOR');
    // in the RTOM store: the order's save issues it to the order's contractor (owner, 29 Nov 2026); never from another RTOM's store
    assert.equal(checkSerialForOrder(state({ status: 'IN_STORE', contractorId: null }), ctx).code, 'CPE_SERIAL_IN_RTOM_STORE');
    assert.equal(checkSerialForOrder(state({ status: 'IN_STORE', contractorId: null }), { ...ctx, contractorId: null }).ok, true);
    assert.equal(checkSerialForOrder(state({ status: 'IN_STORE', contractorId: null, opmcId: 'kd', rtom: 'R-KD' }), ctx).code, 'CPE_SERIAL_WRONG_RTOM');
    assert.equal(checkSerialForOrder(state({ status: 'FAULTY', contractorId: null }), ctx).code, 'CPE_SERIAL_NOT_WITH_CONTRACTOR');
    assert.equal(checkSerialForOrder(state({ status: 'INSTALLED', sodId: 'o9', soNum: 'KX9' }), ctx).code, 'CPE_SERIAL_ALREADY_INSTALLED');
    assert.equal(checkSerialForOrder(state({ status: 'INSTALLED', sodId: 'o1' }), ctx).code, 'CPE_SERIAL_ON_THIS_ORDER');
    assert.equal(checkSerialForOrder(state({ cpeType: 'STB' }), ctx).code, 'CPE_SERIAL_WRONG_TYPE');
});

test('upgrade keeping the existing device: the serial must be the one already at the same voice number', () => {
    const ctx = { opmcId: 'kx', contractorId: 'c1', serviceOrderId: 'o2', cpeType: 'ONT' as const, reuse: true };
    assert.equal(checkSerialForOrder(state({ status: 'INSTALLED', sodId: 'o1' }), { ...ctx, installedAtSameVoice: true }).ok, true);
    assert.equal(checkSerialForOrder(null, { ...ctx, legacyAtSameVoice: true }).ok, true);
    assert.equal(checkSerialForOrder(state({ status: 'INSTALLED', sodId: 'o1' }), ctx).code, 'CPE_SERIAL_NOT_AT_CUSTOMER');
    assert.equal(checkSerialForOrder(state(), ctx).code, 'CPE_SERIAL_NOT_AT_CUSTOMER');
});

test('a receipt needs its RTOM store, a date and a clean list; no contractor (the RTOM owns the serials)', () => {
    const lines = readCpeLines([{ row: 1, serial: 'AAA11111' }], 'ONT');
    const ok = { mode: 'TO_RTOM_STORE', opmcChosen: true, inScope: true, storeLinked: true, receivedDate: "2026-11-28", today: "2026-11-28", lines, refused: [] as { serial: string; message: string }[] };
    const first = (o: Partial<typeof ok>) => cpeReceiptGate({ ...ok, ...o }).find((c) => !c.ok)?.text ?? null;
    assert.equal(first({}), null);
    assert.match(first({ storeLinked: false })!, /no store linked/);
    assert.match(first({ inScope: false })!, /not one of yours/);
    assert.match(first({ mode: 'DIRECT_TO_CONTRACTOR' })!, /recorded to the RTOM/);
    assert.match(first({ receivedDate: '2026-11-29' })!, /not in the future/);
    assert.match(first({ lines: readCpeLines([{ row: 7, serial: 'x' }], 'ONT') })!, /Row 7: Serial number is too short/);
    assert.match(first({ refused: [{ serial: 'AAA11111', message: 'Serial AAA11111 belongs to R-KD' }] })!, /belongs to R-KD/);
});

test('enforcement is per RTOM: one mode or a JSON map with a default', () => {
    assert.equal(enforcementFor(undefined, 'R-KX'), 'OFF');
    assert.equal(enforcementFor('warn', 'R-KX'), 'WARN');
    assert.equal(enforcementFor('{"default":"WARN","R-KX":"ENFORCE"}', 'R-KX'), 'ENFORCE');
    assert.equal(enforcementFor('{"default":"WARN","R-KX":"ENFORCE"}', 'R-KD'), 'WARN');
    assert.equal(enforcementFor('{broken', 'R-KX'), 'OFF');
});

test('wiring: capabilities guard the routes, the history is append-only, a MIN of a CPE serial writes its history', () => {
    const migration = read('prisma/migrations/20261230000000_cpe_serial_register/migration.sql');
    assert.match(migration, /BEFORE UPDATE OR DELETE ON "CpeSerialEvent"/);
    assert.doesNotMatch(migration, /\bDROP (TABLE|COLUMN)\b/);
    assert.match(read('src/app/api/cpe-serials/receipts/route.ts'), /permissions: \[RBAC_PERMISSIONS\.INVENTORY_CPE_RECEIVE\]/);
    assert.match(read('src/app/api/cpe-serials/route.ts'), /permissions: \[RBAC_PERMISSIONS\.INVENTORY_CPE_READ\]/);
    assert.match(read('src/config/page-capabilities.ts'), /'\/service-orders\/cpe-serials', permission: RBAC_PERMISSIONS\.INVENTORY_CPE_READ/);
    assert.match(read('src/services/inventory/issue.service.ts'), /recordCpeEvent\(transaction/);
    const svc = read('src/services/inventory/cpe-serial.service.ts');
    assert.match(svc, /transactionType: 'CPE_RECEIPT'/);
    assert.match(svc, /FOR UPDATE/);
});

// ---------------- phase 2 ----------------
import { orderSerialInputs, planOrderSerials, orderSerialRefusal, readCollectedRow, rtomShort, tpNumber, formDate, formMonthTitle, colomboMonth } from '../../src/lib/cpe-serial-rules';

test('the serials of a completion: normalised, empty ones dropped, each serial once', () => {
    const lines = orderSerialInputs(' zzont 001 ', false, ['STB1111', '', 'stb1111', 'STB2222'], true);
    assert.deepEqual(lines, [
        { serial: 'ZZONT001', cpeType: 'ONT', reuse: false }, { serial: 'STB1111', cpeType: 'STB', reuse: true }, { serial: 'STB2222', cpeType: 'STB', reuse: true },
    ]);
});

test('a completion plan: valid serials installed, the kept device reused, failures and missing serials listed', () => {
    const ok = { ok: true, code: 'CPE_SERIAL_OK', message: '' };
    const plan = planOrderSerials([
        { input: { serial: 'ONT1', cpeType: 'ONT', reuse: false }, check: ok },
        { input: { serial: 'STB1', cpeType: 'STB', reuse: true }, check: { ok: true, code: 'CPE_REUSE_OK', message: '' } },
        { input: { serial: 'STB9', cpeType: 'STB', reuse: false }, check: { ok: false, code: 'CPE_SERIAL_NOT_FOUND', message: 'not issued by SLT' } },
    ], { ont: true, stbCount: 3 });
    assert.deepEqual(plan.install, [{ serial: 'ONT1', cpeType: 'ONT' }]);
    assert.deepEqual(plan.reuse, [{ serial: 'STB1', cpeType: 'STB' }]);
    assert.deepEqual(plan.problems.map((p) => p.code), ['CPE_SERIAL_NOT_FOUND', 'CPE_SERIAL_REQUIRED']);
    assert.match(orderSerialRefusal(plan.problems), /^CPE_SERIAL_CHECK: STB9: not issued by SLT; 3 STB serial\(s\) required, 2 entered$/);
    const noOnt = planOrderSerials([], { ont: true, stbCount: 0 });
    assert.equal(noOnt.problems[0].message, 'The ONT serial is required');
    assert.equal(planOrderSerials([], { ont: false, stbCount: 0 }).problems.length, 0);
});

test('a collected device: readable serial or NOT CLEAR, model, PSTN number', () => {
    assert.deepEqual(readCollectedRow({ deviceType: 'ont', serialNumber: '3171 041001502', condition: 'faulty', model: ' tp link ' }),
        { keep: true, deviceType: 'ONT', serialNumber: '3171041001502', serialUnreadable: false, condition: 'FAULTY', model: 'tp link', pstnNumber: null });
    const unread = readCollectedRow({ deviceType: 'STB', serialNumber: '', serialUnreadable: true, condition: 'WORKING', pstnNumber: '011-2345678' });
    assert.deepEqual([unread.keep, unread.serialNumber, unread.condition, unread.pstnNumber], [true, 'NOT CLEAR', 'WORKING', '0112345678']);
    assert.equal(readCollectedRow({ deviceType: 'ONT', serialNumber: '' }).keep, false);
});

test('the handing over form layout: RTOM short code, TP number without the 0, dd.MM.yyyy, MON - YYYY', () => {
    assert.equal(rtomShort('R-KON'), 'KON');
    assert.equal(tpNumber('0112568373'), '112568373');
    assert.equal(formDate('2025-01-06T20:00:00Z'), '07.01.2025');
    assert.equal(formMonthTitle('2024-12'), 'DEC - 2024');
    assert.equal(colomboMonth('2024-11-30T19:00:00Z'), '2024-12');
});

test('wiring: completion installs through the material service and an enforcing RTOM refuses; collected rows keep their form', () => {
    const update = read('src/services/service-order/index.ts');
    assert.match(update, /CpeSerialService\.planForOrder\(tx/);
    assert.match(update, /cpe\.enforcement === 'ENFORCE' && cpe\.plan\.problems\.length > 0\) throw AppError\.badRequest\(orderSerialRefusal/);
    assert.match(update, /CpeSerialService\.recordCollected\(tx/);
    const svc = read('src/services/inventory/cpe-serial.service.ts');
    assert.match(svc, /handoverFormId: null, status: 'PENDING_HANDBACK'/);
    const material = read('src/services/service-order/sod.material.service.ts');
    assert.match(material, /eventType: 'RELEASED'/);
    assert.match(read('src/services/inventory/collected-cpe.service.ts'), /getNextDocumentNumber\('CCF', tx\)/);
    assert.match(read('src/app/api/cpe-serials/collected/handover/route.ts'), /permissions: \[RBAC_PERMISSIONS\.INVENTORY_CPE_RECEIVE\]/);
    assert.doesNotMatch(read('prisma/migrations/20261231000000_cpe_collected_form/migration.sql'), /\bDROP (TABLE|COLUMN)\b/);
});

test('a collected or handed-over serial never changes a device of another RTOM or another customer', () => {
    const svc = read('src/services/inventory/cpe-serial.service.ts');
    assert.match(svc, /row\.opmcId !== order\.opmcId \|\| row\.status !== 'INSTALLED'/);
    assert.match(svc, /at\.voiceNumber !== order\.voiceNumber/);
    assert.match(read('src/services/inventory/collected-cpe.service.ts'), /s\.opmcId !== input\.opmcId \|\| !\['RECOVERED', 'FAULTY'\]\.includes\(s\.status\)/);
});

test('a pasted list: one serial per line, comma, semicolon or tab; the lines never run together', async () => {
    const { splitSerialList } = await import('../../src/lib/cpe-serial-rules');
    assert.deepEqual(splitSerialList('ztegc1234567\r\nZTEGC1234568\n\n  zteg c1234569 ,ABCD0001;ABCD0002\tABCD0003'), ['ZTEGC1234567', 'ZTEGC1234568', 'ZTEGC1234569', 'ABCD0001', 'ABCD0002', 'ABCD0003']);
    assert.deepEqual(splitSerialList(''), []);
});

test('a serial range counts the end digits up and keeps their width', async () => {
    const { expandSerialRange } = await import('../../src/lib/cpe-serial-rules');
    assert.deepEqual(expandSerialRange('zteg0098', 3), { serials: ['ZTEG0098', 'ZTEG0099', 'ZTEG0100'], problem: null });
    assert.deepEqual(expandSerialRange('3171041001502', 2).serials, ['3171041001502', '3171041001503']);
    assert.match(expandSerialRange('ZTEG98', 5).problem!, /run past ZTEG99/);
    assert.match(expandSerialRange('ZTEGABC', 2).problem!, /end in digits/);
    assert.match(expandSerialRange('ZTEG0001', 0).problem!, /at least 1/);
    assert.match(expandSerialRange('ZTEG0001', 501).problem!, /At most 500/);
    assert.match(expandSerialRange('AB1', 2).problem!, /too short/);
});

test('adding many serials to the list: each once, never past the limit, and the screen is told what was left out', async () => {
    const { mergeSerialLines } = await import('../../src/lib/cpe-serial-rules');
    const m = mergeSerialLines([{ serial: 'A0001' }], [{ serial: 'A0001' }, { serial: 'A0002' }, { serial: 'A0002' }, { serial: 'A0003' }, { serial: 'A0004' }], 3);
    assert.deepEqual(m.list.map((l) => l.serial), ['A0001', 'A0002', 'A0003']);
    assert.deepEqual({ added: m.added, duplicates: m.duplicates, overLimit: m.overLimit }, { added: 2, duplicates: 2, overLimit: 1 });
});

test('an uploaded sheet: the Serial column by its header, the type and model columns kept; a sheet without a header starts at row 1', async () => {
    const { readSerialSheet } = await import('../../src/lib/cpe-serial-rules');
    assert.deepEqual(readSerialSheet([['Model', 'Serial number', 'CPE type (ONT / STB / PHONE)'], ['TP LINK', 'zteg0001', 'STB'], ['', '', 'ONT'], ['', 'ZTEG0002', '']]), [
        { serial: 'ZTEG0001', cpeType: 'STB', model: 'TP LINK' }, { serial: 'ZTEG0002', cpeType: undefined, model: undefined },
    ]);
    assert.deepEqual(readSerialSheet([['00123456'], ['00123457']]).map((r) => r.serial), ['00123456', '00123457']);
});

test('wiring: the form adds by paste and range, a pasted list in the scan field is split, the phone scan never loses or invents serials, the old collected CPE route is guarded and scoped', () => {
    const page = read('src/app/service-orders/cpe-serials/page.tsx');
    assert.match(page, /splitSerialList\(pasteText\)/);
    assert.match(page, /expandSerialRange\(rangeFirst/);
    assert.match(page, /readSerialSheet\(grid\)/);
    assert.match(page, /cpeType: s\.cpeType \?\? null/);
    assert.doesNotMatch(page, /merged\.slice\(0, CPE_MAX_LINES\)/);
    assert.match(read('src/components/cpe/CpeSerialInput.tsx'), /onPaste=\{[\s\S]*splitSerialList\(text\)/);
    const phone = read('src/services/inventory/cpe-phone-scan.service.ts');
    assert.match(phone, /static async add[\s\S]*withSession\(token/);
    assert.match(phone, /serialFormatProblem\(serial\)/);
    assert.match(phone, /'PX', 3000, 'NX'/);
    const phonePage = read('src/app/public/cpe-scan/[token]/page.tsx');
    assert.match(phonePage, /queue\.current\.push\(serial\)/);
    assert.doesNotMatch(phonePage, /busy\.current\) return/);
    const legacy = read('src/app/api/service-orders/cpe/route.ts');
    assert.match(legacy, /permissions: \[RBAC_PERMISSIONS\.INVENTORY_CPE_READ\]/);
    assert.match(legacy, /permissions: \[RBAC_PERMISSIONS\.INVENTORY_CPE_RECEIVE\]/);
    assert.match(read('src/services/inventory/cpe.service.ts'), /status: 'PENDING_HANDBACK',\s*\.\.\.rtomScope\(opmcIds\)/);
});
