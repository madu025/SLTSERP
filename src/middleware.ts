import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifyJWTWithResult, verifyRefreshToken, signAccessToken } from '@/lib/auth';
import { hasRouteAccess } from '@/config/route-permissions';

// Paths that do NOT require authentication.
// EXACT match only — prefix matching leaked sub-routes (e.g. anonymous writes
// on /api/contracts/slt). Truly public endpoints must be listed explicitly.
const publicPaths = [
    '/login',
    '/contractor/login',
    '/api/login',
    '/api/contractor-portal/auth',
    '/api/contractor-portal/auth/login',
    '/api/metrics',
    '/public',
    '/contractor-upload',
    '/contractor-registration',
    '/api/contractors/public',
    '/api/contractors/public-register',
    '/api/banks',
    '/api/branches',
    '/api/upload',
    '/team-upload',
    '/api/team-members/public',
    '/api/health',
    '/api/health/live',
    '/api/cron',
    '/api/service-orders/extension-push',
    '/api/service-orders/bridge-sync',
    '/api/service-orders/bridge-data',
    '/api/invoices/import-bom/csv',
    '/api/invoices/slt-registry',
    '/api/helpdesk/assets/search-by-serial',
    '/api/public/site-offices',
    '/api/public/staff',
    '/api/auth/agent-login',
    '/api/auth/refresh',
    '/api/assets/sync',
    '/api/assets/register',
    '/api/helpdesk/agent/telemetry',
    '/api/agent/version',
    '/api/agent/download',
    '/public/invoices',
    '/api/public/invoices',
    '/api/approvals/webhook',
    // The emailed "View and decide" page and its data call. Both are protected by the signed token in the link; without
    // them in this list the link sent a signed-in user to the dashboard and an approver without a session to the login page.
    '/approvals/action',
    '/api/approvals/view',
    '/privacy',
    '/forgot-password',
    '/public/device-audit',
];

// Public prefixes kept INTENTIONALLY narrow (GET-only, bounded depth).
// These back public contractor registration forms which need supporting
// lookups (banks -> branches) without a session. Every write method under
// these prefixes requires full authentication.
// NOTE: /api/inventory/stores was removed from this list (QA audit) — the
// store list now requires authentication.
const publicPrefixes: Array<{ prefix: string; maxDepth: number; methods?: string[] }> = [
    { prefix: '/api/banks', maxDepth: 2 },
    // SLT-Bridge extension reads SO data anonymously by SO number
    // (/api/service-orders/bridge-data/<soNum>). Intentionally public,
    // GET-only, depth-1 — the exact-match publicPaths entry above covers the
    // base path itself. Non-GET methods under this prefix require auth.
    { prefix: '/api/service-orders/bridge-data', maxDepth: 1 },
    // Cron endpoints use CRON_SECRET auth (not JWT) - allow all methods
    { prefix: '/api/cron', maxDepth: 1 },
    // Public invoice view (contractor shareable link with UUID)
    { prefix: '/api/public/invoices', maxDepth: 1 },
    { prefix: '/public/invoices', maxDepth: 1 },
    { prefix: '/public/device-audit', maxDepth: 1 },
    // "Scan with phone" for CPE serials: the phone opens /public/cpe-scan/<token> from a QR code; the token is the only key (30 minutes)
    { prefix: '/public/cpe-scan', maxDepth: 1 },
    { prefix: '/api/public/cpe-scan', maxDepth: 1, methods: ['GET', 'POST'] },
    // Contractor onboarding links are /<page>/<token>. The exact-match entries above only cover the bare path, so
    // without these the invite pages redirected every anonymous visitor to the login page and the public API
    // (`public-register/<token>`, which saves the draft and submits the registration) answered 401.
    { prefix: '/contractor-registration', maxDepth: 1 },
    { prefix: '/contractor-upload', maxDepth: 1 },
    { prefix: '/team-upload', maxDepth: 1 },
    { prefix: '/api/contractors/public-register', maxDepth: 1, methods: ['GET', 'POST', 'PATCH'] },
];

