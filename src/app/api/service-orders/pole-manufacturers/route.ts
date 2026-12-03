import { NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { PoleManufacturerService } from '@/services/service-order/pole-manufacturer.service';

export const dynamic = 'force-dynamic';

/** The pole makers and their tag prefixes, for the completion form. */
export const GET = apiHandler(async () => NextResponse.json({ data: await PoleManufacturerService.list() }), {
    permissions: [RBAC_PERMISSIONS.SOD_READ],
});
