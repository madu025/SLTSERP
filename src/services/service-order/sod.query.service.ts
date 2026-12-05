import { prisma } from '@/lib/prisma';
import { HO_PAT_PASSED, PAST_INSTALL_CLOSE } from '@/lib/sod-portal-status';
import { billedIn, installClosedIn } from '@/lib/billing-date';
import { Prisma, ServiceOrderStatus } from '@prisma/client';
import { GetServiceOrdersParams } from '@/types/service-order/sod-sync.types';
import { SOD_QUERY_COMPLETION_STATUSES, SOD_EXCLUDED_FROM_PENDING, SOD_PENDING_DEFAULT_STATUSES } from '@/lib/constants/sod-constants';
import { replacedOrderOf, replacingOrderOf } from '@/lib/sod-replacement';
import { isValidUuid } from '@/lib/uuid';
import { UUID } from '@/types/common';
import { SOD_PAT_OK, SOD_READY_STAGES } from '@/lib/sod-approval-rules';
import { isSodSortKey, matchesColumnFilters, sortSodRows, SOD_DB_COLUMN_FILTERS, SodViewRow } from '@/lib/sod-table-view';

interface ServiceOrderItemWithIptv {
    id: UUID;
    opmcId?: string | null;
    portalMissingSince?: Date | null;
    portalSearchStatus?: string | null;
    returnedAt?: Date | null;
    soNum: string;
    voiceNumber: string | null;
    orderType: string;
    serviceType: string;
    customerName: string;
    lea: string | null;
    status: string;
    statusDate: Date | null;
    sltsStatus: string;
    completedDate: Date | null;
    contractorId: UUID | null;
    contractor: { id: UUID; name: string } | null;
    teamId: UUID | null;
    team: { id: UUID; name: string; sltCode: string | null } | null;
    opmcPatStatus: string | null;
    opmcPatDate: Date | null;
    sltsPatStatus: string | null;
    sltsPatDate: Date | null;
    hoPatStatus: string | null;
    hoPatDate: Date | null;
    isInvoicable: boolean;
    invoiced: boolean;
    package: string | null;
    address: string | null;
    dp: string | null;
    iptv: string | null;
    ontSerialNumber: string | null;
    iptvSerials: { serialNumber: string }[];
    dpDetails: string | null;
    revenueAmount: Prisma.Decimal | null;
    contractorAmount: Prisma.Decimal | null;
    dropWireDistance: Prisma.Decimal | null;
    receivedDate: Date | null;
    woroTaskName: string | null;
    scheduledDate: Date | null;
    techContact: string | null;
    sales: string | null;
    comments: string | null;
    returnReason: string | null;
    createdAt: Date;
    _count: { commentsHistory: number; materialUsage?: number };
    materialUsage: { quantity: number; unitPrice: Prisma.Decimal; usageType: string; serialNumber: string | null; comment: string | null; item: { name: string; code: string; unit: string } }[];
    forensicAudit: { auditData: string | null; voiceTestStatus: string | null } | null;
}

