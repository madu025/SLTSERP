/**
 * CPE serials from the SLT CPE Locator (plan: docs/plans/cpe-serial-locator.md, owner decisions of 28 Nov 2026).
 * Pure rules shared by the screens and the server: reading an upload or a scan, deciding whether a serial may enter the register
 * (new, or issued again by SLT), and whether a serial may be used on an order. No database access here.
 */

export const CPE_TYPES = ['ONT', 'STB', 'PHONE'] as const;
export type CpeType = (typeof CPE_TYPES)[number];

/** The generic serial items (no SLT item codes exist; owner). The model is kept on each serial. */
export const CPE_ITEMS: Record<CpeType, { code: string; name: string }> = {
    ONT: { code: 'CPE-ONT', name: 'CPE - ONT / Router (SLT)' },
    STB: { code: 'CPE-STB', name: 'CPE - IPTV Set-top Box (SLT)' },
    PHONE: { code: 'CPE-PHONE', name: 'CPE - Voice Instrument (SLT)' },
};

export const CPE_TYPE_LABEL: Record<CpeType, string> = { ONT: 'ONT / Router', STB: 'IPTV STB', PHONE: 'Phone' };

export const CPE_STATUSES = ['IN_STORE', 'ISSUED', 'INSTALLED', 'RECOVERED', 'FAULTY', 'RETURNED_TO_SLT'] as const;
export type CpeStatus = (typeof CPE_STATUSES)[number];

export const CPE_STATUS_LABEL: Record<string, string> = {
    IN_STORE: 'In store', ISSUED: 'With contractor', INSTALLED: 'Installed', RECOVERED: 'Recovered from customer', FAULTY: 'Faulty', RETURNED_TO_SLT: 'Returned to SLT',
};

/** A serial that SLT may issue again (a new cycle): taken back from a customer, faulty and repaired, or handed back to SLT. */
export const CPE_REISSUE_STATUSES: readonly string[] = ['RECOVERED', 'FAULTY', 'RETURNED_TO_SLT'];

/** Recording CPE is a service order job (Area Coordinator, QC Officer), not the stores' (owner, 28 Nov 2026): serials are always recorded to a contractor. */
/** CPE serials from SLT belong to the RTOM: they go into the RTOM's store; the contractor is the one assigned on the service order (owner, 29 Nov 2026). */
export const CPE_RECEIPT_MODES = ['TO_RTOM_STORE'] as const;
export type CpeReceiptMode = (typeof CPE_RECEIPT_MODES)[number];

export const CPE_MAX_LINES = 500;

/** Enforcement of the order rules, per RTOM (system config CPE_SERIAL_ENFORCEMENT). Phase 1 uses OFF and WARN only. */
export type CpeEnforcement = 'OFF' | 'WARN' | 'ENFORCE';
export function parseEnforcement(value: unknown): CpeEnforcement {
    const v = String(value ?? '').trim().toUpperCase();
    return v === 'WARN' || v === 'ENFORCE' ? v : 'OFF';
}

/**
 * The system config CPE_SERIAL_ENFORCEMENT is either one mode for every RTOM ("WARN") or a JSON map by RTOM with an optional default
 * ({"default":"OFF","R-KX":"WARN"}), so an RTOM moves to ENFORCE when SLT starts CPE Locator there and its serials are loaded.
 */
export function enforcementFor(raw: unknown, rtom: string | null | undefined): CpeEnforcement {
    const text = String(raw ?? '').trim();
    if (!text.startsWith('{')) return parseEnforcement(text);
    try {
        const map = JSON.parse(text) as Record<string, unknown>;
        return parseEnforcement((rtom && map[rtom]) ?? map.default);
    } catch {
        return 'OFF';
    }
}

