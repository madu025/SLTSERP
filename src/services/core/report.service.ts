import { billedIn, billingDate } from '@/lib/billing-date';
import { AppError } from '@/lib/error';
import { prisma } from '@/lib/prisma';
import { subMonths, subDays, subYears, format } from 'date-fns';
import { getSriLankaToday, getSriLankaStartOfDay, getSriLankaEndOfDay, getSriLankaStartOfMonth } from '@/lib/timezone';
import { PaymentTypeEnum, PaymentStatusEnum, Prisma, ServiceOrderStatus } from '@prisma/client';
import { categorizeSodOrder } from '@/lib/constants/sod-constants';
import { classifySodDayActivity, classifySameDayCompletion, type SodDayActivitySource, type SodDayWindow } from './daily-report-activity';
import { sumMaterialsForSods, type DailyMaterialTotals, type MaterialSodLike } from './daily-report-material';
import { z } from 'zod';


export interface AnalyticsReportOptions {
  customFrom?: string | null;
  customTo?: string | null;
  groupBy?: string | null;
  /** Limit the area view to these areas (an Area Manager's own RTOMs); omitted for the company view. */
  opmcIds?: string[];
}

export interface DailyOperationalReportOptions {
  date?: string | null;
}

export interface MonthlyPipelineEntry {
  region: string;
  province: string;
  rtom: string;
  monthInstallClosed: number;
  completed: number;
  opmcPatPassed: number;
  finalPatPassed: number;
  patRejected: number;
  pendingFinalPat: number;
  sameDayCompleted: number;
  intakeSameDayCompleted: number;
  backlogSameDayCompleted: number;
  sameDayRate: number;
  finalPatConversionRate: number;
}

export interface MonthlyPipelineGrandTotal {
  monthInstallClosed: number;
  completed: number;
  opmcPatPassed: number;
  finalPatPassed: number;
  patRejected: number;
  pendingFinalPat: number;
  sameDayCompleted: number;
  intakeSameDayCompleted: number;
  backlogSameDayCompleted: number;
  sameDayRate: number;
  finalPatConversionRate: number;
}

export interface PaymentsReportOptions {
  from_date?: string | null;
  to_date?: string | null;
  payment_type?: string | null;
  status?: string | null;
  page?: number;
  limit?: number;
}

interface InHandMorningEntry {
  nc: number;
  rl: number;
  data: number;
  total: number;
}

interface ReceivedEntry {
  nc: number;
  rl: number;
  data: number;
  total: number;
}

interface CompletedEntry {
  create: number;
  recon: number;
  upgrade: number;
  fnc: number;
  or: number;
  ml: number;
  frl: number;
  data: number;
  total: number;
}

/** DW and pole totals for one RTOM row; shape owned by the material rule module. */
type MaterialEntry = DailyMaterialTotals;

interface ReturnedEntry {
  nc: number;
  rl: number;
  data: number;
  total: number;
}

interface WiredOnlyEntry {
  nc: number;
  rl: number;
  data: number;
  total: number;
}

/** Install Closed carries the same order-type breakdown as Completed Orders. */
type InstallClosedEntry = CompletedEntry;

interface DelaysEntry {
  ontShortage: number;
  stbShortage: number;
  nokia: number;
  system: number;
  opmc: number;
  cxDelay: number;
  sameDay: number;
  polePending: number;
}

interface BalanceEntry {
  nc: number;
  rl: number;
  data: number;
  total: number;
}

interface ShortagesEntry {
  stb: number;
  ont: number;
}

export interface ReportRow {
  region: string;
  province: string;
  rtom: string;
  regularTeams: number;
  teamsWorked: number;
  inHandMorning: InHandMorningEntry;
  received: ReceivedEntry;
  totalInHand: number;
  completed: CompletedEntry;
  material: MaterialEntry;
  returned: ReturnedEntry;
  wiredOnly: WiredOnlyEntry;
  installClosed: InstallClosedEntry;
  sameDayCompleted: number;
  intakeSameDayCompleted: number;
  backlogSameDayCompleted: number;
  delays: DelaysEntry;
  balance: BalanceEntry;
  shortages: ShortagesEntry;
}

const reportMetricsSchema = z.object({
  nc: z.number(),
  rl: z.number(),
  data: z.number(),
  total: z.number(),
});

const completedMetricsSchema = z.object({
  create: z.number(),
  recon: z.number(),
  upgrade: z.number(),
  fnc: z.number(),
  or: z.number(),
  ml: z.number(),
  frl: z.number(),
  data: z.number(),
  total: z.number(),
});

const materialMetricsSchema = z.object({
  dwSlt: z.number(),
  dwCompany: z.number(),
  dw: z.number(),
  pole56: z.number(),
  pole67: z.number(),
  pole80: z.number(),
});

const delaysSchema = z.object({
  ontShortage: z.number(),
  stbShortage: z.number(),
  nokia: z.number(),
  system: z.number(),
  opmc: z.number(),
  cxDelay: z.number(),
  sameDay: z.number(),
  polePending: z.number(),
});

const shortagesSchema = z.object({
  stb: z.number(),
  ont: z.number(),
});

export const ReportRowSchema = z.object({
  region: z.string(),
  province: z.string(),
  rtom: z.string(),
  regularTeams: z.number(),
  teamsWorked: z.number(),
  inHandMorning: reportMetricsSchema,
  received: reportMetricsSchema,
  totalInHand: z.number(),
  completed: completedMetricsSchema,
  material: materialMetricsSchema,
  returned: reportMetricsSchema,
  wiredOnly: reportMetricsSchema,
  installClosed: completedMetricsSchema,
  sameDayCompleted: z.number().optional().default(0),
  intakeSameDayCompleted: z.number().optional().default(0),
  backlogSameDayCompleted: z.number().optional().default(0),
  delays: delaysSchema,
  balance: reportMetricsSchema,
  shortages: shortagesSchema,
});

/** Sri Lanka (UTC+5:30) calendar-day key, e.g. '2026-09-02'. */

const slDateKey = (d: Date): string =>
  new Date(d.getTime() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];

/**
 * A report SOD is both a day-activity subject and a material carrier; the shapes
 * come from the rule modules so the report cannot drift from them.
 */
interface ServiceOrderWithRelations extends SodDayActivitySource, MaterialSodLike {
  id: string;
  orderType: string | null;
  package: string | null;
  teamId: string | null;
  delayReasons?: Record<string, boolean> | null;
  stbShortage?: boolean;
  ontShortage?: boolean;
}

