import fs from 'fs';
import path from 'path';
import os from 'os';
import { prisma } from '@/lib/prisma';
import { openSecret, sealSecret } from '@/lib/secret-box';
import { AppError } from '@/lib/error';

const CONFIG_FILE = path.join(process.cwd(), 'src/data/slt-config.json');
const TMP_CONFIG_FILE = path.join(os.tmpdir(), 'slt-config.json');

const COOKIE_KEY = 'SLT_PORTAL_COOKIE';
const CREDENTIALS_KEY = 'SLT_PORTAL_CREDENTIALS';
const LOGIN_STATE_KEY = 'SLT_PORTAL_LOGIN_STATE';
/** After the portal refuses a login it is not tried again for this long, so a wrong password cannot lock the account. */
const REFUSED_BACKOFF_MS = 30 * 60 * 1000;
/** The portal's sign-in form (contractor list: SLT, SLTS ...) posts to `auth` with a one-time token from the login page. */
const LOGIN_PAGE = 'https://serviceportal.slt.lk/iShamp/login';
const LOGIN_ACTION = 'https://serviceportal.slt.lk/iShamp/auth';
/** A page only a signed-in session gets; the data feeds answer without any session, so they prove nothing. */
const SIGNED_IN_PAGE = 'https://serviceportal.slt.lk/iShamp/contr/index';
const DEFAULT_USERTYPE = 'SLTS';
/** 'contr' was the old default and is not one of the portal's choices. */
const userTypeOf = (value?: string | null) => (!value || value === 'contr' ? DEFAULT_USERTYPE : value);
const sessionIdOf = (res: Response) =>
    ((res.headers.getSetCookie?.() ?? []).join('; ') || res.headers.get('set-cookie') || '').match(/PHPSESSID=[^;]+/)?.[0];
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export interface PortalCredentials {
    username: string;
    password: string;
    usertype: string;
    source: 'database' | 'environment';
}

export interface PortalLoginState {
    ok: boolean;
    at: string;
    message: string;
}

/** 'unknown' = the portal could not be reached, which says nothing about the session or the password. */
type SessionCheck = 'active' | 'inactive' | 'unknown';

export class SLTPortalAuthService {
    /** The login saved on the admin page wins over the server's environment variables. */
    static async getCredentials(): Promise<PortalCredentials | null> {
        const row = await prisma.systemSetting.findUnique({ where: { key: CREDENTIALS_KEY } });
        const saved = row?.value as { username?: string; usertype?: string; passwordSealed?: string } | null | undefined;
        if (saved?.username && saved.passwordSealed) {
            const password = openSecret(saved.passwordSealed);
            if (password) return { username: saved.username, password, usertype: userTypeOf(saved.usertype), source: 'database' };
            console.warn('[SLT-AUTH] The saved portal password cannot be decrypted; enter it again on the admin page.');
        }
        const username = process.env.SLT_PORTAL_USERNAME;
        const password = process.env.SLT_PORTAL_PASSWORD;
        if (!username || !password) return null;
        return { username, password, usertype: userTypeOf(process.env.SLT_PORTAL_USERTYPE), source: 'environment' };
    }

    /** What the admin page shows. Never includes the password. */
    static async getStatus() {
        const credentials = await this.getCredentials();
        const row = await prisma.systemSetting.findUnique({ where: { key: LOGIN_STATE_KEY } });
        return {
            username: credentials?.username ?? '',
            usertype: credentials?.usertype ?? DEFAULT_USERTYPE,
            source: credentials?.source ?? null,
            lastLogin: (row?.value as unknown as PortalLoginState | undefined) ?? null,
        };
    }

    /** Signs in with the typed login first and saves it only when the portal accepts it. */
    static async saveCredentials(input: { username: string; password: string; usertype: string }): Promise<void> {
        const result = await this.login(input);
        if (result.outcome === 'unreachable') throw AppError.badRequest('The SLT portal could not be reached. Nothing was saved; try again later.');
        if (result.outcome === 'refused') throw AppError.badRequest('The SLT portal did not accept this username and password. Nothing was saved.');

        const value = { username: input.username, usertype: input.usertype, passwordSealed: sealSecret(input.password) };
        await prisma.systemSetting.upsert({ where: { key: CREDENTIALS_KEY }, update: { value }, create: { key: CREDENTIALS_KEY, value } });
        await this.saveCookie(result.cookie);
        await this.saveLoginState({ ok: true, at: new Date().toISOString(), message: 'Signed in' });
    }

