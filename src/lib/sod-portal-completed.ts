/**
 * When SLT completed an order in the portal, read from a completed-feed row. Only a row whose CON_STATUS is COMPLETED
 * carries that moment: a later PAT row (PAT_PASSED, PAT_OPMC_PASSED ...) restates CON_STATUS_DATE as the PAT date.
 * CON_STATUS_DATE is "MM/DD/YYYY hh:mm:ss AM" in Sri Lanka time (UTC+5:30), read here without the server clock zone.
 * A date that cannot be read, or lies in the future, gives null.
 */
export function portalCompletedAtFromRow(conStatus: string | null | undefined, conStatusDate: string | null | undefined, now: Date = new Date()): Date | null {
    if (String(conStatus ?? '').trim().toUpperCase() !== 'COMPLETED') return null;
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(String(conStatusDate ?? '').trim());
    if (!m) return null;
    const [, mo, d, y, hh, mi, ss, ap] = m;
    let hour = Number(hh) % 12;
    if (ap.toUpperCase() === 'PM') hour += 12;
    const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), hour, Number(mi), Number(ss ?? 0)) - (5 * 60 + 30) * 60 * 1000;
    const at = new Date(utcMs);
    if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime() + 60 * 60 * 1000) return null;
    return at;
}