function isPublicPath(pathname: string, method: string): boolean {
    if (publicPaths.includes(pathname)) {
        // Public parent routes expose reads only — their write methods must
        // pass authentication and apiHandler role guards
        if (pathname === '/api/banks' && method !== 'GET') return false;
        // SLT-Bridge base path exposes reads only — anonymous writes on
        // /api/service-orders/bridge-data must pass authentication
        if (pathname === '/api/service-orders/bridge-data' && method !== 'GET') return false;
        // /api/upload is POST-only; its own handler enforces fail-closed auth
        // (session JWT or scoped public upload token) for anonymous callers
        if (pathname === '/api/upload' && method !== 'POST') return false;
        return true;
    }
    for (const { prefix, maxDepth, methods } of publicPrefixes) {
        if (pathname.startsWith(prefix + '/')) {
            if (!(methods ?? ['GET']).includes(method)) return false;
            const extraSegments = pathname.slice(prefix.length + 1).split('/').filter(Boolean).length;
            return extraSegments <= maxDepth;
        }
    }
    return false;
}

// ─── Security Headers (applied to ALL responses) ─────────────────────────────
// Prevents clickjacking (CWE-1021), MIME sniffing, and information leakage.
const securityHeaders: Record<string, string> = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-XSS-Protection': '0', // modern browsers ignore this; CSP handles it
    'Content-Security-Policy': "frame-ancestors 'none'",
};

function applySecurityHeaders(response: NextResponse): NextResponse {
    for (const [key, value] of Object.entries(securityHeaders)) {
        response.headers.set(key, value);
    }
    return response;
}

// Stored files are untrusted: the app-wide `frame-ancestors` policy must not replace the sandbox policy that the
// storage route sets (otherwise an uploaded SVG could run script on the app origin). PDFs stay viewable.
const STORAGE_SANDBOX_CSP = "sandbox; default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'";

// On every response (security audit, 2 Dec 2026). HSTS: once seen over HTTPS the browser never uses plain HTTP for this host again (one
// year, this host only). Permissions-Policy: the app uses the camera (CPE barcode scan) and may use location; nothing else.
const transportHeaders: Record<string, string> = {
    'Strict-Transport-Security': 'max-age=31536000',
    'Permissions-Policy': 'camera=(self), geolocation=(self), microphone=(), payment=(), usb=(), serial=(), bluetooth=()',
};

export async function middleware(request: NextRequest) {
    const response = await handleRequest(request);
    for (const [key, value] of Object.entries(transportHeaders)) response.headers.set(key, value);
    const { pathname } = request.nextUrl;
    if (pathname.startsWith('/api/storage/') && !pathname.toLowerCase().endsWith('.pdf')) {
        response.headers.set('Content-Security-Policy', STORAGE_SANDBOX_CSP);
    }
    return response;
}