/** One spelling for a serial: no spaces or control characters, upper case. A scanner may add a prefix like "S/N:" which is removed. */
export function normalizeSerial(raw: unknown): string {
    let s = String(raw ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/\s+/g, '')
        .toUpperCase();
    s = s.replace(/^(S\/?N|SERIAL(NO|NUMBER)?)[:#-]?/, '');
    return s;
}

export function serialFormatProblem(serial: string): string | null {
    if (!serial) return 'No serial number';
    if (serial.length < 4) return 'Serial number is too short (at least 4 characters)';
    if (serial.length > 40) return 'Serial number is too long (at most 40 characters)';
    if (!/^[A-Z0-9][A-Z0-9\-_/.]*$/.test(serial)) return 'Serial number may contain only letters, digits and - _ / .';
    return null;
}

/**
 * A pasted list of serials (from Excel, an e-mail or a chat): one per line, or separated by commas, semicolons or tabs. Spaces inside a
 * piece stay part of that serial (a label may print "ZTEG C123"), so a list must not be separated by spaces alone. Empty pieces are dropped.
 */
export function splitSerialList(text: string): string[] {
    return String(text ?? '').split(/[\r\n,;\t]+/).map((p) => normalizeSerial(p)).filter(Boolean);
}

/**
 * Serials printed in sequence: the first serial and how many. The digits at the end count up and keep their width
 * (ZTEG0098, 3 -> ZTEG0098, ZTEG0099, ZTEG0100). Returns why not when the serial has no digits at the end or the digits run out.
 */
export function expandSerialRange(first: string, count: number, max = CPE_MAX_LINES): { serials: string[]; problem: string | null } {
    const start = normalizeSerial(first);
    const n = Math.floor(Number(count));
    const fmt = serialFormatProblem(start);
    if (fmt) return { serials: [], problem: fmt };
    if (!Number.isFinite(n) || n < 1) return { serials: [], problem: 'Enter how many serials (at least 1)' };
    if (n > max) return { serials: [], problem: `At most ${max} serials at a time` };
    const m = /^(.*?)(\d+)$/.exec(start);
    if (!m) return { serials: [], problem: 'The first serial must end in digits to count up' };
    const [, prefix, digits] = m;
    const from = BigInt(digits);
    const last = from + BigInt(n - 1);
    if (last.toString().length > digits.length) return { serials: [], problem: `The serials run past ${prefix}${'9'.repeat(digits.length)}` };
    const serials = Array.from({ length: n }, (_, i) => `${prefix}${(from + BigInt(i)).toString().padStart(digits.length, '0')}`);
    const bad = serials.find((s) => serialFormatProblem(s));
    return bad ? { serials: [], problem: serialFormatProblem(bad) } : { serials, problem: null };
}

/**
 * Add serials to a list being built on the screen: each serial once, never more than the limit. Says how many were added, how many were
 * already in the list and how many did not fit, so the screen can tell the person instead of dropping lines quietly.
 */
export function mergeSerialLines<T extends { serial: string }>(list: T[], incoming: T[], max = CPE_MAX_LINES) {
    const out = [...list];
    const have = new Set(list.map((l) => l.serial));
    let added = 0, duplicates = 0, overLimit = 0;
    for (const item of incoming) {
        if (!item.serial) continue;
        if (have.has(item.serial)) { duplicates++; continue; }
        if (out.length >= max) { overLimit++; continue; }
        have.add(item.serial);
        out.push(item);
        added++;
    }
    return { list: out, added, duplicates, overLimit };
}

/** The serial column of an uploaded sheet: the header row names it ("Serial ..."); a sheet without a header row is serials from row 1. */
export function readSerialSheet(grid: unknown[][]): { serial: string; cpeType?: string; model?: string }[] {
    const head = (grid[0] ?? []).map((h) => String(h ?? '').trim().toLowerCase());
    const hasHeader = head.some((h) => /serial/.test(h));
    const col = (re: RegExp) => (hasHeader ? head.findIndex((h) => re.test(h)) : -1);
    const cSerial = hasHeader ? head.findIndex((h) => /serial/.test(h)) : 0;
    const cType = col(/type/);
    const cModel = col(/model/);
    const cell = (r: unknown[], i: number) => (i >= 0 ? String(r[i] ?? '').trim() : '');
    return (hasHeader ? grid.slice(1) : grid)
        .map((r) => ({ serial: normalizeSerial(cell(r, cSerial)), cpeType: cell(r, cType) || undefined, model: cell(r, cModel) || undefined }))
        .filter((r) => r.serial);
}

export function parseCpeType(raw: unknown): CpeType | null {
    const v = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '');
    if (!v) return null;
    if (v === 'ONT' || v === 'ROUTER' || v === 'ONU' || v.startsWith('ONT')) return 'ONT';
    if (v === 'STB' || v.includes('SETTOP') || v === 'IPTV' || v.startsWith('STB')) return 'STB';
    if (v === 'PHONE' || v === 'VOICE' || v.includes('PHONE') || v === 'TELEPHONE') return 'PHONE';
    return null;
}

export interface CpeInputRow { row: number; serial?: unknown; cpeType?: unknown; model?: unknown }
export interface CpeLine { row: number; serial: string; cpeType: CpeType | null; model: string | null; problem: string | null }

/**
 * Lines of an upload or a scan list. Every line keeps its row number and says what is wrong with it; duplicates inside the same list are
 * marked on the second and later occurrence. The default type applies when a line names none.
 */
export function readCpeLines(rows: CpeInputRow[], defaultType: CpeType | null): CpeLine[] {
    const seen = new Map<string, number>();
    return rows.map((r) => {
        const serial = normalizeSerial(r.serial);
        const typed = r.cpeType === undefined || r.cpeType === null || String(r.cpeType).trim() === '' ? defaultType : parseCpeType(r.cpeType);
        const model = String(r.model ?? '').trim().slice(0, 80) || null;
        let problem = serialFormatProblem(serial);
        if (!problem && !typed) problem = 'CPE type must be ONT, STB or PHONE';
        if (!problem && defaultType && typed !== defaultType) problem = `This list is for ${CPE_TYPE_LABEL[defaultType]}; this line is ${CPE_TYPE_LABEL[typed as CpeType]}`;
        if (!problem && seen.has(serial)) problem = `Same serial as row ${seen.get(serial)}`;
        if (serial && !seen.has(serial)) seen.set(serial, r.row);
        return { row: r.row, serial, cpeType: typed, model, problem };
    });
}

/** What the register says about a serial, as far as these rules need it. */
export interface CpeSerialState {
    serialNumber: string;
    status: string;
    opmcId: string | null;
    rtom?: string | null;
    cpeType: string | null;
    contractorId: string | null;
    contractorName?: string | null;
    sodId: string | null;
    soNum?: string | null;
    issueCycle: number;
}

export type CpeRegisterDecision =
    | { kind: 'NEW' }
    | { kind: 'REISSUE'; nextCycle: number }
    | { kind: 'REFUSED'; code: string; message: string };

/** May this serial enter the register for this RTOM? New serials yes; a known serial only when SLT issues it again in the same RTOM. */
export function registerDecision(existing: CpeSerialState | null, opmcId: string, cpeType: CpeType): CpeRegisterDecision {
    if (!existing) return { kind: 'NEW' };
    if (existing.opmcId && existing.opmcId !== opmcId) {
        return { kind: 'REFUSED', code: 'CPE_SERIAL_WRONG_RTOM', message: `Serial ${existing.serialNumber} belongs to ${existing.rtom ?? 'another RTOM'}; a serial never moves to another area` };
    }
    if (existing.cpeType && existing.cpeType !== cpeType) {
        return { kind: 'REFUSED', code: 'CPE_SERIAL_WRONG_TYPE', message: `Serial ${existing.serialNumber} is registered as ${existing.cpeType}` };
    }
    if (CPE_REISSUE_STATUSES.includes(existing.status)) return { kind: 'REISSUE', nextCycle: (existing.issueCycle || 1) + 1 };
    const where = existing.status === 'INSTALLED' ? ` on order ${existing.soNum ?? ''}`.trimEnd() : existing.status === 'ISSUED' ? `: ${existing.contractorName ?? 'a contractor'}` : '';
    return {
        kind: 'REFUSED', code: 'CPE_SERIAL_ALREADY_REGISTERED',
        message: `Serial ${existing.serialNumber} is already in the register (${CPE_STATUS_LABEL[existing.status] ?? existing.status}${where}). Record its recovery first if SLT issued it again.`,
    };
}

export interface CpeOrderContext {
    opmcId: string | null;
    contractorId: string | null;
    soNum?: string | null;
    serviceOrderId?: string | null;
    /** the field the serial is entered in */
    cpeType: CpeType;
    /** "Existing / Re-use" on an upgrade: the customer keeps the device already installed */
    reuse?: boolean;
    /** reuse: the register shows the serial installed on an earlier order of the same voice number in the same RTOM */
    installedAtSameVoice?: boolean;
    /** reuse: an earlier order of the same voice number carries this serial as free text (devices installed before the register existed) */
    legacyAtSameVoice?: boolean;
}

export interface CpeOrderCheck { ok: boolean; code: string; message: string }

/**
 * May this serial be used on this order? (section 7 of the plan). Phase 1 only shows the answer; phase 2 enforces it on the server.
 */
export function checkSerialForOrder(state: CpeSerialState | null, ctx: CpeOrderContext): CpeOrderCheck {
    if (ctx.reuse) {
        if (state?.status === 'INSTALLED' && ctx.installedAtSameVoice) return { ok: true, code: 'CPE_REUSE_OK', message: 'The device already installed at this customer' };
        if (!state && ctx.legacyAtSameVoice) return { ok: true, code: 'CPE_REUSE_OK', message: 'The device already installed at this customer (recorded before the CPE register)' };
        return { ok: false, code: 'CPE_SERIAL_NOT_AT_CUSTOMER', message: 'Existing / Re-use needs the serial of the device already installed for this voice number' };
    }
    if (!state) return { ok: false, code: 'CPE_SERIAL_NOT_FOUND', message: 'This serial was not issued by SLT (not in the CPE register)' };
    if (state.cpeType && state.cpeType !== ctx.cpeType) return { ok: false, code: 'CPE_SERIAL_WRONG_TYPE', message: `This serial is a ${CPE_TYPE_LABEL[state.cpeType as CpeType] ?? state.cpeType}, not a ${CPE_TYPE_LABEL[ctx.cpeType]}` };
    if (ctx.opmcId && state.opmcId && state.opmcId !== ctx.opmcId) return { ok: false, code: 'CPE_SERIAL_WRONG_RTOM', message: `Serial belongs to ${state.rtom ?? 'another RTOM'}` };
    if (state.status === 'INSTALLED') {
        if (ctx.serviceOrderId && state.sodId === ctx.serviceOrderId) return { ok: true, code: 'CPE_SERIAL_ON_THIS_ORDER', message: 'Already recorded on this order' };
        return { ok: false, code: 'CPE_SERIAL_ALREADY_INSTALLED', message: `Already installed on order ${state.soNum ?? ''}`.trimEnd() };
    }
    // In the RTOM's store: the save issues it to the order's contractor (MIN) and installs it.
    if (state.status === 'IN_STORE') {
        if (!ctx.opmcId || state.opmcId !== ctx.opmcId) return { ok: false, code: 'CPE_SERIAL_WRONG_RTOM', message: `Serial belongs to ${state.rtom ?? 'another RTOM'}` };
        return { ok: true, code: 'CPE_SERIAL_IN_RTOM_STORE', message: `In the ${state.rtom ?? 'RTOM'} store; issued to the order's contractor when the order is saved` };
    }
    if (state.status !== 'ISSUED') return { ok: false, code: 'CPE_SERIAL_NOT_WITH_CONTRACTOR', message: `Serial is ${CPE_STATUS_LABEL[state.status] ?? state.status}, not with a contractor` };
    if (ctx.contractorId && state.contractorId !== ctx.contractorId) {
        return { ok: false, code: 'CPE_SERIAL_NOT_WITH_CONTRACTOR', message: `Serial is with ${state.contractorName ?? 'another contractor'}, not the order's contractor` };
    }
    return { ok: true, code: 'CPE_SERIAL_OK', message: `Issued by SLT to ${state.contractorName ?? 'the contractor'}` };
}

export interface CpeReceiptGateInput {
    mode: string;
    opmcChosen: boolean;
    inScope: boolean;
    storeLinked: boolean;
    receivedDate: string | null;
    today: string;
    lines: CpeLine[];
    refused: { serial: string; message: string }[];
}

/** Everything a receipt needs before it is saved; the first failure is shown. */
export function cpeReceiptGate(i: CpeReceiptGateInput): { ok: boolean; text: string }[] {
    const bad = i.lines.filter((l) => l.problem);
    return [
        { ok: (CPE_RECEIPT_MODES as readonly string[]).includes(i.mode), text: 'CPE serials are recorded to the RTOM' },
        { ok: i.opmcChosen, text: 'Choose the RTOM' },
        { ok: i.inScope, text: 'That RTOM is not one of yours' },
        { ok: i.storeLinked, text: 'This RTOM has no store linked yet: the administrator links it in Inventory / Stores (store form, RTOMs)' },
        { ok: !!i.receivedDate && i.receivedDate <= i.today, text: 'Enter the date the devices were received (not in the future)' },
        { ok: i.lines.length > 0, text: 'Add at least one serial' },
        { ok: i.lines.length <= CPE_MAX_LINES, text: `At most ${CPE_MAX_LINES} serials at a time` },
        { ok: bad.length === 0, text: bad.length ? `Row ${bad[0].row}: ${bad[0].problem}` : '' },
        { ok: i.refused.length === 0, text: i.refused.length ? i.refused[0].message : '' },
    ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase 2: serials on a completed order, and the Collected CPE Handing Over Form (plan sections 7 and 7a)
// ---------------------------------------------------------------------------------------------------------------------

export interface OrderSerialInput { serial: string; cpeType: CpeType; reuse: boolean }
export interface OrderSerialPlan {
    /** valid SLT serials to install on the order (a material line of the CPE item, quantity 1) */
    install: { serial: string; cpeType: CpeType }[];
    /** the customer's existing device kept on an upgrade: moved from the earlier order of the same voice number */
    reuse: { serial: string; cpeType: CpeType }[];
    /** serials that fail the rules (refused when the RTOM enforces; otherwise only reported) */
    problems: { serial: string; cpeType: CpeType; code: string; message: string }[];
}

/** The ONT and STB serials of a completion, one line each, normalised; empty ones dropped; duplicates kept once. */
export function orderSerialInputs(ont: unknown, ontReuse: boolean, stbs: unknown[], stbReuse: boolean): OrderSerialInput[] {
    const out: OrderSerialInput[] = [];
    const seen = new Set<string>();
    const add = (raw: unknown, cpeType: CpeType, reuse: boolean) => {
        const serial = normalizeSerial(raw);
        if (!serial || seen.has(serial)) return;
        seen.add(serial);
        out.push({ serial, cpeType, reuse });
    };
    add(ont, 'ONT', ontReuse);
    for (const s of stbs) add(s, 'STB', stbReuse);
    return out;
}

/** Sorts each serial of a completion into install / reuse / problem from the answer of checkSerialForOrder. */
export function planOrderSerials(lines: { input: OrderSerialInput; check: CpeOrderCheck }[], required: { ont: boolean; stbCount: number }): OrderSerialPlan {
    const plan: OrderSerialPlan = { install: [], reuse: [], problems: [] };
    for (const { input, check } of lines) {
        if (!check.ok) { plan.problems.push({ serial: input.serial, cpeType: input.cpeType, code: check.code, message: check.message }); continue; }
        if (input.reuse) plan.reuse.push({ serial: input.serial, cpeType: input.cpeType });
        else plan.install.push({ serial: input.serial, cpeType: input.cpeType });
    }
    if (required.ont && !lines.some((l) => l.input.cpeType === 'ONT')) plan.problems.push({ serial: '', cpeType: 'ONT', code: 'CPE_SERIAL_REQUIRED', message: 'The ONT serial is required' });
    const stbs = lines.filter((l) => l.input.cpeType === 'STB').length;
    if (required.stbCount > stbs) plan.problems.push({ serial: '', cpeType: 'STB', code: 'CPE_SERIAL_REQUIRED', message: `${required.stbCount} STB serial(s) required, ${stbs} entered` });
    return plan;
}

/** The text shown when an enforcing RTOM refuses a completion. */
export function orderSerialRefusal(problems: OrderSerialPlan['problems']): string {
    return `CPE_SERIAL_CHECK: ${problems.map((p) => (p.serial ? `${p.serial}: ${p.message}` : p.message)).join('; ')}`;
}

export const SERIAL_NOT_CLEAR = 'NOT CLEAR';

/** A collected device row from the completion form: a readable serial, or "Serial not readable" (printed NOT CLEAR on the form). */
export function readCollectedRow(r: { deviceType?: unknown; serialNumber?: unknown; condition?: unknown; model?: unknown; pstnNumber?: unknown; serialUnreadable?: unknown }) {
    const unreadable = r.serialUnreadable === true || String(r.serialUnreadable) === 'true';
    const serial = unreadable ? SERIAL_NOT_CLEAR : normalizeSerial(r.serialNumber);
    const deviceType = parseCpeType(r.deviceType) ?? 'ONT';
    const condition = String(r.condition ?? '').toUpperCase() === 'WORKING' ? 'WORKING' : 'FAULTY';
    const model = String(r.model ?? '').trim().slice(0, 80) || null;
    const pstnNumber = String(r.pstnNumber ?? '').replace(/\D/g, '').slice(0, 15) || null;
    const keep = unreadable || (!!serial && !serialFormatProblem(serial));
    return { keep, deviceType, serialNumber: serial, serialUnreadable: unreadable, condition, model, pstnNumber };
}

/** Form layout helpers: "R-KON" -> "KON"; "0112568373" -> "112568373"; 07.01.2025; "DEC - 2024". */
export const rtomShort = (rtom: string | null | undefined) => String(rtom ?? '').replace(/^R-/i, '');
export const tpNumber = (n: string | null | undefined) => String(n ?? '').replace(/\D/g, '').replace(/^0+/, '');
export function formDate(d: Date | string | null | undefined): string {
    if (!d) return '';
    const x = new Date(new Date(d).getTime() + 5.5 * 3600_000);
    return `${String(x.getUTCDate()).padStart(2, '0')}.${String(x.getUTCMonth() + 1).padStart(2, '0')}.${x.getUTCFullYear()}`;
}
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
export function formMonthTitle(periodMonth: string): string {
    const [y, m] = periodMonth.split('-').map(Number);
    return `${MONTHS[(m || 1) - 1]} - ${y}`;
}
/** Colombo month (YYYY-MM) of a date: the form month of a collected device. */
export function colomboMonth(d: Date | string): string {
    return new Date(new Date(d).getTime() + 5.5 * 3600_000).toISOString().slice(0, 7);
}
