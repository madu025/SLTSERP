/**
 * Where the order is on the SLT portal now. The ERP's own status holds the work stage only (the install close date decides
 * the billing month); this is stored beside it and moves with the portal.
 */
import { getComputedSodStatus, SOD_SLTS_TERMINAL_STATUSES } from '@/lib/constants/sod-constants';

export const PAST_INSTALL_CLOSE: readonly string[] = [
    'COMPLETED', 'PAT_OPMC_PASSED', 'PAT_PASSED', 'PAT_CORRECTED', 'OPMC_PAT_SKIP', 'PAT_OPMC_REJECTED', 'PAT_REJECTED',
];

/** An order with one of these HO PAT results has left install close, whether or not its portal status was read. */
export const HO_PAT_PASSED = ['PAT_PASSED', 'PASSED'] as const;

const LABELS: Record<string, string> = {
    INSTALL_CLOSED: 'Install closed',
    COMPLETED: 'Completed',
    PAT_OPMC_PASSED: 'OPMC PAT passed',
    PAT_PASSED: 'PAT passed',
    PAT_CORRECTED: 'PAT corrected',
    OPMC_PAT_SKIP: 'OPMC PAT skipped',
    PAT_OPMC_REJECTED: 'OPMC PAT rejected',
    PAT_REJECTED: 'PAT rejected',
};

export const portalStatusLabel = (status: string): string => LABELS[status] ?? status.replace(/_/g, ' ').toLowerCase();

/** The Status column of a finished order shows where the SLT portal has it; any other order shows the ERP status. */
export function shownSodStatus(order: { status?: string | null; sltsStatus?: string | null; portalStatus?: string | null; hoPatStatus?: string | null }): string {
    if ((SOD_SLTS_TERMINAL_STATUSES as readonly string[]).includes(order.sltsStatus ?? '')) {
        if (order.portalStatus && PAST_INSTALL_CLOSE.includes(order.portalStatus)) return portalStatusLabel(order.portalStatus);
        // many orders passed HO PAT before the portal status was kept
        if ((HO_PAT_PASSED as readonly string[]).includes(order.hoPatStatus ?? '')) return portalStatusLabel('PAT_PASSED');
    }
    return getComputedSodStatus(order);
}

export interface PortalStatusRow { soNum: string; status: string; at: Date }

/** One row per order from the completed and approved lists; rows without a status or a readable date are left out. */
export function portalStatusRows(
    feed: ReadonlyArray<{ SO_NUM?: string | null; CON_STATUS?: string | null; CON_STATUS_DATE?: string | null }>,
    parseDate: (value: string) => Date | null | undefined,
): PortalStatusRow[] {
    const rows = new Map<string, PortalStatusRow>();
    for (const r of feed) {
        const status = (r.CON_STATUS ?? '').trim().toUpperCase();
        const at = r.CON_STATUS_DATE ? parseDate(r.CON_STATUS_DATE) : null;
        if (!r.SO_NUM || !LABELS[status] || !at || Number.isNaN(at.getTime())) continue;
        const known = rows.get(r.SO_NUM);
        if (!known || at >= known.at) rows.set(r.SO_NUM, { soNum: r.SO_NUM, status, at });
    }
    return [...rows.values()];
}

/** Orders of an APPROVED list that passed HO PAT, with the pass date the list shows. */
export function hoApprovedRows(
    rows: { SO_NUM?: string; CON_STATUS?: string; CON_STATUS_DATE?: string }[],
    parse: (value: string) => Date | null,
): { soNum: string; at: Date }[] {
    const passed = new Map<string, Date>();
    for (const row of rows) {
        if (!row.SO_NUM || (row.CON_STATUS || '').toUpperCase() !== 'PAT_PASSED') continue;
        const at = parse(row.CON_STATUS_DATE || '');
        if (at && !Number.isNaN(at.getTime())) passed.set(row.SO_NUM, at);
    }
    return [...passed].map(([soNum, at]) => ({ soNum, at }));
}
