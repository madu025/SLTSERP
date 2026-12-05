/**
 * Column filters and column sort of the SOD list pages, applied to ALL matching orders before they are paged.
 * A column is filtered and sorted by what its cell shows.
 */
import { shownCompletedDate } from '@/lib/sod-dates';
import { getComputedSodStatus } from '@/lib/constants/sod-constants';
import { shownSodStatus } from '@/lib/sod-portal-status';

type DateValue = Date | string | null | undefined;

export interface SodViewRow {
    id: string;
    soNum?: string | null;
    status?: string | null;
    sltsStatus?: string | null;
    portalStatus?: string | null;
    hoPatStatus?: string | null;
    completedDate?: DateValue;
    installClosedAt?: DateValue;
    portalCompletedAt?: DateValue;
    returnedAt?: DateValue;
    statusDate?: DateValue;
    receivedDate?: DateValue;
    scheduledDate?: DateValue;
    createdAt?: DateValue;
    customerName?: string | null;
    voiceNumber?: string | null;
    ontSerialNumber?: string | null;
    orderType?: string | null;
    dp?: string | null;
    comments?: string | null;
    returnReason?: string | null;
    contractor?: { name: string } | null;
    team?: { name: string } | null;
}

/** Filters the database query itself applies; the rest are applied here. */
export const SOD_DB_COLUMN_FILTERS = ['sltsStatus', 'contractorId', 'teamId', 'voiceNumber', 'customerName', 'soNum', 'ontSerialNumber'];

const DATE_KEYS = ['completedDate', 'installClosedAt', 'receivedDate', 'scheduledDate', 'statusDate', 'createdAt'];
const TEXT_KEYS = ['soNum', 'customerName', 'voiceNumber', 'ontSerialNumber', 'orderType', 'dp', 'comments', 'returnReason', 'sltsStatus', 'status', 'teamId', 'contractorId'];

export const isSodSortKey = (key: string) => DATE_KEYS.includes(key) || TEXT_KEYS.includes(key);

function dateOf(row: SodViewRow, key: string, page: string): DateValue {
    if (key === 'installClosedAt') return row.installClosedAt ?? row.completedDate;
    if (key !== 'completedDate') return row[key as keyof SodViewRow] as DateValue;
    if (page === 'completed') return shownCompletedDate(row);
    if (page === 'install_closed') return row.installClosedAt ?? row.completedDate ?? row.statusDate;
    if (page === 'return' && row.sltsStatus === 'RETURN') return row.returnedAt ?? row.completedDate ?? row.statusDate;
    return row.completedDate;
}

function textOf(row: SodViewRow, key: string, page: string): string {
    if (key === 'status') return page === 'completed' ? shownSodStatus(row) : getComputedSodStatus(row);
    if (key === 'teamId') return row.team?.name ?? '';
    if (key === 'contractorId') return row.contractor?.name ?? '';
    return String(row[key as keyof SodViewRow] ?? '');
}

const colomboDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', day: '2-digit', month: '2-digit', year: 'numeric' });

export function matchesColumnFilters(row: SodViewRow, filters: Record<string, string>, page: string): boolean {
    return Object.entries(filters).every(([key, value]) => {
        if (!value || SOD_DB_COLUMN_FILTERS.includes(key) || !isSodSortKey(key)) return true;
        if (DATE_KEYS.includes(key)) {
            const at = dateOf(row, key, page);
            return !!at && colomboDay.format(new Date(at)).includes(value.trim());
        }
        // a status typed as INSTALL_CLOSED finds the label "Install closed"
        const plain = (text: string) => (key === 'status' ? text.replace(/_/g, ' ') : text).toLowerCase();
        return plain(textOf(row, key, page)).includes(plain(value));
    });
}

/** Orders without a value come last in both directions; ties keep a stable order by id. */
export function sortSodRows<T extends SodViewRow>(rows: T[], key: string, direction: 'asc' | 'desc', page: string): T[] {
    const isDate = DATE_KEYS.includes(key);
    const valueOf = (row: T): number | string | null => {
        if (isDate) {
            const at = dateOf(row, key, page);
            return at ? new Date(at).getTime() : null;
        }
        return textOf(row, key, page) || null;
    };
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const sign = direction === 'asc' ? 1 : -1;
    return rows
        .map((row) => ({ row, value: valueOf(row) }))
        .sort((a, b) => {
            if (a.value !== b.value) {
                if (a.value === null) return 1;
                if (b.value === null) return -1;
                const diff = typeof a.value === 'number' ? a.value - (b.value as number) : collator.compare(a.value, b.value as string);
                if (diff !== 0) return sign * diff;
            }
            return a.row.id.localeCompare(b.row.id);
        })
        .map((x) => x.row);
}
