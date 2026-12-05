/**
 * The two dates of a finished order: installClosedAt (the work, billing month) and completedDate (portal Completed).
 * A PAT date is neither of them.
 */
import { dropWireEnteredAt, type PortalLogEntry } from '@/lib/portal-material';

const WORK_STATUSES = ['COMPLETED', 'INSTALL_CLOSED'];

/** The date a portal list row gives for the work, or null when the row's date belongs to a later (PAT) step. */
export function portalWorkDate(
    row: { CON_STATUS?: string | null; CON_STATUS_DATE?: string | null },
    parse: (value: string) => Date | null | undefined,
): Date | null {
    if (!WORK_STATUSES.includes(String(row.CON_STATUS ?? '').trim().toUpperCase()) || !row.CON_STATUS_DATE) return null;
    const at = parse(row.CON_STATUS_DATE);
    return at && !Number.isNaN(at.getTime()) ? at : null;
}

/**
 * The date a feed records for a close. A portal date from before the receipt is a stale one and the receipt date never stands
 * in for it: an order already closed here keeps its date, any other is dated when the ERP saw the close. Never in the future.
 */
export function closeDateFromPortal(
    portalDate: Date,
    order: { sltsStatus: string | null; receivedDate: Date | null; completedDate: Date | null } | null | undefined,
    now: Date = new Date(),
): Date {
    const closed = WORK_STATUSES.includes(order?.sltsStatus ?? '');
    const received = order?.receivedDate?.getTime();
    // before a close, a receipt date taken from this very portal date (contractor change, restore) is stale too
    const stale = received !== undefined && (closed ? portalDate.getTime() < received : portalDate.getTime() <= received);
    const at = stale ? (closed ? order?.completedDate ?? now : now) : portalDate;
    return at.getTime() > now.getTime() ? now : at;
}

/** Both dates from the order's portal log; null when the log has no completion line. */
export function datesFromPortalLog(
    log: PortalLogEntry[],
    parse: (value: string) => Date | null | undefined = (v) => new Date(v),
): { completed: Date; installClosed: Date } | null {
    const completions = log
        .filter((e) => /^Service Order Completed(?![\w-])/.test(e.message))
        .map((e) => parse(e.at))
        .filter((at): at is Date => !!at && !Number.isNaN(at.getTime()))
        .sort((a, b) => a.getTime() - b.getTime());
    const completed = completions[0];
    if (!completed) return null;
    const wireAt = dropWireEnteredAt(log);
    const wire = wireAt ? parse(wireAt) : null;
    return { completed, installClosed: wire && wire <= completed ? wire : completed };
}

/** What changes when the portal completes an order the ERP holds as install closed; null when nothing should. */
export function onPortalCompleted(
    order: { sltsStatus: string | null; completedDate: Date | null; installClosedAt: Date | null },
    portalCompletedAt: Date,
): { installClosedAt: Date; completedDate: Date } | null {
    const installClosedAt = order.installClosedAt ?? order.completedDate;
    // a COMPLETED order qualifies only when its install close is kept apart: the status can turn before the date is read
    const open = order.sltsStatus === 'INSTALL_CLOSED' || (order.sltsStatus === 'COMPLETED' && !!order.installClosedAt);
    if (!open || !installClosedAt || portalCompletedAt < installClosedAt) return null;
    return { installClosedAt, completedDate: portalCompletedAt };
}

/**
 * The completion date of a completed order that has none yet (its completedDate is still the install close), from its portal
 * log. The portal lists give it only while their row still says Completed. Null when nothing should change.
 */
export function completionFromLog(
    order: { sltsStatus: string | null; completedDate: Date | null; installClosedAt: Date | null; portalCompletedAt: Date | null },
    log: PortalLogEntry[],
    parse: (value: string) => Date | null | undefined = (v) => new Date(v),
): { installClosedAt: Date; completedDate: Date; portalCompletedAt: Date } | null {
    if (order.portalCompletedAt || order.sltsStatus !== 'COMPLETED' || !order.installClosedAt) return null;
    if (order.completedDate?.getTime() !== order.installClosedAt.getTime()) return null;
    const completed = datesFromPortalLog(log, parse)?.completed;
    const dates = completed ? onPortalCompleted(order, completed) : null;
    return dates ? { ...dates, portalCompletedAt: dates.completedDate } : null;
}

/**
 * The Completed Date column: the portal's completion when it was read. An order still INSTALL_CLOSED here has no other
 * completion date.
 */
export function shownCompletedDate(order: {
    sltsStatus?: string | null; completedDate?: Date | string | null; installClosedAt?: Date | string | null; portalCompletedAt?: Date | string | null;
}): Date | string | null {
    if (order.portalCompletedAt) return order.portalCompletedAt;
    if (order.sltsStatus === 'COMPLETED') {
        // a completedDate that is the install close itself is the work date: the completion is not known
        const isWorkDate = !!order.installClosedAt && !!order.completedDate
            && new Date(order.completedDate).getTime() === new Date(order.installClosedAt).getTime();
        return isWorkDate ? null : order.completedDate ?? null;
    }
    // not completed here: a completedDate moved by a later install close update is not a completion
    if (order.sltsStatus === 'INSTALL_CLOSED') return null;
    const movedOn = !!order.installClosedAt && !!order.completedDate && new Date(order.completedDate) > new Date(order.installClosedAt);
    return movedOn ? order.completedDate ?? null : null;
}

/** A returned order that is done again is dated by what happened after the return, not by its first round. */
export function logSince(log: PortalLogEntry[], returnedAt: Date | null, parse: (value: string) => Date | null | undefined = (v) => new Date(v)): PortalLogEntry[] {
    if (!returnedAt) return log;
    return log.filter((e) => { const at = parse(e.at); return !!at && at > returnedAt; });
}