export class SODQueryService {
    /**
     * Get all service orders with filtering and sorting
     */
    static async getServiceOrders(params: GetServiceOrdersParams) {
        const { rtomId: opmcId, filter, search, statusFilter, patFilter, matFilter, offlineOnly, missingOnly, check, columnFilters, page = 1, limit = 50, cursor, month, year } = params;

        // Offset-based fallback for backward compatibility
        const skip = cursor ? 1 : (page - 1) * limit;

        // Build where clause using an array of AND filters to avoid OR collisions
        const andFilters: Prisma.ServiceOrderWhereInput[] = [];
        
        let targetOpmcId: string | undefined = undefined;
        if (opmcId && opmcId !== 'ALL') {
            // Resolve whether opmcId is a UUID or RTOM code string (e.g. 'R-KX' / 'r-kx').
            // FIX: OPMC.id is a @db.Uuid column — passing a non-UUID string like
            // 'R-KX' to { id: opmcId } crashes Prisma with "Error creating UUID".
            // Only include the id match when opmcId is a valid UUID.
            const opmcOr: Prisma.OPMCWhereInput[] = [];
            if (isValidUuid(opmcId)) {
                opmcOr.push({ id: opmcId });
            }
            opmcOr.push({ rtom: { equals: opmcId, mode: 'insensitive' } });
            opmcOr.push({ name: { contains: opmcId, mode: 'insensitive' } });

            const matchedOpmc = await prisma.oPMC.findFirst({
                where: { OR: opmcOr },
                select: { id: true }
            });
            targetOpmcId = matchedOpmc ? matchedOpmc.id : undefined;
        }

        // Apply accessibleOpmcs boundary if provided (User is not global admin)
        if (params.accessibleOpmcs && params.accessibleOpmcs.length > 0) {
            if (targetOpmcId) {
                // If filtering by specific RTOM, ensure it's in their accessible list
                if (!params.accessibleOpmcs.includes(targetOpmcId)) {
                    // Force an empty result if trying to access unauthorized OPMC.
                    // Must be a VALID UUID literal — non-UUID strings crash the
                    // query engine with "Error creating UUID".
                    andFilters.push({ opmcId: '00000000-0000-0000-0000-000000000000' });
                } else {
                    andFilters.push({ opmcId: targetOpmcId });
                }
            } else {
                // Limit ALL view to only accessible OPMCs
                andFilters.push({ opmcId: { in: params.accessibleOpmcs } });
            }
        } else if (params.accessibleOpmcs) {
            // FIX [F1]: Non-admin user with ZERO accessible OPMCs.
            // Empty array means "no regional access granted" — must return empty
            // results, NOT all data. This prevents RBAC bypass when a user has
            // a non-admin role but no OPMC assignments.
            andFilters.push({ opmcId: '00000000-0000-0000-0000-000000000000' });
        } else if (targetOpmcId) {
            // Admin user (accessibleOpmcs undefined) filtering by specific OPMC
            andFilters.push({ opmcId: targetOpmcId });
        }

        // Date Filtering
        if (year) {
            // "All months" is the whole year
            const startDate = new Date(year, month ? month - 1 : 0, 1);
            const nextMonth = new Date(year, month ?? 12, 1);

            if (patFilter === 'READY') {
                andFilters.push({
                    hoPatDate: { gte: startDate, lt: nextMonth },
                    isInvoicable: true
                });
            } else if (filter === 'completed') {
                // Domain rule (owner, 4 Dec 2026): a completed order belongs to the month of its install close (the billing date).
                // statusDate/updatedAt fallbacks pulled rows whose completion month
                // was unknown into the wrong page — removed.
                // Rows with completedDate = null are enriched by completed-sod-sync
                // (portal CON_STATUS_DATE) and appear once a true date exists.
                andFilters.push(billedIn({ gte: startDate, lt: nextMonth }));
            } else if (filter === 'return' || filter === 'disappeared') {
                // A return belongs to the month it really happened (returnedAt). completedDate is cleared and statusDate is the
                // portal's last-touch date for a RETURN, so they only serve rows that have no returnedAt.
                andFilters.push({
                    OR: [
                        ...(filter === 'return' ? [{ returnedAt: { gte: startDate, lt: nextMonth } }] : []),
                        {
                            AND: [
                                ...(filter === 'return' ? [{ returnedAt: null }] : []),
                                { completedDate: { gte: startDate, lt: nextMonth } }
                            ]
                        },
                        {
                            AND: [
                                ...(filter === 'return' ? [{ returnedAt: null }] : []),
                                { completedDate: null },
                                { statusDate: { gte: startDate, lt: nextMonth } }
                            ]
                        }
                    ]
                });
            } else if (filter === 'install_closed') {
                andFilters.push(installClosedIn({ gte: startDate, lt: nextMonth }));
            } else {
                andFilters.push({ createdAt: { gte: startDate, lt: nextMonth } });
            }
        }

        // ── Summary metrics scope (BEFORE status/column/mat filters) ──────
        // Summary cards show the FULL picture for the selected RTOM + date range.
        // Table-level filters (statusFilter, columnFilters, matFilter, search)
        // only affect the paginated item list, not the summary metrics.
        // Explicit invoice-candidate filtering must be server-side. Billing
        // screens must not receive a broad pending/completed result set and
        // rely on the browser to hide non-invoiceable rows.
        if (params.isInvoicable !== undefined) {
            andFilters.push({ isInvoicable: params.isInvoicable });
        }

        const summaryWhereClause: Prisma.ServiceOrderWhereInput = {
            AND: [...andFilters]
        };

        // Status Filtering (using centralized constants from sod-constants.ts)
        const completionStatuses = SOD_QUERY_COMPLETION_STATUSES as unknown as ServiceOrderStatus[];
        const excludedSltsStatuses = SOD_EXCLUDED_FROM_PENDING as unknown as ServiceOrderStatus[];

        const scopeStart = andFilters.length;
        if (filter === 'pending') {
            if (statusFilter === 'RETURN') {
                andFilters.push({ sltsStatus: ServiceOrderStatus.RETURN });
            } else {
                andFilters.push({
                    sltsStatus: { notIn: excludedSltsStatuses },
                    status: { notIn: completionStatuses }
                });
            }
        } else if (filter === 'install_closed') {
            // orders the portal has moved on, or whose HO PAT has passed, are on the Completed page; the ERP status itself is not changed
            andFilters.push({ OR: [{ portalStatus: null }, { portalStatus: { notIn: [...PAST_INSTALL_CLOSE] } }] });
            andFilters.push({ OR: [{ hoPatStatus: null }, { hoPatStatus: { notIn: [...HO_PAT_PASSED] } }] });
            andFilters.push({
                OR: [
                    { status: ServiceOrderStatus.INSTALL_CLOSED },
                    { sltsStatus: ServiceOrderStatus.INSTALL_CLOSED }
                ],
                // DISAPPEARED (portal connection lost before completion) must never surface here
                sltsStatus: { notIn: [ServiceOrderStatus.RETURN, ServiceOrderStatus.DISAPPEARED] },
                // Also exclude if status field is DISAPPEARED (stale value from sync issues)
                status: { notIn: [ServiceOrderStatus.DISAPPEARED] }
            });
        } else if (filter === 'completed') {
            andFilters.push({
                OR: [
                    { sltsStatus: { in: [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.INSTALL_CLOSED] } },
                    { status: { in: [ServiceOrderStatus.COMPLETED, ServiceOrderStatus.INSTALL_CLOSED, ServiceOrderStatus.PAT_OPMC_PASSED, ServiceOrderStatus.PAT_CORRECTED] } }
                ],
                NOT: [
                    { status: ServiceOrderStatus.PROV_CLOSED },
                    { sltsStatus: ServiceOrderStatus.PROV_CLOSED },
                    { sltsStatus: ServiceOrderStatus.RETURN },
                    { sltsStatus: ServiceOrderStatus.DISAPPEARED },
                    { status: ServiceOrderStatus.DISAPPEARED }
                ]
            });
        } else if (filter === 'disappeared') {
            andFilters.push({
                sltsStatus: ServiceOrderStatus.DISAPPEARED
            });
        } else if (filter === 'return') {
            andFilters.push({
                sltsStatus: ServiceOrderStatus.RETURN,
                NOT: [
                    { opmcPatStatus: 'REJECTED' },
                    { hoPatStatus: 'REJECTED' },
                    { sltsPatStatus: 'REJECTED' }
                ]
            });
        }

        // The page's own scope (which statuses belong on this page), without the user's filters. Every summary card counts
        // inside it, so a card never counts orders the list would not show (completed or returned orders on Pending, etc.).
        // Pending's default view lists only the open statuses, so the cards count only those too (an order whose status is
        // PAT_REJECTED or RETURN is not on this list, whatever its portal note says)
        const pendingDefaultStatus: Prisma.ServiceOrderWhereInput = { status: { in: (SOD_PENDING_DEFAULT_STATUSES as unknown as ServiceOrderStatus[]).filter((x) => x !== ServiceOrderStatus.DISAPPEARED) } };
        const pageScope: Prisma.ServiceOrderWhereInput[] = filter === 'pending' && statusFilter === 'RETURN'
            ? [{ sltsStatus: { notIn: excludedSltsStatuses }, status: { notIn: completionStatuses } }]
            : [...andFilters.slice(scopeStart), ...(filter === 'pending' && statusFilter === 'DEFAULT' ? [pendingDefaultStatus] : [])];
        const summaryScopedWhere: Prisma.ServiceOrderWhereInput = { AND: [...(summaryWhereClause.AND as Prisma.ServiceOrderWhereInput[]), ...pageScope] };

        if (offlineOnly) andFilters.push({ isOfflineWorkOrder: true });
        if (missingOnly) andFilters.push({ portalMissingSince: { not: null } });

        // The check on finished orders: what still waits for it, what has no contractor, what is ready
        if (check === 'waiting') {
            andFilters.push({ contractorId: { not: null }, invoiced: false, OR: [{ sodApprovalStage: null }, { sodApprovalStage: { notIn: [...SOD_READY_STAGES] } }], AND: [SOD_PAT_OK] });
        } else if (check === 'nocontractor') {
            andFilters.push({ contractorId: null });
        } else if (check === 'ready') {
            andFilters.push({ sodApprovalStage: { in: [...SOD_READY_STAGES] } });
        }

        if (statusFilter && statusFilter !== 'ALL' && statusFilter !== 'DEFAULT') {
            if (statusFilter === 'OFFLINE') {
                andFilters.push({ isOfflineWorkOrder: true });
            } else if (statusFilter === 'DISAPPEARED') {
                andFilters.push({ sltsStatus: ServiceOrderStatus.DISAPPEARED });
            } else if (['PENDING', 'INPROGRESS', 'ASSIGNED', 'PROV_CLOSED'].includes(statusFilter)) {
                // The status shown on the row and counted by the summary cards is the portal status (sltsStatus), not the work status
                andFilters.push({ sltsStatus: statusFilter as ServiceOrderStatus });
                // on Pending the same open-status rule as the default view applies, so the three choices add up to Total Pending
                if (filter === 'pending') andFilters.push({ status: { in: (SOD_PENDING_DEFAULT_STATUSES as unknown as ServiceOrderStatus[]).filter((x) => x !== ServiceOrderStatus.DISAPPEARED) } });
            } else {
                andFilters.push({ status: statusFilter as ServiceOrderStatus });
            }
        } else if (statusFilter === 'DEFAULT' && filter === 'pending') {
            // DISAPPEARED is set by a person and lives on the Disappeared page; the Pending list keeps the others
            andFilters.push({ status: { in: (SOD_PENDING_DEFAULT_STATUSES as unknown as ServiceOrderStatus[]).filter((x) => x !== ServiceOrderStatus.DISAPPEARED) } });
        }

        if (patFilter && patFilter !== 'ALL') {
            if (patFilter === 'READY') {
                andFilters.push({ isInvoicable: true });
            } else if (patFilter === 'OPMC_REJECTED') {
                andFilters.push({ opmcPatStatus: { in: ['REJECTED', 'PAT_REJECTED'] } });
            } else if (patFilter === 'HO_REJECTED') {
                andFilters.push({ hoPatStatus: { in: ['REJECTED', 'PAT_REJECTED'] } });
            } else if (patFilter === 'HO_PASS' || patFilter === 'PAT_PASSED') {
                andFilters.push({ hoPatStatus: 'PAT_PASSED' });
            } else if (patFilter === 'SLTS_PASS') {
                andFilters.push({ sltsPatStatus: 'PAT_PASSED' });
            } else if (patFilter === 'PENDING') {
                andFilters.push({ isInvoicable: false, hoPatStatus: 'PENDING' });
            }
        }

        // Portal material (read from the SLT portal): finished orders that still need a sync, a pass or a second look
        if (matFilter === 'PM_NONE') {
            andFilters.push({ OR: [{ portalMaterial: { is: null } }, { portalMaterial: { is: { fetchedAt: null } } }] });
        } else if (matFilter === 'PM_UNVERIFIED') {
            andFilters.push({ portalMaterial: { is: { fetchedAt: { not: null }, verifiedAt: null } } });
        } else if (matFilter === 'PM_CHANGED') {
            andFilters.push({ portalMaterial: { is: { changedAfterVerify: true } } });
        } else if (matFilter && matFilter !== 'ALL') {
            const isMatPending = matFilter === 'PENDING';
            if (isMatPending) {
                andFilters.push({ comments: { not: { contains: '[MATERIAL_COMPLETED]' } } });
            } else {
                andFilters.push({ comments: { contains: '[MATERIAL_COMPLETED]' } });
            }
        }

        // Column Filters (server-side)
        if (columnFilters && Object.keys(columnFilters).length > 0) {
            for (const [key, value] of Object.entries(columnFilters)) {
                if (!value) continue;
                switch (key) {
                    case 'sltsStatus':
                        // Skip if statusFilter already handles this
                        if (!statusFilter || statusFilter === 'ALL' || statusFilter === 'DEFAULT') {
                            andFilters.push({ sltsStatus: value as import("@prisma/client").ServiceOrderStatus });
                        }
                        break;
                    case 'contractorId':
                        andFilters.push({ contractorId: value });
                        break;
                    case 'teamId':
                        andFilters.push({ teamId: value });
                        break;
                    case 'voiceNumber':
                        andFilters.push({ voiceNumber: { contains: value, mode: 'insensitive' } });
                        break;
                    case 'customerName':
                        andFilters.push({
                            OR: [
                                { customerName: { contains: value, mode: 'insensitive' } },
                                { address: { contains: value, mode: 'insensitive' } }
                            ]
                        });
                        break;
                    case 'soNum':
                        andFilters.push({ soNum: { contains: value, mode: 'insensitive' } });
                        break;
                    case 'ontSerialNumber':
                        andFilters.push({ ontSerialNumber: { contains: value, mode: 'insensitive' } });
                        break;
                }
            }
        }

        // Add the search term filter ONLY to the main list items and total count query
        if (search) {
            andFilters.push({
                OR: [
                    { soNum: { contains: search, mode: 'insensitive' } },
                    { customerName: { contains: search, mode: 'insensitive' } },
                    { voiceNumber: { contains: search, mode: 'insensitive' } }
                ]
            });
        }

        const whereClause: Prisma.ServiceOrderWhereInput = {
            AND: andFilters
        };

        // Sort order
        let primaryOrderBy: Prisma.ServiceOrderOrderByWithRelationInput = { createdAt: 'desc' };
        if (filter === 'completed' || filter === 'install_closed') {
            primaryOrderBy = { completedDate: 'desc' };
        } else if (filter === 'return') {
            primaryOrderBy = { returnedAt: { sort: 'desc', nulls: 'last' } };
        } else if (filter === 'disappeared') {
            primaryOrderBy = { completedDate: 'desc' };
        }

        const orderBy: Prisma.ServiceOrderOrderByWithRelationInput[] = [primaryOrderBy, { id: 'desc' }];

        // A column sort, or a filter on a column the database cannot match as shown, is worked out over ALL matching
        // orders; only then is the page cut. Sorting one loaded page reordered those 50 rows and left the rest unsorted.
        const sortKey = params.sortKey && isSodSortKey(params.sortKey) ? params.sortKey : null;
        const viewFilters = Object.fromEntries(Object.entries(columnFilters ?? {}).filter(([k, v]) => v && isSodSortKey(k) && !SOD_DB_COLUMN_FILTERS.includes(k)));
        // newest first by creation is what the database already does
        const sortInView = !!sortKey && !(sortKey === 'createdAt' && params.sortDir !== 'asc');
        let viewIds: string[] | null = null;
        let viewTotal = 0;
        if (!cursor && (sortInView || Object.keys(viewFilters).length > 0)) {
            const light = await (prisma.serviceOrder as unknown as { findMany: (args: unknown) => Promise<SodViewRow[]> }).findMany({
                where: whereClause,
                select: {
                    id: true, soNum: true, status: true, sltsStatus: true, portalStatus: true, hoPatStatus: true, completedDate: true, installClosedAt: true,
                    portalCompletedAt: true, returnedAt: true, statusDate: true, receivedDate: true, scheduledDate: true,
                    createdAt: true, customerName: true, voiceNumber: true, ontSerialNumber: true, orderType: true, dp: true,
                    comments: true, returnReason: true,
                    contractor: { select: { name: true } },
                    team: { select: { name: true } },
                },
                orderBy,
            });
            const kept = light.filter((row) => matchesColumnFilters(row, viewFilters, filter ?? 'pending'));
            const sorted = sortKey ? sortSodRows(kept, sortKey, params.sortDir ?? 'desc', filter ?? 'pending') : kept;
            viewTotal = sorted.length;
            viewIds = sorted.slice((page - 1) * limit, page * limit).map((row) => row.id);
        }

        // Run queries (using optimized summaryWhereClause for metrics queries)
        const [dbTotal, pageItems, statusGroups, contractorCount, appointmentCount, opmcGroups, hoGroups, sltGroups, returnCount, missingCount, pendingExclMissing] = await Promise.all([
            prisma.serviceOrder.count({ where: whereClause }),
            (prisma.serviceOrder as unknown as { findMany: (args: unknown) => Promise<ServiceOrderItemWithIptv[]> }).findMany({
                where: viewIds ? { id: { in: viewIds } } : whereClause,
                select: {
                    portalStatus: true,
                    portalStatusAt: true,
                    id: true,
                    soNum: true,
                    voiceNumber: true,
                    orderType: true,
                    serviceType: true,
                    customerName: true,
                    lea: true,
                    status: true,
                    statusDate: true,
                    sltsStatus: true,
                    completedDate: true,
                    installClosedAt: true,
                    opmcId: true,
                    contractorId: true,
                    contractor: { select: { id: true, name: true } },
                    teamId: true,
                    team: { select: { id: true, name: true, sltCode: true } },
                    opmcPatStatus: true,
                    opmcPatDate: true,
                    sltsPatStatus: true,
                    sltsPatDate: true,
                    hoPatStatus: true,
                    hoPatDate: true,
                    isInvoicable: true,
                    invoiced: true,
                    package: true,
                    address: true,
                    dp: true,
                    iptv: true,
                    ontSerialNumber: true,
                    iptvSerials: { select: { serialNumber: true } },
                    dpDetails: true,
                    revenueAmount: true,
                    contractorAmount: true,
                    dropWireDistance: true,
                    receivedDate: true,
                    woroTaskName: true,
                    scheduledDate: true,
                    scheduledTime: true,
                    techContact: true,
                    sales: true,
                    comments: true,
                    completionMode: true,
                    // Where the order came from: entered by hand, or completed offline (the list shows a mark for each)
                    isManualEntry: true,
                    sodApprovalStage: true,
                    photosCheckedAt: true,
                    contractorVerifiedAt: true,
                    sodReturnNote: true,
                    isOfflineWorkOrder: true,
                    offlineReference: true,
                    portalMissingSince: true,
                    portalSearchStatus: true,
                    returnedAt: true,
                    portalCompletedAt: true,
                    portalMaterial: {
                        select: { fetchedAt: true, items: true, lastError: true, readAsCompleted: true, verifiedAt: true, changedAfterVerify: true }
                    },
                    directTeam: true,
                    returnReason: true,
                    createdAt: true,
                    _count: {
                        select: { commentsHistory: true, materialUsage: true }
                    },
                    materialUsage: {
                        select: {
                            id: true,
                            itemId: true,
                            quantity: true,
                            unitPrice: true,
                            costPrice: true,
                            usageType: true,
                            serialNumber: true,
                            comment: true,
                            item: { select: { id: true, name: true, code: true, unit: true } }
                        }
                    },
                    forensicAudit: {
                        select: {
                            auditData: true,
                            voiceTestStatus: true
                        }
                    }
                },
                orderBy,
                skip: viewIds ? 0 : skip,
                take: limit,
                cursor: cursor ? { id: cursor } : undefined,
            }),
            prisma.serviceOrder.groupBy({
                by: ['sltsStatus'],
                where: summaryScopedWhere,
                _count: true
            }),
            prisma.serviceOrder.count({
                where: {
                    ...summaryScopedWhere,
                    contractorId: { not: null }
                }
            }),
            prisma.serviceOrder.count({
                where: {
                    ...summaryScopedWhere,
                    scheduledDate: { not: null }
                }
            }),
            prisma.serviceOrder.groupBy({ by: ['opmcPatStatus'], where: summaryScopedWhere, _count: true }),
            prisma.serviceOrder.groupBy({ by: ['hoPatStatus'], where: summaryScopedWhere, _count: true }),
            prisma.serviceOrder.groupBy({ by: ['sltsPatStatus'], where: summaryScopedWhere, _count: true }),
            prisma.serviceOrder.count({
                // FIX: raw opmcId can be the "ALL" sentinel — reuse the resolved
                // OPMC scope (targetOpmcId / accessibleOpmcs) instead of passing
                // the literal string into the UUID column.
                // Also: non-admin with 0 OPMCs must return 0 (nil-UUID guard).
                where: {
                    ...(targetOpmcId
                        ? { opmcId: targetOpmcId }
                        : params.accessibleOpmcs && params.accessibleOpmcs.length > 0
                            ? { opmcId: { in: params.accessibleOpmcs } }
                            : params.accessibleOpmcs !== undefined
                                ? { opmcId: '00000000-0000-0000-0000-000000000000' }
                                : {}),
                    sltsStatus: 'RETURN',
                    // on the Return page the card counts the same orders as the list (its month window and PAT rule)
                    ...(filter === 'return' ? { AND: [...(summaryWhereClause.AND as Prisma.ServiceOrderWhereInput[]), ...andFilters.slice(scopeStart)] } : {})
                }
            }),
            prisma.serviceOrder.count({
                // Missing = DISAPPEARED: query independently with OPMC scope only
                // (not summaryWhereClause which includes statusFilter that may exclude DISAPPEARED)
                where: {
                    ...(targetOpmcId
                        ? { opmcId: targetOpmcId }
                        : params.accessibleOpmcs && params.accessibleOpmcs.length > 0
                            ? { opmcId: { in: params.accessibleOpmcs } }
                            : params.accessibleOpmcs !== undefined
                                ? { opmcId: '00000000-0000-0000-0000-000000000000' }
                                : {}),
                    // same month window as the list, so the card matches what the "Not on portal list" button shows
                    ...(filter === 'pending' && month && year ? { createdAt: { gte: new Date(year, month - 1, 1), lt: new Date(year, month, 1) } } : {}),
                    ...(filter === 'pending'
                        // Pending list: the open orders noted as off the portal worklist (their status is unchanged)
                        ? { portalMissingSince: { not: null }, sltsStatus: { notIn: [...excludedSltsStatuses, ServiceOrderStatus.DISAPPEARED] }, status: { notIn: completionStatuses }, ...(statusFilter === 'DEFAULT' ? pendingDefaultStatus : {}) }
                        : { sltsStatus: ServiceOrderStatus.DISAPPEARED })
                }
            }),
            // "Total Pending" on the Pending SOD page leaves out the orders that vanished from the portal (they are counted
            // under Missing). The list and its page count still include them; only this headline figure drops them.
            filter === 'pending'
                ? prisma.serviceOrder.count({ where: { AND: [...andFilters, { sltsStatus: { not: ServiceOrderStatus.DISAPPEARED } }] } })
                : Promise.resolve(null)
        ]);

        const total = viewIds ? viewTotal : dbTotal;
        const position = new Map((viewIds ?? []).map((id, i) => [id, i]));
        const items = viewIds ? [...pageItems].sort((a, b) => position.get(a.id as string)! - position.get(b.id as string)!) : pageItems;

        // Pending / Disappeared lists: say when an order's SO number was replaced by a new one for the same connection
        const replacedBy = new Map<string, { soNum: string; sltsStatus: string }>();
        const replaces = new Map<string, string>();
        if ((filter === 'pending' || filter === 'disappeared') && items.length > 0) {
            const voices = [...new Set(items.map((i) => i.voiceNumber).filter((v): v is string => !!v))];
            if (voices.length > 0) {
                const sibs = await prisma.serviceOrder.findMany({
                    where: { voiceNumber: { in: voices }, opmcId: { in: [...new Set(items.map((i) => i.opmcId).filter((v): v is string => !!v))] } },
                    select: { soNum: true, voiceNumber: true, opmcId: true, customerName: true, sltsStatus: true, createdAt: true },
                });
                const refOf = (o: { soNum: string | null; opmcId: string | null; voiceNumber: string | null; customerName: string | null; sltsStatus: string; createdAt: Date }) => ({ soNum: o.soNum as string, opmcId: o.opmcId, voiceNumber: o.voiceNumber, customerName: o.customerName, sltsStatus: o.sltsStatus as string, createdAt: o.createdAt });
                const all = sibs.map(refOf);
                const disappearedOnly = all.filter((r) => r.sltsStatus === 'DISAPPEARED');
                for (const item of items) {
                    if (!item.soNum || !item.voiceNumber) continue;
                    const me = refOf(item as never);
                    if (item.sltsStatus === 'DISAPPEARED' || item.portalMissingSince) {
                        const next = replacingOrderOf(me, all);
                        if (next) replacedBy.set(item.soNum, { soNum: next.soNum, sltsStatus: next.sltsStatus });
                    }
                    const before = replacedOrderOf(me, disappearedOnly);
                    if (before) replaces.set(item.soNum, before.soNum);
                }
            }
        }

        const itemsWithLogs = items.map(item => ({
            ...item,
            // The Return Date column reads completedDate: for a return it shows the real return moment (completedDate is cleared for a
            // RETURN by the status writer, so most returns had none).
            ...(filter === 'return' && item.sltsStatus === 'RETURN' ? { completedDate: item.returnedAt ?? item.completedDate ?? item.statusDate } : {}),
            materialLines: item._count?.materialUsage ?? 0,
            replacedBy: item.soNum ? replacedBy.get(item.soNum) ?? null : null,
            replaces: item.soNum ? replaces.get(item.soNum) ?? null : null,
        }));

        return {
            items: itemsWithLogs,
            meta: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
                nextCursor: items.length === limit ? items[items.length - 1].id : undefined
            },
            summary: {
                totalSod: (Object.keys(viewFilters).length === 0 ? pendingExclMissing : null) ?? total,
                contractorAssigned: contractorCount,
                appointments: appointmentCount,
                missingCount,
                statusBreakdown: statusGroups.reduce((acc, curr) => {
                    acc[curr.sltsStatus] = curr._count;
                    return acc;
                }, {} as Record<string, number>),
                totalReturns: returnCount as number,
                patBreakdown: {
                    opmc: (opmcGroups || []).reduce((acc: Record<string, number>, curr: { opmcPatStatus: string | null; _count: number }) => { 
                        acc[curr.opmcPatStatus || 'PENDING'] = curr._count; 
                        return acc; 
                    }, {} as Record<string, number>),
                    ho: (hoGroups || []).reduce((acc: Record<string, number>, curr: { hoPatStatus: string | null; _count: number }) => { 
                        acc[curr.hoPatStatus || 'PENDING'] = curr._count; 
                        return acc; 
                    }, {} as Record<string, number>),
                    slt: (sltGroups || []).reduce((acc: Record<string, number>, curr: { sltsPatStatus: string | null; _count: number }) => { 
                        acc[curr.sltsPatStatus || 'PENDING'] = curr._count; 
                        return acc; 
                    }, {} as Record<string, number>),
                }
            }
        };
    }

    /**
     * Get unique service order by soNum with full details
     */
    static async getServiceOrderBySoNum(soNum: string) {
        const order = await prisma.serviceOrder.findUnique({
            where: { soNum },
            include: {
                contractor: { select: { name: true } },
                team: { select: { name: true, sltCode: true } },
                erectedPoles: { select: { poleType: true, poleNumber: true } },
                materialUsage: {
                    select: {
                        id: true,
                        itemId: true,
                        quantity: true,
                        unitPrice: true,
                        usageType: true,
                        serialNumber: true,
                        item: { select: { id: true, name: true, code: true, unit: true } }
                    }
                },
                forensicAudit: {
                    select: {
                        auditData: true,
                        voiceTestStatus: true
                    }
                },
                statusHistory: {
                    orderBy: { statusDate: 'desc' },
                    select: {
                        id: true,
                        status: true,
                        statusDate: true,
                        createdAt: true
                    }
                },
                restoreRequests: {
                    orderBy: { createdAt: 'desc' },
                    select: {
                        id: true,
                        reason: true,
                        status: true,
                        createdAt: true
                    }
                },
                commentsHistory: {
                    orderBy: { createdAt: 'desc' },
                    select: {
                        id: true,
                        comment: true,
                        createdAt: true,
                        author: { select: { name: true } }
                    }
                },
                delayReasons: {
                    orderBy: { createdAt: 'desc' },
                    select: {
                        id: true,
                        reason: true,
                        createdAt: true
                    }
                }
            }
        });

        if (order) return order;

        // Fallback: Check if it exists in PAT Statuses
        const patStatus = await prisma.sLTPATStatus.findUnique({
            where: { soNum }
        });

        if (patStatus) {
            // Retrieve comments from raw scraper payload if present
            const rawExt = await prisma.extensionRawData.findFirst({
                where: { soNum },
                orderBy: { createdAt: 'desc' }
            });
            const scraped = rawExt?.scrapedData as Record<string, unknown> | null;
            const commentsList = ((scraped?.commentsList || []) as unknown) as { date?: string; user?: string; comment?: string }[];

            return {
                id: patStatus.id,
                soNum: patStatus.soNum,
                rtom: patStatus.rtom,
                lea: patStatus.lea,
                voiceNumber: patStatus.voiceNumber,
                serviceType: patStatus.sType,
                orderType: patStatus.orderType,
                status: patStatus.status,
                statusDate: patStatus.statusDate,
                sltsStatus: 'NOT_IN_SYSTEM',
                package: patStatus.package,
                contractorId: null,
                contractor: null,
                team: null,
                materialUsage: [],
                forensicAudit: null,
                statusHistory: [],
                restoreRequests: [],
                commentsHistory: commentsList.map((c, idx) => ({
                    id: `scraped-${idx}`,
                    comment: c.comment || '',
                    createdAt: c.date ? new Date(c.date) : new Date(),
                    author: { name: c.user || 'Portal User' }
                })),
                createdAt: patStatus.updatedAt,
                updatedAt: patStatus.updatedAt
            } as unknown as import('@prisma/client').ServiceOrder;
        }

        return null;
    }

    /**
     * Get PAT results with filtering and pagination, enriched with internal service order info
     */
    static async getPatResults(params: {
        page?: number;
        limit?: number;
        search?: string;
        status?: string;
        rtom?: string;
        region?: string;
        startDate?: string;
        endDate?: string;
        accessibleRtoms?: string[];
    }) {
        const { page = 1, limit = 20, search = '', status = 'ALL', rtom = 'ALL', region = 'ALL', startDate, endDate, accessibleRtoms } = params;
        const skip = (page - 1) * limit;

        const where: Prisma.SLTPATStatusWhereInput = {};

        if (search) {
            where.soNum = { contains: search, mode: 'insensitive' };
        }

        // Tri-state OPMC isolation applied via the caller's accessible RTOMs:
        // undefined = admin/global; [] (or out-of-scope request) = deny all.
        if (rtom !== 'ALL') {
            where.rtom = (accessibleRtoms && !accessibleRtoms.includes(rtom))
                ? { in: [] }
                : rtom;
        } else if (region !== 'ALL') {
            const regionOpmcs = await prisma.oPMC.findMany({
                where: { region },
                select: { rtom: true }
            });
            let regionRtoms = regionOpmcs.map(o => o.rtom);
            if (accessibleRtoms) {
                regionRtoms = regionRtoms.filter(r => accessibleRtoms.includes(r));
            }
            where.rtom = { in: regionRtoms };
        } else if (accessibleRtoms) {
            where.rtom = { in: accessibleRtoms };
        }

        if (startDate && endDate) {
            where.statusDate = {
                gte: new Date(startDate),
                lte: new Date(endDate)
            };
        }

        if (status === 'ACCEPTED') {
            where.status = 'PAT_PASSED';
            where.source = 'HO_APPROVED';
        } else if (status === 'REJECTED') {
            where.status = { in: ['PAT_REJECTED', 'REJECTED'] };
            where.source = 'HO_REJECTED';
        } else if (status === 'CORRECTED') {
            // rejected (by the OPMC or by SLT HQ), no longer on the portal's reject list, not yet passed
            where.status = 'PAT_CORRECTED';
        } else if (status === 'OPMC_REJECTED') {
            where.status = { in: ['OPMC_REJECTED', 'REJECTED', 'PAT_OPMC_REJECTED'] };
            where.source = { in: ['SYNC', 'OPMC_REJECTED'] };
        } else if (status !== 'ALL') {
            where.source = status;
        }

        const [results, total, rtoms] = await Promise.all([
            prisma.sLTPATStatus.findMany({
                where,
                skip,
                take: limit,
                orderBy: { statusDate: 'desc' },
            }),
            prisma.sLTPATStatus.count({
                where
            }),
            prisma.oPMC.findMany({ select: { rtom: true }, orderBy: { rtom: 'asc' } })
        ]);

        // Enrich results with ServiceOrder internal info
        const soNums = results.map(r => r.soNum);
        const internalOrders = await prisma.serviceOrder.findMany({
            where: { soNum: { in: soNums } },
            select: {
                soNum: true,
                sltsStatus: true,
                sltsPatStatus: true,
                isInvoicable: true
            }
        });

        const internalOrderMap = new Map(internalOrders.map(io => [io.soNum, io]));

        const orders = results.map(r => {
            const internal = internalOrderMap.get(r.soNum);

            return {
                id: r.id,
                soNum: r.soNum,
                rtom: r.rtom,
                lea: r.lea,
                voiceNumber: r.voiceNumber,
                sType: r.sType,
                orderType: r.orderType,
                task: r.task,
                package: r.package,
                conName: r.conName,
                patUser: r.patUser,
                status: r.status,
                statusDate: r.statusDate,
                // when the sync noticed the order had left the reject list (PAT CORRECTED tab)
                correctedSeenAt: r.status === 'PAT_CORRECTED' ? r.updatedAt : null,
                source: r.source,
                hasDuplicate: (r as unknown as { hasDuplicate: boolean }).hasDuplicate,
                // Internal metadata
                sltsStatus: internal?.sltsStatus || 'NOT_IN_SYSTEM',
                sltsPatStatus: internal?.sltsPatStatus || 'PENDING',
                isInvoicable: internal?.isInvoicable || false
            };
        });

        // Fetch all OPMCs for region mapping
        const allOpmcs = await prisma.oPMC.findMany({
            select: { rtom: true, region: true },
            orderBy: { rtom: 'asc' }
        });
        const rtomRegionMap: Record<string, string> = {};
        const availableRegionsSet = new Set<string>();
        allOpmcs.forEach(o => {
            rtomRegionMap[o.rtom] = o.region;
            availableRegionsSet.add(o.region);
        });
        const availableRegions = Array.from(availableRegionsSet).sort();

        return {
            orders,
            total,
            totalPages: Math.ceil(total / limit),
            rtoms: rtoms.map(r => r.rtom),
            availableRegions,
            rtomRegionMap
        };
    }

    /**
     * Get OSP FTTH items for manual mapping
     */
    static async getOspFtthItems() {
        return await prisma.inventoryItem.findMany({
            where: {
                isOspFtth: true
            },
            select: {
                id: true,
                code: true,
                name: true,
                source: true,
                commonName: true,
                importAliases: true
            },
            orderBy: {
                name: 'asc'
            }
        });
    }

    /**
     * Get assigned service orders for a contractor with search, filter, and pagination
     */
    static async getContractorAssignedSODs(params: {
        contractorId: string;
        search?: string;
        sltsStatus?: string;
        teamId?: string;
        page?: number;
        limit?: number;
    }) {
        const { contractorId, search, sltsStatus, teamId, page = 1, limit = 50 } = params;
        const skip = (page - 1) * limit;

        const contractorTeams = await prisma.contractorTeam.findMany({
            where: { contractorId },
            select: { id: true, name: true, sltCode: true }
        });

        const teamIds = contractorTeams.map(t => t.id);
        const teamCodes = contractorTeams.map(t => t.name);

        const baseWhere: Prisma.ServiceOrderWhereInput = {
            OR: [
                { contractorId },
                { teamId: { in: teamIds } },
                { directTeam: { in: teamCodes } },
                { woroTaskName: { in: teamCodes } }
            ]
        };

        const andConditions: Prisma.ServiceOrderWhereInput[] = [baseWhere];

        if (teamId && teamId !== 'ALL') {
            andConditions.push({
                OR: [
                    { teamId: teamId },
                    { team: { id: teamId } },
                    { directTeam: { in: contractorTeams.filter(t => t.id === teamId).map(t => t.name) } }
                ]
            });
        }

        if (sltsStatus && sltsStatus !== 'ALL') {
            if (sltsStatus === 'INSTALL_CLOSED') {
                andConditions.push({
                    OR: [
                        { sltsStatus: 'INSTALL_CLOSED' },
                        { status: 'INSTALL_CLOSED' }
                    ]
                });
            } else if (sltsStatus === 'COMPLETED') {
                andConditions.push({
                    OR: [
                        { sltsStatus: 'COMPLETED' },
                        { status: { in: ['COMPLETED', 'PAT_OPMC_PASSED', 'PAT_CORRECTED'] } }
                    ]
                });
            } else {
                andConditions.push({ sltsStatus: sltsStatus as import("@prisma/client").ServiceOrderStatus });
            }
        }

        if (search) {
            const searchTrimmed = search.trim();
            const digitsOnly = searchTrimmed.replace(/\D/g, '');

            const phoneSearchConditions: Prisma.ServiceOrderWhereInput[] = [
                { voiceNumber: { contains: searchTrimmed, mode: 'insensitive' } }
            ];
            if (digitsOnly && digitsOnly.length >= 7) {
                phoneSearchConditions.push({ voiceNumber: { contains: digitsOnly.slice(-7), mode: 'insensitive' } });
            }

            andConditions.push({
                OR: [
                    { soNum: { contains: searchTrimmed, mode: 'insensitive' } },
                    { customerName: { contains: searchTrimmed, mode: 'insensitive' } },
                    ...phoneSearchConditions,
                    { address: { contains: searchTrimmed, mode: 'insensitive' } }
                ]
            });
        }

        const where: Prisma.ServiceOrderWhereInput = { AND: andConditions };

        const [total, sods] = await Promise.all([
            prisma.serviceOrder.count({ where }),
            prisma.serviceOrder.findMany({
                where,
                select: {
                    id: true,
                    soNum: true,
                    customerName: true,
                    address: true,
                    voiceNumber: true,
                    status: true,
                    sltsStatus: true,
                    dropWireDistance: true,
                    ontSerialNumber: true,
                    receivedDate: true,
                    completedDate: true,
                    installClosedAt: true,
                    statusDate: true,
                    directTeam: true,
                    opmcId: true,
                    contractorId: true,
                    contractor: { select: { id: true, name: true } },
                    teamId: true,
                    team: { select: { id: true, name: true, sltCode: true } },
                    iptvSerials: { select: { serialNumber: true } },
                    returnReason: true,
                    comments: true,
                    qcStatus: true,
                    qcDefects: true,
                    qcComment: true,
                    materialUsage: {
                        select: {
                            id: true,
                            quantity: true,
                            usageType: true,
                            serialNumber: true,
                            item: {
                                select: {
                                    id: true,
                                    code: true,
                                    name: true,
                                    unit: true
                                }
                            }
                        }
                    }
                },
                orderBy: { receivedDate: 'desc' },
                skip,
                take: limit,
            })
        ]);

        const formattedSods = sods.map((sod) => {
            const isInstallClosed = sod.status === 'INSTALL_CLOSED' || sod.sltsStatus === 'INSTALL_CLOSED';
            const isCompleted = sod.status === 'COMPLETED' || sod.sltsStatus === 'COMPLETED';
            
            const effectiveStatus = isInstallClosed 
                ? 'INSTALL_CLOSED' 
                : (isCompleted ? 'COMPLETED' : sod.sltsStatus);

            return {
                ...sod,
                sltsStatus: effectiveStatus,
                returnReason: (isInstallClosed || isCompleted) ? null : sod.returnReason
            };
        });

        return {
            sods: formattedSods,
            teams: contractorTeams,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit)
        };
    }
}
