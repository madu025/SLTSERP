/**
 * What a finished service order still needs before it can be invoiced, one state per check. The Install Closed sheet shows each check
 * as its own narrow column (a tick, a cross or a wait mark) so a person can scan a column and filter on it.
 */
export type CheckState = 'ok' | 'missing' | 'wait' | 'rejected' | 'na';
export type InvoiceCheckKey = 'contractor' | 'sltsPat' | 'opmcPat' | 'hoPat' | 'material' | 'photos';

export interface InvoiceCheckInput {
    contractorId?: string | null;
    isManualEntry?: boolean | null;
    sltsPatStatus?: string | null;
    opmcPatStatus?: string | null;
    hoPatStatus?: string | null;
    materialLines?: number | null;
    photosCheckedAt?: Date | string | null;
    invoiced?: boolean | null;
    sodApprovalStage?: string | null;
    contractorVerifiedAt?: Date | string | null;
}

export const INVOICE_CHECK_COLUMNS: ReadonlyArray<{ key: InvoiceCheckKey; label: string; title: string }> = [
    { key: 'contractor', label: 'Con', title: 'Contractor recorded' },
    { key: 'sltsPat', label: 'SLTS', title: 'SLTS PAT passed' },
    { key: 'opmcPat', label: 'OPMC', title: 'OPMC PAT passed' },
    { key: 'hoPat', label: 'HO', title: 'HO PAT passed' },
    { key: 'material', label: 'Mat', title: 'Material used entered' },
    { key: 'photos', label: 'Photo', title: 'Photos received and checked' },
];

/** Only PAT_PASSED counts for invoicing; a rejection is shown apart from a PAT still awaited. A hand-entered order gets no PAT. */
function patState(status: string | null | undefined, manual: boolean): CheckState {
    if (manual) return 'na';
    if (status === 'PAT_PASSED') return 'ok';
    if (status && status.includes('REJECT')) return 'rejected';
    return 'wait';
}

export function invoiceChecks(o: InvoiceCheckInput): Record<InvoiceCheckKey, CheckState> {
    const manual = o.isManualEntry === true;
    return {
        contractor: o.contractorId ? 'ok' : 'missing',
        sltsPat: patState(o.sltsPatStatus, manual),
        opmcPat: patState(o.opmcPatStatus, manual),
        hoPat: patState(o.hoPatStatus, manual),
        material: (o.materialLines ?? 0) > 0 ? 'ok' : 'missing',
        photos: o.photosCheckedAt ? 'ok' : 'missing',
    };
}

/** A check counts as done when it passed or does not apply. */
export const checkDone = (s: CheckState) => s === 'ok' || s === 'na';

export type InvoiceStage = 'invoiced' | 'ready' | 'not_ready';
export function invoiceStage(o: InvoiceCheckInput): InvoiceStage {
    if (o.invoiced === true) return 'invoiced';
    if (o.sodApprovalStage === 'READY' || o.sodApprovalStage === 'CONFIRMED') return 'ready';
    return 'not_ready';
}

/** The order type in plain words for a narrow column (the full portal value stays in the tooltip). */
export function shortOrderType(orderType: string | null | undefined): string {
    const t = (orderType ?? '').toUpperCase();
    if (!t) return '-';
    if (t.includes('UPGRD') || t.includes('UPGRADE')) return 'Upgrade';
    if (t.startsWith('CREATE')) return 'New';
    if (t.includes('LOCATION')) return 'Relocate';
    if (t.startsWith('MODIFY')) return 'Modify';
    if (t.startsWith('DELETE')) return 'Delete';
    return t.slice(0, 8);
}
