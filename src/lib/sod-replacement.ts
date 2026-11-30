/**
 * SLT sometimes gives the same connection a new SO number (the old order drops off the portal and a new one arrives with the
 * same voice number). The old number is then not "lost": it was replaced. These rules find the replacement; they are pure so
 * the sync (which links and carries the work over) and the Pending / Disappeared lists (which label it) agree.
 *
 * Only an order that is still open or already DISAPPEARED can be replaced. A finished or returned order is a real earlier
 * order of the customer, never a replaced one.
 */

export const REPLACEABLE_STATUSES = ['PENDING', 'INPROGRESS', 'ASSIGNED', 'PROV_CLOSED', 'DISAPPEARED'] as const;

/** How long after the old order was first seen a new one with the same voice number still counts as its replacement. */
export const REPLACEMENT_WINDOW_DAYS = 60;

export interface OrderRef {
    soNum: string;
    opmcId: string | null;
    voiceNumber: string | null;
    customerName?: string | null;
    sltsStatus: string;
    /** When the ERP first saw the order: the order of arrival, whatever date the portal gives. */
    createdAt: Date;
}

const norm = (s: string | null | undefined): string => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Same customer unless both names are known and different. A missing name never blocks the link. */
export function sameCustomer(a: OrderRef, b: OrderRef): boolean {
    const x = norm(a.customerName);
    const y = norm(b.customerName);
    return !x || !y || x === y || x.includes(y) || y.includes(x);
}

function linkable(a: OrderRef, b: OrderRef): boolean {
    return !!a.voiceNumber && a.voiceNumber === b.voiceNumber && a.opmcId === b.opmcId && a.soNum !== b.soNum && sameCustomer(a, b);
}

const isReplaceable = (status: string): boolean => (REPLACEABLE_STATUSES as readonly string[]).includes(status);

/** The order a newly arrived one replaces: the newest earlier open or DISAPPEARED order of the same connection. */
export function replacedOrderOf(fresh: OrderRef, siblings: readonly OrderRef[]): OrderRef | null {
    const windowMs = REPLACEMENT_WINDOW_DAYS * 86_400_000;
    const earlier = siblings
        .filter((s) => linkable(fresh, s) && isReplaceable(s.sltsStatus)
            && s.createdAt.getTime() < fresh.createdAt.getTime()
            && fresh.createdAt.getTime() - s.createdAt.getTime() <= windowMs)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return earlier[0] ?? null;
}

/** The order that replaced an open or DISAPPEARED one: the newest later order of the same connection. */
export function replacingOrderOf(old: OrderRef, siblings: readonly OrderRef[]): OrderRef | null {
    if (!isReplaceable(old.sltsStatus)) return null;
    const windowMs = REPLACEMENT_WINDOW_DAYS * 86_400_000;
    const later = siblings
        .filter((s) => linkable(old, s)
            && s.createdAt.getTime() > old.createdAt.getTime()
            && s.createdAt.getTime() - old.createdAt.getTime() <= windowMs)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return later[0] ?? null;
}