    static async getOrRefreshCookie(): Promise<string> {
        // 1. Check if we have a saved cookie from DB or file
        let sltCookie = '';

        try {
            const setting = await prisma.systemSetting.findUnique({
                where: { key: COOKIE_KEY }
            });
            if (setting && typeof setting.value === 'object' && setting.value !== null) {
                sltCookie = (setting.value as { cookie?: string }).cookie || '';
            }
        } catch (dbErr) {
            console.warn('[SLT-AUTH] Failed to read cookie from DB:', dbErr);
        }

        if (!sltCookie) {
            // Fallback to local or /tmp file
            const targetFile = fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : TMP_CONFIG_FILE;
            if (fs.existsSync(targetFile)) {
                try {
                    const config = JSON.parse(fs.readFileSync(targetFile, 'utf-8'));
                    sltCookie = config.cookie || '';
                } catch (e) {
                    console.error('[SLT-AUTH] Failed to read slt-config file:', e);
                }
            }
        }

        // 2. Verify if the cookie is still active
        if (sltCookie) {
            const check = await this.verifyCookie(sltCookie);
            if (check === 'active') await this.clearLoginFailure();
            if (check !== 'inactive') return sltCookie;
            console.log('[SLT-AUTH] Saved SLT cookie has expired. Attempting auto-login...');
        }

        // 3. Cookie is expired or missing: sign in again
        const credentials = await this.getCredentials();
        if (!credentials) {
            console.warn('[SLT-AUTH] No SLT portal login is saved. Auto-login skipped.');
            await this.reportLoginFailure('No SLT portal username and password are saved.');
            return sltCookie;
        }

        const row = await prisma.systemSetting.findUnique({ where: { key: LOGIN_STATE_KEY } });
        const last = row?.value as unknown as PortalLoginState | undefined;
        if (last && !last.ok && Date.now() - new Date(last.at).getTime() < REFUSED_BACKOFF_MS) return sltCookie;

        const result = await this.login(credentials);
        if (result.outcome === 'ok') {
            await this.saveCookie(result.cookie);
            if (last && !last.ok) await this.saveLoginState({ ok: true, at: new Date().toISOString(), message: 'Signed in' });
            return result.cookie;
        }
        if (result.outcome === 'refused') {
            await this.reportLoginFailure('The SLT portal did not accept the saved username and password.');
        }
        return sltCookie;
    }

    /** The portal hands out a session id even for a wrong password, so the session is checked before it counts. */
    private static async login(input: { username: string; password: string; usertype: string }): Promise<
        { outcome: 'ok'; cookie: string } | { outcome: 'refused' } | { outcome: 'unreachable' }
    > {
        try {
            console.log(`[SLT-AUTH] Logging in to SLT Portal as ${input.username}...`);
            const page = await fetch(LOGIN_PAGE, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60000) });
            const first = sessionIdOf(page);
            const token = (await page.text()).match(/name="token"\s+value="([^"]*)"/)?.[1];
            if (!page.ok || !first || !token) return { outcome: 'unreachable' };

            const res = await fetch(LOGIN_ACTION, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT, 'Cookie': first },
                body: new URLSearchParams({ token, username: input.username, password: input.password, usertype: input.usertype }).toString(),
                redirect: 'manual',
                signal: AbortSignal.timeout(60000),
            });
            if (res.status >= 500) return { outcome: 'unreachable' };

            const cookie = sessionIdOf(res) ?? first;
            const check = await this.verifyCookie(cookie);
            if (check === 'unknown') return { outcome: 'unreachable' };
            return check === 'active' ? { outcome: 'ok', cookie } : { outcome: 'refused' };
        } catch (error) {
            console.error('[SLT-AUTH] SLT Portal Auto-Login Failed:', error);
            return { outcome: 'unreachable' };
        }
    }

    private static async saveCookie(cookie: string): Promise<void> {
        try {
            await prisma.systemSetting.upsert({
                where: { key: COOKIE_KEY },
                update: { value: { cookie } },
                create: { key: COOKIE_KEY, value: { cookie } }
            });
        } catch (dbSaveErr) {
            console.warn('[SLT-AUTH] Could not save cookie to DB:', dbSaveErr);
        }
        // Best-effort file save to /tmp if writable
        try {
            fs.writeFileSync(TMP_CONFIG_FILE, JSON.stringify({ cookie }, null, 2), 'utf-8');
        } catch {
            // Ignore EROFS in serverless environments
        }
    }

    /** A session that works ends the failure state (and its alert), even when it was not signed in here just now. */
    private static async clearLoginFailure(): Promise<void> {
        const row = await prisma.systemSetting.findUnique({ where: { key: LOGIN_STATE_KEY } });
        if ((row?.value as unknown as PortalLoginState | undefined)?.ok === false) {
            await this.saveLoginState({ ok: true, at: new Date().toISOString(), message: 'Signed in' });
        }
    }

    private static async saveLoginState(state: PortalLoginState): Promise<void> {
        const value = { ...state };
        await prisma.systemSetting.upsert({ where: { key: LOGIN_STATE_KEY }, update: { value }, create: { key: LOGIN_STATE_KEY, value } });
    }

    /** One notice a day to administrators; returns and missing orders are not looked up while the login fails. */
    private static async reportLoginFailure(reason: string): Promise<void> {
        try {
            await this.saveLoginState({ ok: false, at: new Date().toISOString(), message: reason });
            const { NotificationService } = await import('@/services/notification');
            await NotificationService.notifyByAudience({
                audience: 'ADMINISTRATORS',
                title: 'SLT portal sign-in failed',
                message: `${reason} Pages that need a signed-in session cannot be read until this is fixed; the worklist, completed sync and search are not affected. Enter the login on the SLT Portal Login page.`,
                type: 'SYSTEM',
                priority: 'HIGH',
                link: '/admin/settings/slt-portal',
                metadata: { source: 'slt-portal-login' },
                dedupKey: `slt-portal-login:${new Date().toISOString().slice(0, 10)}`,
            });
        } catch (err) {
            console.error('[SLT-AUTH] Could not report the login failure:', err);
        }
    }

    private static async verifyCookie(cookie: string): Promise<SessionCheck> {
        try {
            const res = await fetch(SIGNED_IN_PAGE, {
                headers: { 'Cookie': cookie, 'User-Agent': USER_AGENT },
                redirect: 'manual',
                signal: AbortSignal.timeout(60000),
            });
            if (res.status >= 500) return 'unknown';
            if (!res.ok) return 'inactive';
            const text = await res.text();
            // A visitor who is not signed in gets the page with a script that sends them to login.php
            return /document\.location\s*=\s*["']login/.test(text) ? 'inactive' : 'active';
        } catch {
            return 'unknown';
        }
    }
}
