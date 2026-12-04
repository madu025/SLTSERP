import { PORTAL_TO_ERP_ITEM } from '@/lib/portal-material';

/** Portal material applies to orders install-closed from 1 November 2026 (owner, 3 Dec 2026). */
export const PORTAL_MATERIAL_FROM = new Date('2026-11-01T00:00:00+05:30');

export function isPortalMaterialEligible(order: { installClosedAt?: Date | string | null; completedDate?: Date | string | null; statusDate?: Date | string | null }): boolean {
    // an install close before the start date leaves the order out, also when it was completed later
    const at = order.installClosedAt ?? order.completedDate ?? order.statusDate;
    return !!at && new Date(at).getTime() >= PORTAL_MATERIAL_FROM.getTime();
}

const DROP_WIRE = 'OSP-HC-CBL-DW';
/** ERP codes the portal reports; other items (ties, nails ...) cannot be compared. */
const COMPARABLE = new Set(Object.values(PORTAL_TO_ERP_ITEM));
/** The older drop wire item code counts as drop wire. */
const sameItem = (code: string) => (code === 'OSPFTA003' ? DROP_WIRE : code);

export interface DeviationLine {
    code: string;
    portalQty: number;
    erpQty: number;
    difference: number;
}

/**
 * i-Shamp against the ERP, item by item. The ERP side is what was used (F1 for drop wire); G1 and wastage are typed by
 * hand and the portal does not hold them, so they are never a difference.
 */
export function compareMaterial(
    portal: Array<{ code: string; quantity: number; existing?: boolean }>,
    erp: Array<{ code: string; quantity: number; usageType: string }>,
): { differences: DeviationLine[]; g1: number; wastage: number } {
    const totals = new Map<string, { portalQty: number; erpQty: number }>();
    const entry = (code: string) => {
        let row = totals.get(code);
        if (!row) totals.set(code, (row = { portalQty: 0, erpQty: 0 }));
        return row;
    };
    for (const line of portal) {
        const code = PORTAL_TO_ERP_ITEM[line.code];
        if (code && !line.existing) entry(code).portalQty += Number(line.quantity);
    }
    let g1 = 0;
    let wastage = 0;
    for (const line of erp) {
        const quantity = Number(line.quantity);
        if (line.usageType.startsWith('EXISTING')) continue;
        if (line.usageType === 'WASTAGE') { wastage += quantity; continue; }
        if (line.usageType === 'USED_G1') { g1 += quantity; continue; }
        const code = sameItem(line.code);
        if (COMPARABLE.has(code)) entry(code).erpQty += quantity;
    }
    const differences = [...totals]
        .map(([code, t]) => ({ code, ...t, difference: Math.round((t.erpQty - t.portalQty) * 1000) / 1000 }))
        .filter((l) => l.difference !== 0);
    return { differences, g1, wastage };
}

export const describeDifferences = (lines: DeviationLine[]): string =>
    lines.map((l) => `${l.code}: i-Shamp ${l.portalQty}, ERP ${l.erpQty}`).join('; ');
