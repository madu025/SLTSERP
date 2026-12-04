/**
 * Material read from the SLT portal's SOD details page. It is shown beside the order only: it does not move stock and
 * does not change contractor balances or invoices.
 */
export interface PortalMaterialLine {
    code: string;
    description: string;
    quantity: number;
    existing: boolean;
    reused: boolean;
    /** Pole serial number of a POLES line. */
    serial?: string;
}

export interface PortalLogEntry {
    at: string;
    user: string;
    message: string;
}

/** Statuses from install close onwards: from here the material can be entered on the portal and read. */
export const AFTER_INSTALL_STATUSES = ['INSTALL_CLOSED', 'PROV_CLOSED', 'COMPLETED'] as const;

export type MaterialState = 'NOT_SYNCED' | 'PROBLEM' | 'PARTIAL' | 'FINAL' | 'CHANGED' | 'VERIFIED';

/** What the list icon shows. */
export function materialState(row: {
    fetchedAt?: Date | string | null; items?: unknown; lastError?: string | null; readAsCompleted?: boolean;
    verifiedAt?: Date | string | null; changedAfterVerify?: boolean;
} | null | undefined): MaterialState {
    if (!row) return 'NOT_SYNCED';
    if (row.verifiedAt) return 'VERIFIED';
    if (row.changedAfterVerify) return 'CHANGED';
    if (row.lastError || (row.fetchedAt && (!Array.isArray(row.items) || row.items.length === 0))) return 'PROBLEM';
    if (!row.fetchedAt) return 'NOT_SYNCED';
    return row.readAsCompleted ? 'FINAL' : 'PARTIAL';
}

/**
 * When the drop wire was first entered: i-Shamp does not close an installation without that field, so it dates the install
 * close of an order that has none in the ERP (it matched the day of 96.5% of the known ones, 4 Dec 2026).
 */
export function dropWireEnteredAt(log: PortalLogEntry[]): string | null {
    const entered = log
        .filter((e) => /^Meterial (Inserted|Updated) FTTH-DW(?![\w-])/.test(e.message))
        .map((e) => ({ at: e.at, time: new Date(e.at).getTime() }))
        .filter((e) => !Number.isNaN(e.time))
        .sort((a, b) => a.time - b.time);
    return entered[0]?.at ?? null;
}

export interface PortalMaterialPage {
    /** Status and status date as the page header shows them. */
    status: string | null;
    statusDate: string | null;
    /** The LOGS tab. The portal does not record every status change there. */
    log: PortalLogEntry[];
    items: PortalMaterialLine[];
    /** Drop wire fields of the page, as the portal holds them. */
    readings: Record<string, string>;
}

/** Portal unit designator -> ERP item code, as confirmed by the owner (3 Dec 2026). Others show the portal code only. */
export const PORTAL_TO_ERP_ITEM: Readonly<Record<string, string>> = {
    'FAC-1': 'OSP-HC-ACC-FAC',
    'DW-RT': 'OSP-NC-ACC-DWRETNER',
    'FWS-1': 'OSPFTA007',
    'OSPACC018': 'OSP-NC-MM-CHOOK',
    'DW-LH': 'OSP-NC-MM-LHOOK',
    'OSPACC070': 'HDB-TRUNK-16x12.5',
    'OSPACC011': 'OSP-NC-MM-NUT&B-1/2 x 61/2',
    'Internal Wire': 'OSP-CC-CAB-INTNALTC-1X0.65MM',
    'OSPWIR011': 'OSP-CC-CAB-INTNALTC-1X0.65MM',
    'UTP-TER': 'NWE-ACC-RJ45',
    'FTTH-DW': 'OSP-HC-CBL-DW',
    // POLES section: PL-C-5.6-CE and PL-C-6.7 (no suffix) seen on the portal; 8 m follows the same naming
    'PL-C-5.6-CE': 'OSP-POLE-5.6LL',
    'PL-C-6.7': 'OSP-POLE-6.7LL',
    'PL-C-6.7-CE': 'OSP-POLE-6.7LL',
    'PL-C-8': 'OSP-POLE-8MH',
    'PL-C-8-CE': 'OSP-POLE-8MH',
};

/** Package types, pole concreting and cable installation are work done, not material. */
export function isWorkNotMaterial(code: string): boolean {
    return /^(FT-|PLC-CON)/i.test(code) || code === 'CAT5 Cable';
}

const strip = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();

