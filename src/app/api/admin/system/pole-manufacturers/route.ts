import { NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { PoleManufacturerService, PoleManufacturersSchema } from '@/services/service-order/pole-manufacturer.service';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async () => NextResponse.json({ data: await PoleManufacturerService.list() }), {
    permissions: [RBAC_PERMISSIONS.ADMIN_RBAC],
});

export const PUT = apiHandler(async (_req, _params, body) => {
    const { makers } = PoleManufacturersSchema.parse(body);
    return NextResponse.json({ message: 'Pole manufacturers saved', data: await PoleManufacturerService.save(makers) });
}, {
    permissions: [RBAC_PERMISSIONS.ADMIN_RBAC],
    audit: { action: 'UPDATE_POLE_MANUFACTURERS', entity: 'SystemSetting' }
});
