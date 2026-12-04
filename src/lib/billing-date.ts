/**
 * The date an order is billed by: the install close. For most orders that is the completed date. An order whose install close
 * was skipped carries it separately (installClosedAt, from the drop wire entry in the portal log), and that one wins.
 */
export function billingDate(order: { installClosedAt?: Date | string | null; completedDate?: Date | string | null }): Date | null {
    const value = order.installClosedAt ?? order.completedDate;
    return value ? new Date(value) : null;
}

/** Prisma condition for "billed in this range"; put it in AND so it never replaces another OR. */
export function billedIn(range: { gte?: Date; lt?: Date; lte?: Date }) {
    return { OR: [{ installClosedAt: range }, { installClosedAt: null, completedDate: range }] };
}

/**
 * Month filter of the Install Closed list: one date per order, so it is in one month only. The portal status date counts
 * only for an order that has neither an install close nor a completed date.
 */
export function installClosedIn(range: { gte?: Date; lt?: Date; lte?: Date }) {
    return { OR: [...billedIn(range).OR, { installClosedAt: null, completedDate: null, statusDate: range }] };
}

/** A Sri Lanka calendar month as instants: [gte, lt). */
export function sriLankaMonth(month: number, year: number): { gte: Date; lt: Date } {
    const start = (y: number, m: number) => new Date(Date.UTC(y, m, 1) - 330 * 60 * 1000);
    return { gte: start(year, month - 1), lt: start(year, month) };
}
