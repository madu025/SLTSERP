import { NextResponse } from 'next/server';
import { z } from 'zod';
import { apiHandler } from '@/lib/api-handler';
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';
import { SLTPortalAuthService } from '@/services/slt/slt-portal-auth.service';

export const dynamic = 'force-dynamic';

const LoginSchema = z.object({
    username: z.string().trim().min(1, 'Username is required').max(100),
    password: z.string().min(1, 'Password is required').max(200),
    usertype: z.string().trim().min(1).max(20).default('contr'),
});

export const GET = apiHandler(async () => {
    return NextResponse.json({ data: await SLTPortalAuthService.getStatus() });
}, { permissions: [RBAC_PERMISSIONS.ADMIN_RBAC] });

export const PUT = apiHandler(async (_req, _params, body) => {
    await SLTPortalAuthService.saveCredentials(LoginSchema.parse(body));
    return NextResponse.json({ message: 'SLT portal login saved', data: await SLTPortalAuthService.getStatus() });
}, {
    permissions: [RBAC_PERMISSIONS.ADMIN_RBAC],
    audit: { action: 'UPDATE_SLT_PORTAL_LOGIN', entity: 'SystemSetting' }
});
