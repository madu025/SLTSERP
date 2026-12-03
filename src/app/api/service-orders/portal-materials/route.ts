import { z } from 'zod';
import { apiHandler } from '@/lib/api-handler';
import { AppError } from '@/lib/error';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { resolveOpmcScope } from '@/lib/opmc-scope';
import { prisma } from '@/lib/prisma';
import { databaseUuidSchema } from '@/lib/validations/uuid.schema';
import { SODPortalMaterialService } from '@/services/service-order/sod-portal-material.service';

export const dynamic = 'force-dynamic';

/** The order must exist and belong to one of the user's OPMCs. */
async function assertInScope(userId: string | null, orderId: string) {
    const scope = await resolveOpmcScope(userId, 'sod');
    const order = await prisma.serviceOrder.findUnique({ where: { id: orderId }, select: { opmcId: true } });
    if (!order) throw AppError.notFound('Service order not found');
    if (scope !== undefined && !scope.includes(order.opmcId)) throw AppError.forbidden('Service order is outside your OPMC access');
}

const OrderSchema = z.object({ orderId: databaseUuidSchema });

export const GET = apiHandler(async (request, params) => {
    const { orderId } = OrderSchema.parse({ orderId: new URL(request.url).searchParams.get('orderId') });
    await assertInScope(params._userId, orderId);
    return { success: true, data: await SODPortalMaterialService.getForOrder(orderId) };
}, { permissions: [RBAC_PERMISSIONS.SOD_READ], rawResponse: true });

const VerifySchema = z.object({ orderIds: z.array(databaseUuidSchema).min(1).max(200), verified: z.boolean() });

/** Manual pass of the material lists. */
export const PATCH = apiHandler(async (_request, params, body) => {
    const { orderIds, verified } = VerifySchema.parse(body);
    for (const orderId of orderIds) await assertInScope(params._userId, orderId);
    if (!params._userId) throw AppError.unauthorized('Authentication required');
    return { success: true, data: await SODPortalMaterialService.setVerified(orderIds, verified, params._userId) };
}, { permissions: [RBAC_PERMISSIONS.SOD_WRITE], rawResponse: true, audit: { action: 'VERIFY_PORTAL_MATERIAL', entity: 'ServiceOrder' } });

export const POST = apiHandler(async (_request, params, body) => {
    const { orderId } = OrderSchema.parse(body);
    await assertInScope(params._userId, orderId);
    await SODPortalMaterialService.syncOrder(orderId);
    return { success: true, data: await SODPortalMaterialService.getForOrder(orderId) };
}, { permissions: [RBAC_PERMISSIONS.SOD_WRITE], rawResponse: true, audit: { action: 'SYNC_PORTAL_MATERIAL', entity: 'ServiceOrder' } });
