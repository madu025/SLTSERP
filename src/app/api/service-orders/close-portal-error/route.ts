import { z } from 'zod';
import { apiHandler } from '@/lib/api-handler';
import { AppError } from '@/lib/error';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { databaseUuidSchema } from '@/lib/validations/uuid.schema';
import { SODPortalErrorCloseService } from '@/services/service-order/sod.portal-error-close.service';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
    sodIds: z.array(databaseUuidSchema).min(1).max(200),
    reason: z.string().min(5).max(500),
});

// POST /api/service-orders/close-portal-error - close open orders whose work is done but which the SLT portal keeps listing (a portal error).
// No contractor or material is needed; the reason is kept on each order. Limited to the caller's own area.
export const POST = apiHandler(async (_req, params, body: z.infer<typeof bodySchema>) => {
    const userId = params._userId;
    if (!userId) throw AppError.unauthorized('Authentication required');
    return SODPortalErrorCloseService.close(userId, body.sodIds, body.reason);
}, { schema: bodySchema, permissions: [RBAC_PERMISSIONS.SOD_WRITE], audit: { action: 'SOD_CLOSED_PORTAL_ERROR', entity: 'ServiceOrder' } });
