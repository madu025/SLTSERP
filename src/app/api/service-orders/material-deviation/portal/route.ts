import { apiHandler } from '@/lib/api-handler';
import { getAuthenticatedUserId } from '@/lib/request-context';
import { AppError } from '@/lib/error';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { SODPortalDeviationService } from '@/services/service-order/sod-portal-deviation.service';

export const dynamic = 'force-dynamic';

const day = (value: string | null, time: string) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
    const d = new Date(`${value}T${time}+05:30`);
    return Number.isNaN(d.getTime()) ? undefined : d;
};

/** GET: i-Shamp material against the ERP entry, item by item. OPMC scope is applied by the service. */
export const GET = apiHandler(async (req: Request) => {
    const userId = getAuthenticatedUserId();
    if (!userId) throw AppError.unauthorized('Authenticated user is required');
    const sp = new URL(req.url).searchParams;
    return SODPortalDeviationService.report(userId, {
        from: day(sp.get('from'), '00:00:00'),
        to: day(sp.get('to'), '23:59:59'),
        rtom: sp.get('rtom') || undefined,
    });
}, { permissions: [RBAC_PERMISSIONS.SOD_INVOICE] });
