/**
 * What the portal's completed list says about an order's OPMC PAT, applied to an order that is already stored.
 *
 * The completed feed repeats an order whenever its PAT state moves: rejected, corrected (back to COMPLETED / PAT_CORRECTED), passed
 * (PAT_OPMC_PASSED). An order that is already INSTALL_CLOSED keeps that status (the feed may not move a finished order), so the PAT
 * fields were never updated for it and it showed the old "PAT rejected" for good, although the portal had moved on.
 *
 * Pure, so the rules are testable; the sync writes what it returns. Used by the completed sync for every stored order the list repeats.
 */

export interface StoredPat {
    opmcPatStatus: string | null;
    opmcPatDate: Date | null;
    sltsPatStatus: string | null;
    hoPatStatus: string | null;
}

export interface PatFeedFields {
    opmcPatStatus?: 'PAT_PASSED' | 'PENDING';
    sltsPatStatus?: 'PAT_PASSED';
    opmcPatDate?: Date;
}

export function patFieldsFromCompletedFeed(feedStatus: string | null | undefined, feedDate: Date | null, stored: StoredPat): PatFeedFields {
    // The HQ approval is the last PAT stage: nothing the completed list says undoes it
    if (stored.hoPatStatus === 'PAT_PASSED') return {};
    const s = (feedStatus ?? '').toUpperCase().trim();
    const passed = s === 'PAT_OPMC_PASSED' || s.includes('PAT_PASSED') || s.includes('APPROVED');
    if (passed) {
        if (stored.opmcPatStatus === 'PAT_PASSED' && stored.sltsPatStatus === 'PAT_PASSED') return {};
        return { opmcPatStatus: 'PAT_PASSED', sltsPatStatus: 'PAT_PASSED', ...(feedDate ? { opmcPatDate: feedDate } : {}) };
    }
    // Back to COMPLETED / PAT_CORRECTED after an OPMC rejection: the contractor corrected it, the OPMC PAT is pending again.
    // Only when the portal's date is later than the rejection, so an old completion line cannot clear a newer rejection.
    const corrected = s === 'COMPLETED' || s === 'PAT_CORRECTED';
    if (corrected && stored.opmcPatStatus === 'PAT_REJECTED' && feedDate && (!stored.opmcPatDate || feedDate.getTime() > stored.opmcPatDate.getTime())) {
        return { opmcPatStatus: 'PENDING' };
    }
    return {};
}
