/**
 * The SLT HQ reject list is a live list: an order leaves it when the contractor corrects the rejection. The
 * PAT monitor's "SLT REJECTED" tab must follow it, so rows that are no longer on the list are marked
 * PAT_CORRECTED after each sync (shown on their own tab until SLT HQ passes them).
 *
 * (The Pending SOD sweep uses the same rule: a short or empty portal answer never changes an order.)
 * The feed helper returns an empty list on any HTTP or network failure, so an empty or malformed answer is
 * never proof that nothing is rejected: acting on it would mark every row. Only a non-empty answer in which
 * every row carries an SO number is trusted.
 */
export function trustedRejectFeedSoNums(rows: ReadonlyArray<{ SO_NUM?: unknown }> | null | undefined): string[] | null {
    if (!rows || rows.length === 0) return null;
    const soNums = new Set<string>();
    for (const row of rows) {
        if (typeof row?.SO_NUM !== 'string' || !row.SO_NUM.trim()) return null;
        soNums.add(row.SO_NUM);
    }
    return [...soNums];
}
