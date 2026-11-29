import { apiHandler } from '@/lib/api-handler';
import { AppError } from '@/lib/error';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { CpeService } from '@/services/inventory/cpe.service';
import { CpeSerialService } from '@/services/inventory/cpe-serial.service';
import { z } from 'zod';

export const dynamic = 'force-dynamic';

// GET: List collected CPEs with filter options (the caller's RTOMs only)
export const GET = apiHandler(async (request, params) => {
    if (!params._userId) throw AppError.unauthorized('Authentication required');
    const { searchParams } = new URL(request.url);
    const contractorId = searchParams.get('contractorId') || undefined;
    const status = searchParams.get('status') || undefined;
    const deviceType = searchParams.get('deviceType') || undefined;

    const opmcIds = await CpeSerialService.scope(params._userId);
    const cpes = await CpeService.getCollectedCPEs({ contractorId, status, deviceType, opmcIds });
    return { success: true, data: cpes };
}, { rawResponse: true, permissions: [RBAC_PERMISSIONS.INVENTORY_CPE_READ] });

const cpeHandbackSchema = z.object({
    ids: z.array(z.string()).min(1, 'IDs array is required').max(500),
    handbackReference: z.string().min(1, 'Handback reference is required').max(120)
});

// POST: Submit a handback receipt to SLT (Bulk mark as HANDED_BACK), only devices of the caller's RTOMs
export const POST = apiHandler(
    async (_request, params, body: z.infer<typeof cpeHandbackSchema>) => {
        if (!params._userId) throw AppError.unauthorized('Authentication required');
        const opmcIds = await CpeSerialService.scope(params._userId);
        return await CpeService.submitHandback(body.ids, body.handbackReference, opmcIds);
    },
    { schema: cpeHandbackSchema, rawResponse: true, permissions: [RBAC_PERMISSIONS.INVENTORY_CPE_RECEIVE], audit: { action: 'CPE_HANDBACK', entity: 'COLLECTED_CPE' } }
);