/** null when the page is not this order's details page (not signed in, or the order is not shown). */
export function parsePortalMaterialPage(html: string, soNum: string): PortalMaterialPage | null {
    if (!html.includes(soNum)) return null;
    const table = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)].map((m) => m[1]).find((t) => /Unit Designator/i.test(t));
    if (!table) return null;

    const items: PortalMaterialLine[] = [];
    for (const [, row] of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
        if (cells.length < 3) continue;
        const quantity = Number(cells[2].match(/\bvalue="([^"]*)"/i)?.[1] || 0);
        if (!Number.isFinite(quantity) || quantity <= 0) continue;
        const ticked = (cell: string | undefined) => /<input[^>]*\bchecked\b/i.test(cell ?? '');
        items.push({ code: strip(cells[0]), description: strip(cells[1]), quantity, existing: ticked(cells[3]), reused: ticked(cells[4]) });
    }

    // The POLES section has its own input with id "dwvalue" (the number of poles): drop wire is read before it only
    const readings: Record<string, string> = {};
    for (const [tag] of html.split(/>\s*POLES\s*</)[0].replace(/<script[\s\S]*?<\/script>/gi, '').matchAll(/<input[^>]*>/gi)) {
        const id = tag.match(/\bid="(dw|dwold|dwvalue|dwvalueold)"/)?.[1];
        const value = tag.match(/\bvalue="([^"]*)"/)?.[1]?.trim();
        if (id && value) readings[id] = value;
    }
    // Drop wire is not a table row: the page holds its type (dw) and the metres used (dwvalue)
    const metres = Number(readings.dwvalue ?? 0);
    if (Number.isFinite(metres) && metres > 0) {
        items.push({ code: readings.dw || 'FTTH-DW', description: 'Drop wire (metres)', quantity: metres, existing: false, reused: false });
    }

    // Poles are not table rows: each has a unit designator, quantity and serial number input sharing one number
    const input = (id: string) => html.match(new RegExp(`<input[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? '';
    const valueOf = (tag: string) => tag.match(/\bvalue="([^"]*)"/)?.[1]?.trim() ?? '';
    for (const [, n] of html.matchAll(/\bid="untdesig(\d+)"/g)) {
        const code = valueOf(input(`untdesig${n}`));
        const quantity = Number(valueOf(input(`qty${n}`)));
        if (code && Number.isFinite(quantity) && quantity > 0) {
            const serial = valueOf(input(`srlno${n}`));
            items.push({ code, description: 'Pole', quantity, existing: false, reused: false, ...(serial ? { serial } : {}) });
        }
    }

    const tokens = (part: string) => part.replace(/<script[\s\S]*?<\/script>/gi, '').split(/<[^>]+>/).map((t) => strip(t)).filter(Boolean);
    const header = tokens(html);
    const after = (label: string) => {
        const i = header.indexOf(label);
        return i >= 0 ? header[i + 1] ?? null : null;
    };

    const log: PortalLogEntry[] = [];
    const logStart = html.indexOf('id="log"');
    if (logStart >= 0) {
        const parts = tokens(html.slice(logStart));
        const isTime = (t: string) => /^\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}(:\d{2})? ?[AP]M$/i.test(t);
        const first = parts.findIndex(isTime);
        for (let i = first; i >= 0 && i + 2 < parts.length && isTime(parts[i]); i += 3) {
            log.push({ at: parts[i], user: parts[i + 1], message: parts[i + 2] });
        }
    }
    // Only a real date counts: when the header holds no date text, the next token is the next label ("ORDER TYPE")
    const dateBlock = html.split(/>\s*STATUS DATE\s*</i)[1]?.split(/<label/i)[0].slice(0, 400);
    const statusDate = dateBlock?.match(/\d{1,4}[/-]\d{1,2}[/-]\d{1,4}( \d{1,2}:\d{2}(:\d{2})?( ?[AP]M)?)?/i)?.[0] ?? null;
    return { status: after('STATUS'), statusDate, log, items, readings };
}

/**
 * Portal lines as quantities of the completion form's standard list. The drop wire metres are F1 only: G1 and every
 * wastage field are entered by hand and are never returned here. Lines without a row in the list are named in `manual`.
 */
export function portalLinesToMatrix(
    lines: Array<{ code: string; quantity: number; isWork?: boolean; existing?: boolean; erp: { code: string } | null }>,
    config: ReadonlyArray<{ key: string; companyCode: string; sltCode: string; usageType: string }>,
): { values: Record<string, number>; existing: string[]; manual: string[] } {
    const values: Record<string, number> = {};
    const manual: string[] = [];
    const kind = new Map<string, boolean>();
    for (const line of lines) {
        if (line.isWork) continue;
        const code = line.erp?.code;
        const row = code
            ? config.find((c) => (c.usageType === 'USED' || c.usageType === 'USED_F1') && (c.companyCode === code || c.sltCode === code))
            : undefined;
        // Existing is filled and ticked Existing (not counted, owner 3 Dec 2026). One item both New and Existing: the second is typed by hand.
        const existing = !!line.existing;
        if (row && (kind.get(row.key) ?? existing) === existing) {
            kind.set(row.key, existing);
            values[row.key] = (values[row.key] ?? 0) + line.quantity;
        } else manual.push(`${line.code} x ${line.quantity}${existing ? ' (Existing)' : ''}`);
    }
    return { values, existing: [...kind].filter(([, e]) => e).map(([key]) => key), manual };
}

export const sameMaterial = (a: PortalMaterialLine[], b: PortalMaterialLine[]): boolean => {
    const key = (list: PortalMaterialLine[]) => list.map((l) => `${l.code}|${l.quantity}|${l.existing}|${l.reused}|${l.serial ?? ''}`).sort().join(';');
    return key(a) === key(b);
};

const HOUR = 60 * 60 * 1000;
/** The first read is 6 hours after install close: users enter material hours or days later. */
export const FIRST_CHECK_AFTER_MS = 6 * HOUR;
/** Waits after check 1, 2 and 3 (about 1, 3 and 7 days after install close). */
const NEXT_WAITS_MS = [18 * HOUR, 48 * HOUR, 96 * HOUR];

/** Waits after the 1st, 2nd and 3rd failed read in a row; later ones wait a day. A failed read is never given up. */
const RETRY_WAITS_MS = [HOUR, 3 * HOUR, 6 * HOUR];

export function nextMaterialRetry(now: Date, failures: number): Date {
    return new Date(now.getTime() + (RETRY_WAITS_MS[failures - 1] ?? 24 * HOUR));
}

/**
 * When to read the page again, or null to stop: after the same non-empty list twice, or after the fourth read. An order
 * that is COMPLETED and has material needs no further read.
 */
export function nextMaterialCheck(input: { now: Date; checks: number; unchanged: boolean; hasMaterial: boolean; completed: boolean }): Date | null {
    if (input.hasMaterial && (input.unchanged || input.completed)) return null;
    const wait = NEXT_WAITS_MS[input.checks - 1];
    return wait ? new Date(input.now.getTime() + wait) : null;
}