async function handleRequest(request: NextRequest): Promise<NextResponse> {
    const { pathname } = request.nextUrl;

    // Generate Request ID for tracing
    const requestId = crypto.randomUUID();
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-request-id', requestId);

    // Sanitize incoming headers to prevent header spoofing across all trust boundaries
    requestHeaders.delete('x-user-id');
    requestHeaders.delete('x-user-role');
    requestHeaders.delete('x-contractor-id');
    requestHeaders.delete('x-user-rtom');
    requestHeaders.delete('x-authenticated-user-id');
    requestHeaders.delete('x-authenticated-user-role');
    requestHeaders.delete('x-authenticated-contractor-id');
    requestHeaders.delete('x-token-version');
    requestHeaders.delete('x-pathname');

    // Propagate the request path so downstream server components can enforce
    // path-scoped policies (e.g. forced password-change lockdown).
    requestHeaders.set('x-pathname', pathname);

    // Check if the path is public
    const isPublicAuditSubmit = pathname === '/api/helpdesk/assets/audits' && request.method === 'POST';

    // Static asset bypass: only when the LAST segment contains a dot AND the
    // path is not an API route (previously `pathname.includes('.')` let any
    // dotted API path such as /api/x.y skip authentication entirely)
    const lastSegment = pathname.split('/').pop() ?? '';
    const isStaticAsset = lastSegment.includes('.') && !pathname.startsWith('/api');

    if (
        isPublicAuditSubmit ||
        isPublicPath(pathname, request.method) ||
        pathname.startsWith('/_next') ||
        pathname.startsWith('/static') ||
        isStaticAsset
    ) {
        const publicResponse = NextResponse.next({
            request: { headers: requestHeaders }
        });
        return applySecurityHeaders(publicResponse);
    }

    // Check for token
    let token = request.cookies.get('token')?.value;
    const refreshToken = request.cookies.get('refresh_token')?.value;

    // Support extracting token from Authorization header (for scripts and external integrations)
    if (!token) {
        const authHeader = request.headers.get('authorization');
        if (authHeader) {
            if (authHeader.startsWith('Bearer ')) {
                token = authHeader.substring(7);
            } else if (authHeader.startsWith('Token ')) {
                token = authHeader.substring(6);
            }
        }
    }

    // Verify token with expiry introspection
    const verifyResult = token ? await verifyJWTWithResult(token) : { valid: false as const, expired: false as const };

    // ── Auto-refresh: access token expired but refresh token valid ───────────
    let verifiedToken = verifyResult.valid ? verifyResult.payload : null;
    let refreshResponse: NextResponse | null = null;

    // The access-token cookie lives 15 minutes, so a reload after that often arrives with no token at all but a valid
    // refresh token. Send page loads through the Node refresh route too instead of bouncing the user to the login page.
    if (!verifiedToken && !token && refreshToken && request.method === 'GET' && !pathname.startsWith('/api')) {
        const refreshPayload = await verifyRefreshToken(refreshToken);
        if (refreshPayload) {
            const refreshUrl = new URL('/api/auth/refresh', request.url);
            refreshUrl.searchParams.set('next', pathname + request.nextUrl.search);
            return NextResponse.redirect(refreshUrl);
        }
    }

    if (!verifiedToken && verifyResult.valid === false && verifyResult.expired && refreshToken) {
        const refreshPayload = await verifyRefreshToken(refreshToken);
        if (refreshPayload && !pathname.startsWith('/api')) {
            // Page loads need the user's permissions inside the access token (route-level RBAC reads them), and the
            // Edge runtime cannot query the database. A token rebuilt here would carry none, so every page would be
            // denied and redirected to /dashboard, which is denied too (redirect loop). Let the Node route refresh
            // the session with the real permissions and come back to this page.
            const refreshUrl = new URL('/api/auth/refresh', request.url);
            refreshUrl.searchParams.set('next', pathname + request.nextUrl.search);
            return NextResponse.redirect(refreshUrl);
        }
        if (refreshPayload) {
            // Refresh token carries role/tokenVersion/contractorId claims so
            // middleware can rebuild the access token without a DB lookup
            // (Edge runtime is incompatible with Prisma).
            // The apiHandler session-validator still does the DB check on every
            // API call, so role/status changes are caught within 15 min.
            const refreshUserId = (refreshPayload.userId || refreshPayload.sub) as string;
            const refreshRole = refreshPayload.role as string;
            const refreshTokenVersion = refreshPayload.tokenVersion as number | undefined;
            const refreshContractorId = refreshPayload.contractorId as string | undefined;

            if (refreshUserId && refreshRole) {
                try {
                    const newAccessToken = await signAccessToken({
                        id: refreshUserId,
                        role: refreshRole,
                        tokenVersion: refreshTokenVersion ?? 0,
                        contractorId: refreshContractorId || undefined,
                    });

                    verifiedToken = {
                        id: refreshUserId,
                        role: refreshRole,
                        tokenVersion: refreshTokenVersion ?? 0,
                        contractorId: refreshContractorId || undefined,
                    };

                    // Prepare response with refreshed access token cookie
                    const isProd = process.env.NODE_ENV === 'production';
                    refreshResponse = NextResponse.next({
                        request: { headers: requestHeaders },
                    });
                    const accessCookie = `token=${newAccessToken}; Max-Age=900; Path=/; SameSite=Lax${isProd ? '; Secure' : ''}; HttpOnly`;
                    refreshResponse.headers.set('Set-Cookie', accessCookie);

                    console.log(`[AUTH] Access token auto-refreshed for user: ${refreshUserId}`);
                } catch (e) {
                    console.warn('[AUTH] Token refresh failed:', (e as Error).message);
                }
            }
        }
    }

    // If not authenticated (and refresh didn't succeed)
    if (!verifiedToken) {
        if (pathname.startsWith('/api')) {
            return applySecurityHeaders(NextResponse.json(
                { message: 'Authentication required' },
                { status: 401, headers: { 'x-request-id': requestId } }
            ));
        }

        const targetRedirect = pathname.startsWith('/contractor') ? '/contractor/login' : '/login';
        const loginUrl = new URL(targetRedirect, request.url);
        // Preserve the original URL as callback so after login the user returns here
        loginUrl.searchParams.set('callbackUrl', pathname + request.nextUrl.search);
        return NextResponse.redirect(loginUrl);
    }

    // If authenticated
    const uid = (verifiedToken.userId || verifiedToken.id || verifiedToken.sub) as string;
    if (uid) {
        requestHeaders.set('x-authenticated-user-id', uid);
    }
    const userRole = verifiedToken.role as string;
    requestHeaders.set('x-authenticated-user-role', userRole);
    if (verifiedToken.contractorId) {
        requestHeaders.set('x-authenticated-contractor-id', verifiedToken.contractorId as string);
    }
    // Propagate the token version so downstream handlers can verify session freshness
    if (verifiedToken.tokenVersion !== undefined) {
        requestHeaders.set('x-token-version', String(verifiedToken.tokenVersion));
    }

    // Route-level RBAC enforcement: block direct URL access to pages the role shouldn't reach
    // (sidebar-menu.ts only hides nav items client-side; this blocks actual page loads)
    // Also checks admin-configured DB permissions (via JWT) so dynamic permissions
    // work end-to-end without hardcoding.
    if (!pathname.startsWith('/api') && !pathname.startsWith('/contractor/') && !pathname.startsWith('/login')) {
        const userPermissions = verifiedToken.permissions as string[] | undefined;
        if (!hasRouteAccess(pathname, userRole, userPermissions)) {
            const forbiddenUrl = new URL('/dashboard', request.url);
            return NextResponse.redirect(forbiddenUrl);
        }
    }

    // Note: Forced password-change lockdown is now handled client-side via
    // ForcePasswordChangeModal (global modal on every page). API-level lockdown
    // in api-handler.ts still blocks all non-exempt endpoints.

    // Prevent browser caching of protected pages (stops back-button from showing stale auth pages)
    // If we refreshed the token, use the refreshResponse to carry the Set-Cookie header
    const response = refreshResponse || NextResponse.next({
        request: {
            headers: requestHeaders,
        },
    });

    // If refreshResponse was used, still need to set the forwarded headers
    if (refreshResponse) {
        for (const [key, value] of requestHeaders.entries()) {
            response.headers.set(key, value);
        }
    }

    // Apply security headers to all authenticated responses
    applySecurityHeaders(response);

    // Add cache-busting headers for all authenticated page requests (not API/static)
    if (!pathname.startsWith('/api') && !pathname.startsWith('/_next') && !pathname.startsWith('/static')) {
        response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        response.headers.set('Pragma', 'no-cache');
        response.headers.set('Surrogate-Control', 'no-store');
    }

    return response;
}

// Apply to all routes except Next.js internals
export const config = {
    matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
