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