export class ReportService {
  /**
   * Generates Analytics Report
   */
  static async getAnalyticsReport(view: string, period: string, options: AnalyticsReportOptions) {
    const VALID_VIEWS = ['manager', 'area'] as const;
    const VALID_PERIODS = ['Daily', 'Weekly', '1M', '3M', '6M', '1Y', 'CUSTOM'] as const;
    const VALID_GROUP_BY = ['REGION', 'ARM', 'RTOM', 'COORDINATOR'] as const;

    if (!VALID_VIEWS.includes(view as typeof VALID_VIEWS[number])) {
      throw AppError.badRequest(`Invalid view: ${view}`);
    }
    if (!VALID_PERIODS.includes(period as typeof VALID_PERIODS[number])) {
      throw AppError.badRequest(`Invalid period: ${period}`);
    }

    const { customFrom, customTo, groupBy = 'RTOM' } = options;
    // The areas an Area Manager's report is limited to (undefined = the whole company, for company managers)
    const areaScope: Prisma.ServiceOrderWhereInput = options.opmcIds ? { opmcId: { in: options.opmcIds } } : {};

    if (groupBy && !VALID_GROUP_BY.includes(groupBy as typeof VALID_GROUP_BY[number])) {
      throw AppError.badRequest(`Invalid groupBy: ${groupBy}`);
    }

    // Calculate date range based on period
    let startDate: Date;
    let endDate = new Date();
    let monthsToShow = 6;

    if (customFrom && customTo) {
      startDate = new Date(customFrom);
      // a date without a time means the whole of that Sri Lanka day
      endDate = /^\d{4}-\d{2}-\d{2}$/.test(customTo) ? getSriLankaEndOfDay(new Date(`${customTo}T12:00:00+05:30`)) : new Date(customTo);
      const monthsDiff = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24 * 30));
      monthsToShow = Math.min(monthsDiff, 12);
    } else {
      switch (period) {
        case 'Daily':
          startDate = subDays(endDate, 1);
          monthsToShow = 1;
          break;
        case 'Weekly':
          startDate = subDays(endDate, 7);
          monthsToShow = 1;
          break;
        case '1M':
          startDate = subMonths(endDate, 1);
          monthsToShow = 1;
          break;
        case '3M':
          startDate = subMonths(endDate, 3);
          monthsToShow = 3;
          break;
        case '6M':
          startDate = subMonths(endDate, 6);
          monthsToShow = 6;
          break;
        case '1Y':
          startDate = subYears(endDate, 1);
          monthsToShow = 12;
          break;
        default:
          startDate = subMonths(endDate, 6);
          monthsToShow = 6;
      }
    }

    // 1. MANAGER VIEW
    if (view === 'manager') {
      const trendDataRaw = await prisma.serviceOrder.groupBy({
        by: ['completedDate', 'installClosedAt'],
        where: {
          sltsStatus: { in: ['COMPLETED', 'INSTALL_CLOSED'] },
          AND: [billedIn({ gte: startDate, lte: endDate })]
        },
        _count: { _all: true }
      });

      const trendMap = new Map();
      for (let i = monthsToShow - 1; i >= 0; i--) {
        const d = subMonths(endDate, i);
        const k = format(d, 'MMM');
        trendMap.set(k, 0);
      }

      trendDataRaw.forEach(item => {
        const billed = billingDate(item);
        if (billed) {
          const k = format(billed, 'MMM');
          if (trendMap.has(k)) {
            trendMap.set(k, trendMap.get(k) + item._count._all);
          }
        }
      });

      const monthlyTrend = Array.from(trendMap.entries()).map(([month, completed]) => ({
        month,
        completed,
        target: 150
      }));

      const contractorStats = await prisma.serviceOrder.groupBy({
        by: ['contractorId', 'sltsStatus'],
        where: {
          contractorId: { not: null },
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        _count: { _all: true }
      });

      const contractorIds = [...new Set(contractorStats.map(s => s.contractorId))].filter(Boolean) as string[];
      const contractors = await prisma.contractor.findMany({
        where: { id: { in: contractorIds } },
        select: { id: true, name: true }
      });

      const contractorPerformance = contractors.map(c => {
        const stats = contractorStats.filter(s => s.contractorId === c.id);
        const completed = (stats.find(s => s.sltsStatus === 'COMPLETED')?._count._all || 0)
          + (stats.find(s => s.sltsStatus === 'INSTALL_CLOSED')?._count._all || 0);
        const pending = stats.find(s => s.sltsStatus === 'INPROGRESS')?._count._all || 0;
        const returned = stats.find(s => s.sltsStatus === 'RETURN')?._count._all || 0;
        const total = completed + pending + returned;

        return {
          name: c.name,
          completed,
          pending,
          returned,
          efficiency: total > 0 ? Math.round((completed / total) * 100) : 0
        };
      }).sort((a, b) => b.completed - a.completed).slice(0, 10);

      const rtomStats = await prisma.serviceOrder.groupBy({
        by: ['rtom', 'sltsStatus'],
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        _count: { _all: true }
      });

      const rtomNames = [...new Set(rtomStats.map(s => s.rtom))].filter(Boolean);
      const rtomPerformance = rtomNames.map(rtom => {
        const stats = rtomStats.filter(s => s.rtom === rtom);
        const completed = (stats.find(s => s.sltsStatus === 'COMPLETED')?._count._all || 0)
          + (stats.find(s => s.sltsStatus === 'INSTALL_CLOSED')?._count._all || 0);
        const total = stats.reduce((acc, curr) => acc + curr._count._all, 0);
        return {
          name: rtom,
          completion: total > 0 ? Math.round((completed / total) * 100) : 0,
          pending: total - completed
        };
      }).sort((a, b) => b.completion - a.completion);

      return {
        monthlyTrend,
        contractorPerformance,
        rtomPerformance,
        summary: {
          totalCompletion: monthlyTrend.reduce((acc, curr) => acc + curr.completed, 0),
          activeContractors: contractors.length
        },
        dateRange: {
          from: startDate,
          to: endDate,
          period
        }
      };
    }

    // 2. AREA MANAGER VIEW
    if (view === 'area') {
      const isDailyView = period === 'Daily' || period === 'Weekly';

      // Parallel DB-level aggregation queries (replaces 55K+ row findMany)
      const [
        perfGrouped,
        trendCompletedRaw,
        trendPendingRaw,
        total,
        completed,
        pending,
        returned,
      ] = await Promise.all([
        // Performance data: groupBy the selected dimension + sltsStatus
        groupBy === 'COORDINATOR'
          ? prisma.serviceOrder.groupBy({
              by: ['teamId', 'sltsStatus'],
              where: { ...areaScope, createdAt: { gte: startDate, lte: endDate } },
              _count: { _all: true },
            })
          : groupBy === 'REGION' || groupBy === 'ARM'
            ? prisma.serviceOrder.groupBy({
                by: ['opmcId', 'sltsStatus'],
                where: { ...areaScope, createdAt: { gte: startDate, lte: endDate } },
                _count: { _all: true },
              })
            : prisma.serviceOrder.groupBy({
                by: ['rtom', 'sltsStatus'],
                where: { ...areaScope, createdAt: { gte: startDate, lte: endDate } },
                _count: { _all: true },
              }),
        // Trend: completed orders grouped by date
        prisma.serviceOrder.groupBy({
          by: ['completedDate', 'installClosedAt'],
          where: {
            ...areaScope,
            sltsStatus: { in: ['COMPLETED', 'INSTALL_CLOSED'] },
            AND: [billedIn({ gte: startDate, lte: endDate })],
          },
          _count: { _all: true },
        }),
        // Trend: pending orders grouped by statusDate
        prisma.serviceOrder.groupBy({
          by: ['statusDate'],
          where: {
            ...areaScope,
            sltsStatus: 'INPROGRESS',
            statusDate: { gte: startDate, lte: endDate },
          },
          _count: { _all: true },
        }),
        prisma.serviceOrder.count({ where: { ...areaScope, createdAt: { gte: startDate, lte: endDate } } }),
        prisma.serviceOrder.count({ where: { ...areaScope, createdAt: { gte: startDate, lte: endDate }, sltsStatus: { in: ['COMPLETED', 'INSTALL_CLOSED'] } } }),
        prisma.serviceOrder.count({ where: { ...areaScope, createdAt: { gte: startDate, lte: endDate }, sltsStatus: 'INPROGRESS' } }),
        prisma.serviceOrder.count({ where: { ...areaScope, createdAt: { gte: startDate, lte: endDate }, sltsStatus: 'RETURN' } }),
      ]);

      // Resolve dimension names from grouped data
      let dimensionMap = new Map<string, string>();

      if (groupBy === 'COORDINATOR') {
        const rawTeamIds = (perfGrouped as { teamId: string | null; sltsStatus: string; _count: { _all: number } }[]).map(g => g.teamId).filter(Boolean);
        const teamIds = [...new Set(rawTeamIds)] as string[];
        const teams = await prisma.contractorTeam.findMany({
          where: { id: { in: teamIds } },
          select: { id: true, name: true },
        });
        dimensionMap = new Map(teams.map(t => [t.id, t.name]));
      } else if (groupBy === 'REGION' || groupBy === 'ARM') {
        const opmcIds = [...new Set((perfGrouped as { opmcId: string; sltsStatus: string; _count: { _all: number } }[]).map(g => g.opmcId))];
        const opmcs = await prisma.oPMC.findMany({
          where: { id: { in: opmcIds } },
          select: { id: true, region: true, province: true },
        });
        dimensionMap = new Map(opmcs.map(o => [o.id, groupBy === 'REGION' ? o.region : o.province]));
      }

      // Build performance data from grouped results
      const groupMap = new Map<string, { completed: number; pending: number; returned: number }>();
      const typedPerf = perfGrouped as { rtom?: string; teamId?: string | null; opmcId?: string; sltsStatus: string; _count: { _all: number } }[];

      for (const g of typedPerf) {
        let groupKey: string;
        if (groupBy === 'COORDINATOR') {
          groupKey = g.teamId ? (dimensionMap.get(g.teamId) || 'Unassigned') : 'Unassigned';
        } else if (groupBy === 'REGION' || groupBy === 'ARM') {
          groupKey = dimensionMap.get(g.opmcId!) || 'Unknown';
        } else {
          groupKey = g.rtom || 'Unknown';
        }

        if (!groupMap.has(groupKey)) {
          groupMap.set(groupKey, { completed: 0, pending: 0, returned: 0 });
        }
        const stats = groupMap.get(groupKey)!;
        if (g.sltsStatus === 'COMPLETED' || g.sltsStatus === 'INSTALL_CLOSED') stats.completed += g._count._all;
        else if (g.sltsStatus === 'INPROGRESS') stats.pending += g._count._all;
        else if (g.sltsStatus === 'RETURN') stats.returned += g._count._all;
      }

      const performanceData = Array.from(groupMap.entries())
        .map(([name, stats]) => ({ name, ...stats }))
        .sort((a, b) => b.completed - a.completed);

      // Build trend buckets
      const trendMap = new Map<string, { completed: number; pending: number }>();

      if (isDailyView) {
        const days = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
        for (let i = days; i >= 0; i--) {
          const d = subDays(endDate, i);
          trendMap.set(format(d, 'MMM d'), { completed: 0, pending: 0 });
        }
      } else {
        for (let i = monthsToShow - 1; i >= 0; i--) {
          const d = subMonths(endDate, i);
          trendMap.set(format(d, 'MMM'), { completed: 0, pending: 0 });
        }
      }

      // Bin completed trend by completedDate
      for (const item of trendCompletedRaw) {
        const billed = billingDate(item);
        if (!billed) continue;
        const k = isDailyView ? format(billed, 'MMM d') : format(billed, 'MMM');
        const trend = trendMap.get(k);
        if (trend) trend.completed += item._count._all;
      }

      // Bin pending trend by statusDate
      for (const item of trendPendingRaw) {
        if (!item.statusDate) continue;
        const k = isDailyView ? format(item.statusDate, 'MMM d') : format(item.statusDate, 'MMM');
        const trend = trendMap.get(k);
        if (trend) trend.pending += item._count._all;
      }

      const trendData = Array.from(trendMap.entries()).map(([month, data]) => ({ month, ...data }));

      return {
        performanceData,
        trendData,
        summary: { total, completed, pending, returned },
        dateRange: { from: startDate, to: endDate, period },
        groupBy,
      };
    }

    throw AppError.badRequest('INVALID_VIEW_TYPE');
  }

  /**
   * Generates Daily Operational Report
   */
  static async getDailyOperationalReport(options: DailyOperationalReportOptions) {
    const { date } = options;
    const selectedDate = date ? new Date(date) : new Date();
    const dateKey = date || slDateKey(selectedDate);

    // Compute monthly invoicing and completion pipeline in parallel
    const monthlyPipelineData = await ReportService.computeMonthlyPipeline(selectedDate);

    // Past days are served verbatim from the frozen end-of-day snapshot; live fallback when none exists.
    if (selectedDate < getSriLankaStartOfDay(new Date())) {
      try {
        const snaps = await prisma.dailyReportSnapshot.findMany({
          where: { snapshotDate: new Date(`${dateKey}T00:00:00.000Z`) },
          orderBy: { orderIndex: 'asc' }
        });
        if (snaps.length > 0) {
          const parsedRows: ReportRow[] = [];
          let isValid = true;

          for (const s of snaps) {
            const parsed = ReportRowSchema.safeParse(s.payload);
            if (!parsed.success) {
              console.warn(`[DailyReport] Snapshot row validation failed for date ${dateKey}, recalculating live...`, parsed.error.format());
              isValid = false;
              break;
            }
            parsedRows.push(parsed.data as ReportRow);
          }

          if (isValid) {
            return {
              reportData: parsedRows,
              monthlyPipeline: monthlyPipelineData.pipeline,
              monthlyPipelineGrandTotal: monthlyPipelineData.grandTotal,
              date: dateKey,
              snapshot: true
            };
          }
        }
      } catch (err) {
        console.error('[DailyReport] snapshot read failed, computing live:', err);
      }
    }

    const reportData = await ReportService.computeDailyOperationalReport(selectedDate);

    // Same-day self-heal: today's live views refresh the provisional snapshot (idempotent).
    if (slDateKey(selectedDate) === slDateKey(new Date())) {
      ReportService.writeDailyReportSnapshot(dateKey, reportData).catch(err => {
        console.error('[DailyReport] same-day snapshot persist failed:', err);
      });
    }

    return {
      reportData,
      monthlyPipeline: monthlyPipelineData.pipeline,
      monthlyPipelineGrandTotal: monthlyPipelineData.grandTotal,
      date: dateKey,
      snapshot: false
    };
  }

  /** Compute Month-to-Date 4-Stage Lifecycle Funnel & Invoicing Pipeline per RTOM. */
  public static async computeMonthlyPipeline(selectedDate: Date): Promise<{
    pipeline: MonthlyPipelineEntry[];
    grandTotal: MonthlyPipelineGrandTotal;
  }> {
    const startOfM = getSriLankaStartOfMonth(selectedDate);
    const endOfDayM = getSriLankaEndOfDay(selectedDate);

    // Pre-flight indexed lookup for month status history
    const monthHistories = await prisma.serviceOrderStatusHistory.findMany({
      where: {
        status: { in: ['INSTALL_CLOSED', 'PROV_CLOSED', 'COMPLETED'] },
        statusDate: { gte: startOfM, lte: endOfDayM }
      },
      select: { serviceOrderId: true, status: true, statusDate: true }
    });

    const monthHistoryIds = Array.from(new Set(monthHistories.map(h => h.serviceOrderId))).slice(0, 5000);
    const monthHistoryMap = new Map<string, { status: ServiceOrderStatus; statusDate: Date }[]>();
    for (const h of monthHistories) {
      if (!monthHistoryMap.has(h.serviceOrderId)) monthHistoryMap.set(h.serviceOrderId, []);
      monthHistoryMap.get(h.serviceOrderId)!.push({ status: h.status, statusDate: h.statusDate });
    }

    // Query month-touched orders in INSTALL_CLOSED, COMPLETED, or PROV_CLOSED
    const rawMonthOrders = await prisma.serviceOrder.findMany({
      where: {
        sltsStatus: { in: ['INSTALL_CLOSED', 'COMPLETED', 'PROV_CLOSED'] },
        OR: [
          ...billedIn({ gte: startOfM, lte: endOfDayM }).OR,
          ...(monthHistoryIds.length > 0 ? [{ id: { in: monthHistoryIds } }] : [])
        ]
      },
      select: {
        id: true,
        rtom: true,
        sltsStatus: true,
        opmcPatStatus: true,
        hoPatStatus: true,
        installClosedAt: true,
        completedDate: true,
        receivedDate: true,
        createdAt: true,
      }
    });

    const monthOrders = rawMonthOrders.map(o => ({
      ...o,
      statusHistory: monthHistoryMap.get(o.id) || []
    }));

    interface RtomFunnelStat {
      monthInstallClosed: number;
      completed: number;
      opmcPatPassed: number;
      finalPatPassed: number;
      patRejected: number;
      sameDayCompleted: number;
      intakeSameDayCompleted: number;
      backlogSameDayCompleted: number;
    }

    const funnelMap = new Map<string, RtomFunnelStat>();
    for (const o of monthOrders) {
      const rtom = o.rtom || 'UNKNOWN';
      if (!funnelMap.has(rtom)) {
        funnelMap.set(rtom, {
          monthInstallClosed: 0,
          completed: 0,
          opmcPatPassed: 0,
          finalPatPassed: 0,
          patRejected: 0,
          sameDayCompleted: 0,
          intakeSameDayCompleted: 0,
          backlogSameDayCompleted: 0
        });
      }
      const st = funnelMap.get(rtom)!;

      // Extract actual physical Install Closed date from statusHistory (INSTALL_CLOSED or PROV_CLOSED, fallback to completedDate)
      const installHistory = o.statusHistory.find(h => h.status === 'INSTALL_CLOSED' || h.status === 'PROV_CLOSED');
      const actualInstallDate = o.installClosedAt || installHistory?.statusDate || o.completedDate;
      const isInstallInMonth = actualInstallDate && actualInstallDate >= startOfM && actualInstallDate <= endOfDayM;

      if (isInstallInMonth) {
        st.monthInstallClosed++;

        if (o.sltsStatus === 'COMPLETED') {
          st.completed++;

          const sameDayClass = classifySameDayCompletion(
            o.completedDate,
            o.createdAt,
            o.receivedDate,
            o.statusHistory
          );

          if (sameDayClass.isIntakeSameDay) {
            st.sameDayCompleted++;
            st.intakeSameDayCompleted++;
          } else if (sameDayClass.isBacklogSameDay) {
            st.sameDayCompleted++;
            st.backlogSameDayCompleted++;
          }
        }

        const isOpmcPass = o.opmcPatStatus === 'PAT_PASSED' || o.opmcPatStatus === 'PASSED' || o.opmcPatStatus === 'APPROVED';
        if (isOpmcPass) st.opmcPatPassed++;

        const isFinalPass = o.hoPatStatus === 'PAT_PASSED' || o.hoPatStatus === 'PASSED' || o.hoPatStatus === 'APPROVED';
        if (isFinalPass) st.finalPatPassed++;

        const isRejected =
          o.opmcPatStatus === 'PAT_REJECTED' || o.opmcPatStatus === 'REJECTED' ||
          o.hoPatStatus === 'PAT_REJECTED' || o.hoPatStatus === 'REJECTED';
        if (isRejected) st.patRejected++;
      }
    }

    const opmcs = await prisma.oPMC.findMany({
      select: { rtom: true, region: true, province: true },
      orderBy: [{ region: 'asc' }, { province: 'asc' }, { rtom: 'asc' }]
    });

    const pipeline: MonthlyPipelineEntry[] = opmcs.map(o => {
      const st = funnelMap.get(o.rtom) || {
        monthInstallClosed: 0,
        completed: 0,
        opmcPatPassed: 0,
        finalPatPassed: 0,
        patRejected: 0,
        sameDayCompleted: 0,
        intakeSameDayCompleted: 0,
        backlogSameDayCompleted: 0
      };

      const pendingFinalPat = Math.max(0, st.monthInstallClosed - st.finalPatPassed);
      const finalPatConversionRate = st.monthInstallClosed > 0
        ? Math.round((st.finalPatPassed / st.monthInstallClosed) * 1000) / 10
        : 0;
      const sameDayRate = st.monthInstallClosed > 0
        ? Math.round((st.sameDayCompleted / st.monthInstallClosed) * 1000) / 10
        : 0;

      return {
        region: o.region,
        province: o.province,
        rtom: o.rtom,
        monthInstallClosed: st.monthInstallClosed,
        completed: st.completed,
        opmcPatPassed: st.opmcPatPassed,
        finalPatPassed: st.finalPatPassed,
        patRejected: st.patRejected,
        pendingFinalPat,
        sameDayCompleted: st.sameDayCompleted,
        intakeSameDayCompleted: st.intakeSameDayCompleted,
        backlogSameDayCompleted: st.backlogSameDayCompleted,
        sameDayRate,
        finalPatConversionRate
      };
    });

    const grandTotal: MonthlyPipelineGrandTotal = {
      monthInstallClosed: pipeline.reduce((sum, r) => sum + r.monthInstallClosed, 0),
      completed: pipeline.reduce((sum, r) => sum + r.completed, 0),
      opmcPatPassed: pipeline.reduce((sum, r) => sum + r.opmcPatPassed, 0),
      finalPatPassed: pipeline.reduce((sum, r) => sum + r.finalPatPassed, 0),
      patRejected: pipeline.reduce((sum, r) => sum + r.patRejected, 0),
      pendingFinalPat: pipeline.reduce((sum, r) => sum + r.pendingFinalPat, 0),
      sameDayCompleted: pipeline.reduce((sum, r) => sum + r.sameDayCompleted, 0),
      intakeSameDayCompleted: pipeline.reduce((sum, r) => sum + r.intakeSameDayCompleted, 0),
      backlogSameDayCompleted: pipeline.reduce((sum, r) => sum + r.backlogSameDayCompleted, 0),
      sameDayRate: 0,
      finalPatConversionRate: 0
    };
    grandTotal.sameDayRate = grandTotal.monthInstallClosed > 0
      ? Math.round((grandTotal.sameDayCompleted / grandTotal.monthInstallClosed) * 1000) / 10
      : 0;
    grandTotal.finalPatConversionRate = grandTotal.monthInstallClosed > 0
      ? Math.round((grandTotal.finalPatPassed / grandTotal.monthInstallClosed) * 1000) / 10
      : 0;

    return {
      pipeline,
      grandTotal
    };
  }

  /** Pure live computation of the daily report rows (no snapshot logic). */
  private static async computeDailyOperationalReport(selectedDate: Date): Promise<ReportRow[]> {
    const startDate = getSriLankaStartOfDay(selectedDate);
    const endDate = getSriLankaEndOfDay(selectedDate);

    // Execute OPMC list, today's touched service orders, and morning carry-forward groupBys in parallel
    const terminalSltsStatuses: ServiceOrderStatus[] = [
      'COMPLETED',
      'INSTALL_CLOSED',
      'PROV_CLOSED',
      'RETURN',
      'DISAPPEARED',
      'PAT_OPMC_PASSED',
      'PAT_CORRECTED',
    ] as ServiceOrderStatus[];

    const activeWorkflowStatuses: ServiceOrderStatus[] = [
      'ASSIGNED',
      'INPROGRESS',
      'PENDING',
    ] as ServiceOrderStatus[];

    const inHandMorningWhere: Prisma.ServiceOrderWhereInput = {
      status: { in: activeWorkflowStatuses },
      sltsStatus: { notIn: terminalSltsStatuses },
      createdAt: { lt: startDate }
    };

    const serviceOrderSelect = {
      id: true,
      rtom: true,
      createdAt: true,
      status: true,
      sltsStatus: true,
      statusDate: true,
      receivedDate: true,
      completedDate: true,
      installClosedAt: true,
      portalCompletedAt: true,
      returnedAt: true,
      opmcPatStatus: true,
      hoPatStatus: true,
      sltsPatStatus: true,
      orderType: true,
      package: true,
      wiredOnly: true,
      delayReasons: true,
      teamId: true,
      materialSource: true,
      stbShortage: true,
      ontShortage: true,
      materialUsage: {
        select: {
          quantity: true,
          item: { select: { code: true } }
        }
      },
      erectedPoles: { select: { poleType: true } }
    };

    const [opmcs, rawTodayOrders, todayHistories, inHandMorningOrders, stbShortageInHandRaw, ontShortageInHandRaw] = await Promise.all([
      prisma.oPMC.findMany({
        select: {
          id: true,
          region: true,
          province: true,
          rtom: true,
          contractorTeams: { select: { id: true } }
        },
        orderBy: [{ region: 'asc' }, { province: 'asc' }, { rtom: 'asc' }]
      }),
      prisma.serviceOrder.findMany({
        where: {
          OR: [
            { createdAt: { gte: startDate, lte: endDate } },
            { completedDate: { gte: startDate, lte: endDate } },
            { statusDate: { gte: startDate, lte: endDate } },
            { receivedDate: { gte: startDate, lte: endDate } },
            { portalCompletedAt: { gte: startDate, lte: endDate } },
            { returnedAt: { gte: startDate, lte: endDate } }
          ]
        },
        select: serviceOrderSelect
      }),
      prisma.serviceOrderStatusHistory.findMany({
        where: {
          status: { in: ['INSTALL_CLOSED', 'PROV_CLOSED', 'COMPLETED'] },
          statusDate: { gte: startDate, lte: endDate }
        },
        select: { serviceOrderId: true, status: true, statusDate: true }
      }),
      prisma.serviceOrder.groupBy({
        by: ['rtom', 'orderType'],
        where: inHandMorningWhere,
        _count: { id: true }
      }),
      prisma.serviceOrder.groupBy({
        by: ['rtom'],
        where: { ...inHandMorningWhere, stbShortage: true },
        _count: { id: true }
      }),
      prisma.serviceOrder.groupBy({
        by: ['rtom'],
        where: { ...inHandMorningWhere, ontShortage: true },
        _count: { id: true }
      })
    ]);

    const historyMap = new Map<string, { status: ServiceOrderStatus; statusDate: Date }[]>();
    for (const h of todayHistories) {
      if (!historyMap.has(h.serviceOrderId)) historyMap.set(h.serviceOrderId, []);
      historyMap.get(h.serviceOrderId)!.push({ status: h.status, statusDate: h.statusDate });
    }

    const ordersByRtom = new Map<string, ServiceOrderWithRelations[]>();
    for (const o of rawTodayOrders) {
      const rtom = o.rtom || 'UNKNOWN';
      if (!ordersByRtom.has(rtom)) ordersByRtom.set(rtom, []);
      const orderWithHistory = {
        ...o,
        statusHistory: historyMap.get(o.id) || []
      } as unknown as ServiceOrderWithRelations;
      ordersByRtom.get(rtom)!.push(orderWithHistory);
    }

    const dayWindow: SodDayWindow = { start: startDate, end: endDate };
    const stbShortageMap = new Map<string, number>(stbShortageInHandRaw.map(r => [r.rtom, r._count.id]));
    const ontShortageMap = new Map<string, number>(ontShortageInHandRaw.map(r => [r.rtom, r._count.id]));

    const reportData: ReportRow[] = opmcs.map(opmc => {
      const orders = ordersByRtom.get(opmc.rtom) || [];
      const regularTeams = opmc.contractorTeams.length;

      // One classification per SOD drives every counter of this row, so no two columns
      // can disagree about which day an SOD belongs to.
      const activities = orders.map((order) => ({
        order,
        activity: classifySodDayActivity(order, dayWindow),
      }));

      // Only count teams from orders actively in today's flow (received today or still pending)
      const teamsWorked = new Set(
        activities
          .filter(({ activity }) => activity.receivedToday || activity.pendingNow)
          .map(({ order }) => order.teamId)
          .filter(Boolean)
      ).size;

      // Family split delegates to the shared categorizeSodOrder rule (sod-constants.ts).
      const categorizeOrder = (order: { orderType?: string | null; package?: string | null }) =>
        categorizeSodOrder(order.orderType, order.package).family;

      const inHandMorning = { nc: 0, rl: 0, data: 0, total: 0 };
      const opmcInHandMorning = inHandMorningOrders.filter(row => row.rtom === opmc.rtom);
      opmcInHandMorning.forEach(row => {
        const category = categorizeOrder({ orderType: row.orderType });
        const count = row._count.id;
        inHandMorning[category] += count;
        inHandMorning.total += count;
      });

      const received: ReceivedEntry = { nc: 0, rl: 0, data: 0, total: 0 };
      const completed: CompletedEntry = { create: 0, recon: 0, upgrade: 0, fnc: 0, or: 0, ml: 0, frl: 0, data: 0, total: 0 };
      const returned: ReturnedEntry = { nc: 0, rl: 0, data: 0, total: 0 };
      const wiredOnly: WiredOnlyEntry = { nc: 0, rl: 0, data: 0, total: 0 };
      const installClosed: InstallClosedEntry = { create: 0, recon: 0, upgrade: 0, fnc: 0, or: 0, ml: 0, frl: 0, data: 0, total: 0 };
      let sameDayCompleted = 0;
      let intakeSameDayCompleted = 0;
      let backlogSameDayCompleted = 0;
      const delays: DelaysEntry = { ontShortage: 0, stbShortage: 0, nokia: 0, system: 0, opmc: 0, cxDelay: 0, sameDay: 0, polePending: 0 };
      // Balance halves counted directly instead of derived by subtracting the day's
      // closures from a queue that already dropped them (inHandMorning is measured on the
      // current status, so a job received in July and closed today is absent from it).
      const receivedStillOpen: { nc: number; rl: number; data: number } = { nc: 0, rl: 0, data: 0 };
      // Morning-queue rows treated as out of the working balance because they are wired only.
      const morningWiredOnly: { nc: number; rl: number; data: number } = { nc: 0, rl: 0, data: 0 };
      const completedSods: ServiceOrderWithRelations[] = [];

      activities.forEach(({ order, activity }) => {
        // One categorize call supplies the NC/RL/DATA family and the completed bucket.
        const { family: category, bucket } = categorizeSodOrder(order.orderType, order.package);

        if (activity.receivedToday) {
          received[category]++;
          received.total++;
        }

        // Completed Orders: SLT completed the order in the portal today. The ERP keeps INSTALL_CLOSED, so counting the ERP status
        // left the column near 0 (1 Dec 2026: report 10, portal 350). Same categorizeSodOrder rule as the family split.
        if (activity.portalCompletedToday) {
          completed[bucket]++;
          completed.total++;
        }

        if (activity.completedToday) {
          // Material is charged to the day the work was finished, so only completions consume.
          completedSods.push(order);
        }

        if (activity.installClosedToday) {
          // Same bucket rule as Completed Orders, so the two breakdowns are comparable.
          installClosed[bucket]++;
          installClosed.total++;
        }

        if (activity.sameDayCompleted) {
          sameDayCompleted++;
        }

        if (activity.intakeSameDayCompleted) {
          intakeSameDayCompleted++;
        }

        if (activity.backlogSameDayCompleted) {
          backlogSameDayCompleted++;
        }

        // Returns mirror the Return page: capture instant anchor, PAT-REJECTED excluded.
        if (activity.returnedToday && !activity.patRejected) {
          returned[category]++;
          returned.total++;
        }

        // Wired only is scoped to orders in today's flow (received today or morning carry-forward)
        const wiredOnlyish =
          activity.provClosedToday || activity.provClosedEventToday || activity.wiredOnlyFlagged;

        if (wiredOnlyish && activity.inTodayFlow) {
          wiredOnly[category]++;
          wiredOnly.total++;
        }

        // Intake that is still open at report time: the balance half that inHandMorning
        // cannot see, because those orders arrived inside the report day.
        if (activity.receivedToday && activity.pendingNow && !wiredOnlyish) {
          receivedStillOpen[category]++;
        }

        // Backlog that is wired only stays out of the working balance.
        if (wiredOnlyish && activity.morningCarryForward && !activity.completedToday) {
          morningWiredOnly[category]++;
        }

        if (order.delayReasons) {
          const reasons = order.delayReasons as Record<string, boolean>;
          if (reasons.ontShortage) delays.ontShortage++;
          if (reasons.stbShortage) delays.stbShortage++;
          if (reasons.nokia) delays.nokia++;
          if (reasons.system) delays.system++;
          if (reasons.opmc) delays.opmc++;
          if (reasons.cxDelay) delays.cxDelay++;
          if (reasons.sameDay) delays.sameDay++;
          if (reasons.polePending) delays.polePending++;
        }
      });

      const material: MaterialEntry = sumMaterialsForSods(completedSods);

      // FNC = CR+RC+UP, FRL = OR+ML — group subtotals; F-NC/F-RL order types do not exist in portal data.
      completed.fnc = completed.create + completed.recon + completed.upgrade;
      completed.frl = completed.or + completed.ml;
      installClosed.fnc = installClosed.create + installClosed.recon + installClosed.upgrade;
      installClosed.frl = installClosed.or + installClosed.ml;

      const totalInHand = inHandMorning.total + received.total;

      const balance: BalanceEntry = {
        nc: inHandMorning.nc - morningWiredOnly.nc + receivedStillOpen.nc,
        rl: inHandMorning.rl - morningWiredOnly.rl + receivedStillOpen.rl,
        data: inHandMorning.data - morningWiredOnly.data + receivedStillOpen.data,
        total: 0
      };
      balance.total = balance.nc + balance.rl + balance.data;

      // Shortages scoped to in-hand (morning carry-forward) orders, not all day-touched orders
      const shortages: ShortagesEntry = {
        stb: stbShortageMap.get(opmc.rtom) || 0,
        ont: ontShortageMap.get(opmc.rtom) || 0
      };

      return {
        region: opmc.region,
        province: opmc.province,
        rtom: opmc.rtom,
        regularTeams,
        teamsWorked,
        inHandMorning,
        received,
        totalInHand,
        completed,
        material,
        returned,
        wiredOnly,
        installClosed,
        sameDayCompleted,
        intakeSameDayCompleted,
        backlogSameDayCompleted,
        delays,
        balance,
        shortages
      };
    });

    return reportData;
  }

  /** Idempotently writes the frozen snapshot rows for one calendar day. */
  static async writeDailyReportSnapshot(dateKey: string, reportData: ReportRow[]): Promise<void> {
    const day = new Date(`${dateKey}T00:00:00.000Z`);
    await prisma.$transaction([
      prisma.dailyReportSnapshot.deleteMany({ where: { snapshotDate: day } }),
      prisma.dailyReportSnapshot.createMany({
        data: reportData.map((r, i) => ({
          snapshotDate: day,
          orderIndex: i,
          rtom: r.rtom,
          region: r.region,
          province: r.province,
          payload: r as unknown as Prisma.InputJsonValue
        }))
      })
    ]);
  }

  /** End-of-day close: computes live and freezes the day (never reads a snapshot). */
  static async persistDailyReportSnapshot(dateKey: string): Promise<number> {
    const reportData = await ReportService.computeDailyOperationalReport(new Date(`${dateKey}T00:00:00.000Z`));
    await ReportService.writeDailyReportSnapshot(dateKey, reportData);
    return reportData.length;
  }

  /**
   * Freezes the SL calendar day that just ended (run at 00:15 Asia/Colombo). One rule for both
   * the worker repeatable and /api/cron/daily-report-snapshot, instead of a hand-rolled UTC
   * offset living in the route handler.
   */
  static async persistClosedSriLankaDaySnapshot(): Promise<{ dateKey: string; rows: number }> {
    const dateKey = format(subDays(new Date(`${getSriLankaToday()}T00:00:00Z`), 1), 'yyyy-MM-dd');
    return { dateKey, rows: await ReportService.persistDailyReportSnapshot(dateKey) };
  }

  /** Refreezes (forces live recalculation and snapshot overwrite) for any specified date. */
  static async refreezeDailyReportSnapshot(dateKey: string): Promise<{ dateKey: string; rows: number }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      throw AppError.badRequest('INVALID_DATE_FORMAT');
    }
    const rows = await ReportService.persistDailyReportSnapshot(dateKey);
    return { dateKey, rows };
  }

  /**
   * Generates Payments Report
   */
  static async getPaymentsReport(options: PaymentsReportOptions) {
    const { from_date, to_date, payment_type, status, page = 1, limit = 50 } = options;
    const skip = (page - 1) * limit;

    const where: Prisma.VMPaymentWhereInput = {};
    if (payment_type) where.payment_type = payment_type as PaymentTypeEnum;
    if (status) where.status = status as PaymentStatusEnum;
    if (from_date || to_date) {
      where.payment_date = {};
      if (from_date) where.payment_date.gte = new Date(from_date);
      if (to_date) where.payment_date.lte = new Date(to_date);
    }

    const [payments, total] = await Promise.all([
      prisma.vMPayment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          invoice: { select: { id: true, invoice_number: true, total_amount: true } },
        },
      }),
      prisma.vMPayment.count({ where }),
    ]);

    const summary = payments.reduce(
      (acc, p) => ({
        total_count: acc.total_count + 1,
        total_base_amount: acc.total_base_amount + Number(p.base_amount),
        total_tax_amount: acc.total_tax_amount + Number(p.tax_amount),
        total_amount: acc.total_amount + Number(p.total_amount),
      }),
      { total_count: 0, total_base_amount: 0, total_tax_amount: 0, total_amount: 0 }
    );

    const byTypeMap = new Map<string, { count: number; total_amount: number }>();
    payments.forEach((p) => {
      const key = p.payment_type;
      const existing = byTypeMap.get(key) || { count: 0, total_amount: 0 };
      existing.count += 1;
      existing.total_amount += Number(p.total_amount);
      byTypeMap.set(key, existing);
    });

    const by_type = Array.from(byTypeMap.entries()).map(([pType, data]) => ({
      payment_type: pType,
      ...data,
    }));

    return {
      payments,
      total,
      summary,
      by_type,
    };
  }

  /**
   * Generates detailed Service Orders list for a specific RTOM and date
   * to enable SOD and Voice Number cross-checking in Daily Operational report.
   */
  static async getDailyOperationalOrders(options: {
    date?: string | null;
    rtom?: string | null;
    category?: string | null;
    /** The RTOMs an Area Manager may see (undefined = all) */
    allowedRtoms?: string[];
  }) {
    const { date, rtom, category } = options;
    const selectedDate = date ? new Date(date) : new Date();
    const startDate = getSriLankaStartOfDay(selectedDate);
    const endDate = getSriLankaEndOfDay(selectedDate);

    const where: Prisma.ServiceOrderWhereInput = {};

    // Filter by RTOM if specific RTOM is requested (supports R-HK and HK variants)
    if (rtom && rtom !== 'ALL' && !rtom.includes('TOTAL')) {
      const cleanRtom = rtom.replace(/^R-/i, '').trim();
      const rtomVariants = Array.from(new Set([rtom.trim(), cleanRtom, `R-${cleanRtom}`]));
      where.rtom = { in: rtomVariants, mode: 'insensitive' };
    }
    if (options.allowedRtoms) {
      const allowed = new Set(options.allowedRtoms.map((n) => n.replace(/^R-/i, '').trim().toUpperCase()));
      if (where.rtom && typeof where.rtom === 'object' && 'in' in where.rtom) {
        const wanted = (where.rtom.in as string[]).filter((v) => allowed.has(v.replace(/^R-/i, '').trim().toUpperCase()));
        where.rtom = { in: wanted.length ? wanted : ['__none__'], mode: 'insensitive' };
      } else {
        where.rtom = { in: options.allowedRtoms.flatMap((n) => { const c = n.replace(/^R-/i, '').trim(); return [n.trim(), c, `R-${c}`]; }), mode: 'insensitive' };
      }
    }

    const categoryUpper = (category || 'ALL').toUpperCase();

    // Fetch status histories for the target day window
    const dayWindow: SodDayWindow = { start: startDate, end: endDate };
    const histories = await prisma.serviceOrderStatusHistory.findMany({
      where: {
        statusDate: { gte: startDate, lte: endDate }
      },
      select: { serviceOrderId: true, status: true, statusDate: true }
    });

    const historyMap = new Map<string, { status: ServiceOrderStatus; statusDate: Date }[]>();
    for (const h of histories) {
      if (!historyMap.has(h.serviceOrderId)) historyMap.set(h.serviceOrderId, []);
      historyMap.get(h.serviceOrderId)!.push({ status: h.status, statusDate: h.statusDate });
    }
    const historyIds = Array.from(new Set(histories.map(h => h.serviceOrderId)));

    // Candidate query strictly bounded to the target day window and active in-hand
    where.OR = [
      { createdAt: { gte: startDate, lte: endDate } },
      { completedDate: { gte: startDate, lte: endDate } },
      { statusDate: { gte: startDate, lte: endDate } },
      { receivedDate: { gte: startDate, lte: endDate } },
      ...(historyIds.length > 0 ? [{ id: { in: historyIds } }] : []),
      {
        status: { in: ['ASSIGNED', 'INPROGRESS', 'PENDING'] },
        sltsStatus: { notIn: ['COMPLETED', 'INSTALL_CLOSED', 'PROV_CLOSED', 'RETURN', 'DISAPPEARED', 'PAT_REJECTED'] }
      }
    ];

    const orders = await prisma.serviceOrder.findMany({
      where,
      orderBy: [
        { completedDate: 'desc' },
        { receivedDate: 'desc' },
        { createdAt: 'desc' }
      ],
      select: {
        id: true,
        soNum: true,
        voiceNumber: true,
        rtom: true,
        lea: true,
        customerName: true,
        address: true,
        package: true,
        orderType: true,
        serviceType: true,
        status: true,
        sltsStatus: true,
        receivedDate: true,
        completedDate: true,
        statusDate: true,
        createdAt: true,
        wiredOnly: true,
        stbShortage: true,
        ontShortage: true,
        ontSerialNumber: true,
        dropWireDistance: true,
        returnReason: true,
        comments: true,
        opmcPatStatus: true,
        hoPatStatus: true,
        sltsPatStatus: true,
        completionMode: true,
        contractor: {
          select: { id: true, name: true }
        },
        team: {
          select: { id: true, name: true, sltCode: true }
        },
        opmc: {
          select: { id: true, name: true, rtom: true }
        },
        materialUsage: {
          select: {
            quantity: true,
            item: { select: { code: true } }
          }
        },
        erectedPoles: {
          select: { poleType: true, poleNumber: true }
        },
        iptvSerials: {
          select: { serialNumber: true }
        }
      }
    });

    let totalDwDistance = 0;
    let totalPoles56 = 0;
    let totalPoles67 = 0;
    let totalPoles80 = 0;
    let totalStbShortage = 0;
    let totalOntShortage = 0;
    let totalReturned = 0;
    let totalWiredOnly = 0;
    let totalCompleted = 0;
    let totalInstallClosed = 0;

    // Filter using the exact same daily report classification engine
    const matchedOrders: typeof orders = [];
    for (const o of orders) {
      const orderWithHistory = {
        ...o,
        statusHistory: historyMap.get(o.id) || []
      } as unknown as SodDayActivitySource;
      const activity = classifySodDayActivity(orderWithHistory, dayWindow);

      let isMatch = false;
      if (categoryUpper === 'ALL') {
        isMatch = Boolean(activity.receivedToday || activity.completedToday || activity.installClosedToday || activity.returnedToday || activity.pendingNow);
      } else if (categoryUpper === 'IC' || categoryUpper === 'INSTALL_CLOSED') {
        isMatch = Boolean(activity.installClosedToday);
      } else if (categoryUpper === 'COM' || categoryUpper === 'COMPLETED') {
        isMatch = Boolean(activity.completedToday);
      } else if (categoryUpper === 'REC' || categoryUpper === 'RECEIVED') {
        isMatch = Boolean(activity.receivedToday);
      } else if (categoryUpper === 'RET' || categoryUpper === 'RETURNED' || categoryUpper === 'RETURN') {
        isMatch = Boolean(activity.returnedToday);
      } else if (categoryUpper === 'WIP' || categoryUpper === 'IN_HAND' || categoryUpper === 'BALANCE') {
        isMatch = Boolean(activity.pendingNow);
      } else if (categoryUpper === 'WIRED_ONLY') {
        isMatch = Boolean(o.wiredOnly);
      } else {
        isMatch = true;
      }

      if (isMatch) {
        matchedOrders.push(o);
      }
    }

    const formattedOrders = matchedOrders.map(o => {
      const dwMeters = o.dropWireDistance ? Number(o.dropWireDistance) : 0;
      totalDwDistance += dwMeters;

      let p56 = 0, p67 = 0, p80 = 0;
      if (o.erectedPoles) {
        for (const p of o.erectedPoles) {
          const qty = 1;
          const type = (p.poleType || '').toString();
          if (type.includes('5.6') || type.includes('56')) p56 += qty;
          else if (type.includes('6.7') || type.includes('67')) p67 += qty;
          else if (type.includes('8.0') || type.includes('80') || type.includes('8')) p80 += qty;
        }
      }
      totalPoles56 += p56;
      totalPoles67 += p67;
      totalPoles80 += p80;

      if (o.stbShortage) totalStbShortage++;
      if (o.ontShortage) totalOntShortage++;
      if (o.sltsStatus === 'RETURN') totalReturned++;
      if (o.wiredOnly) totalWiredOnly++;
      if (o.sltsStatus === 'COMPLETED') totalCompleted++;
      if (o.sltsStatus === 'INSTALL_CLOSED' || o.sltsStatus === 'PROV_CLOSED') totalInstallClosed++;

      return {
        ...o,
        dropWireMeters: dwMeters,
        poles: { p56, p67, p80 },
        stbSerialsList: o.iptvSerials ? o.iptvSerials.map(s => s.serialNumber).filter(Boolean) : []
      };
    });

    return {
      date: date || slDateKey(selectedDate),
      rtom: rtom || 'ALL',
      category: categoryUpper,
      totalCount: formattedOrders.length,
      summaryTotals: {
        totalCompleted,
        totalInstallClosed,
        totalReturned,
        totalWiredOnly,
        totalDwDistance: Math.round(totalDwDistance * 10) / 10,
        totalPoles56,
        totalPoles67,
        totalPoles80,
        totalStbShortage,
        totalOntShortage
      },
      orders: formattedOrders
    };
  }
}
