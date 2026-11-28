/**
 * Assumed opening balance (owner, 28 Nov 2026). The ERP started without the material the contractors already held, so their
 * in-hand balance is unknown. While this rule is on, material a person enters on a service order completion (used or wastage, every
 * RTOM) that is more than the contractor's recorded stock is taken as material the contractor already held: the shortage is
 * added to the contractor's stock as an assumed opening balance (batch OPEN-AUTO-<SO number>) and then used as normal, with an
 * audit entry for each. Items tracked by serial are never assumed (a serial must come from the register). Switched by the system
 * setting CONTRACTOR_ASSUMED_OPENING: ON (also when the setting is missing) or OFF, once real counts are loaded.
 */
export const ASSUMED_OPENING_CONFIG_KEY = 'CONTRACTOR_ASSUMED_OPENING';
export const ASSUMED_OPENING_BATCH_PREFIX = 'OPEN-AUTO-';

export function assumedOpeningEnabled(raw: string | null | undefined): boolean {
    const v = String(raw ?? '').trim().toUpperCase();
    return !['OFF', 'FALSE', '0', 'NO', 'DISABLED'].includes(v);
}

/** How much to add as an assumed opening balance before a quantity is taken from the contractor (0 when the stock covers it). */
export function assumedOpeningShortage(input: { required: number; available: number; hasSerial: boolean; enabled: boolean; byPerson: boolean }): number {
    if (!input.enabled || input.hasSerial || !input.byPerson) return 0;
    const required = Number.isFinite(input.required) ? input.required : 0;
    const available = Math.max(0, Number.isFinite(input.available) ? input.available : 0);
    const shortage = required - available;
    return shortage > 0 ? Math.round(shortage * 10000) / 10000 : 0;
}

export const assumedOpeningBatchNumber = (soNum: string | null | undefined, serviceOrderId: string) =>
    `${ASSUMED_OPENING_BATCH_PREFIX}${(soNum || serviceOrderId).slice(0, 60)}`;
