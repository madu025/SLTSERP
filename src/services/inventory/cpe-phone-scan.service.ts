import { randomBytes } from 'node:crypto';
import { redis } from '@/lib/redis';
import { AppError } from '@/lib/error';
import { normalizeSerial, serialFormatProblem } from '@/lib/cpe-serial-rules';

/**
 * Scan with the phone: the computer shows a QR code, the phone opens it and scans serials with its camera (one, or a batch), and the
 * computer picks them up. The QR carries a random token that lets the phone only add serial text to this one session for 30 minutes; the
 * person on the computer still checks and saves the serials as usual. Kept in Redis (in memory when Redis is down: one server process).
 */
export type PhoneScanMode = 'single' | 'batch';
interface Session { userId: string; label: string; mode: PhoneScanMode; createdAt: number; closed: boolean; items: string[]; phoneSeenAt?: number }

export const PHONE_SCAN_TTL_SECONDS = 30 * 60;
export const PHONE_SCAN_MAX_ITEMS = 500;
const key = (t: string) => `cpe-phone-scan:${t}`;
const lockKey = (t: string) => `cpe-phone-scan-lock:${t}`;
const memory = new Map<string, Session>();
const chains = new Map<string, Promise<unknown>>();
const expiresAt = (s: Session) => new Date(s.createdAt + PHONE_SCAN_TTL_SECONDS * 1000).toISOString();

async function redisReady(): Promise<boolean> {
    try {
        if (redis.status === 'wait' || redis.status === 'end' || redis.status === 'close') await redis.connect().catch(() => undefined);
        return redis.status === 'ready';
    } catch {
        return false;
    }
}

async function read(token: string): Promise<Session | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    if (await redisReady()) {
        const raw = await redis.get(key(token)).catch(() => null);
        if (raw) return JSON.parse(raw) as Session;
    }
    const m = memory.get(token);
    if (m && Date.now() - m.createdAt > PHONE_SCAN_TTL_SECONDS * 1000) { memory.delete(token); return null; }
    return m ?? null;
}

async function write(token: string, s: Session) {
    const left = Math.max(1, PHONE_SCAN_TTL_SECONDS - Math.floor((Date.now() - s.createdAt) / 1000));
    if (await redisReady()) {
        const ok = await redis.set(key(token), JSON.stringify(s), 'EX', left).then(() => true).catch(() => false);
        if (ok) { memory.delete(token); return; }
    }
    memory.set(token, s);
}

/**
 * One change of a session at a time: two scans arriving together must not both read the old list and lose one serial. Within this
 * server process the changes queue up; across processes a short Redis lock is taken (best effort: when Redis is down the session is in
 * this process's memory anyway).
 */
async function withSession<T>(token: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(token) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
        let locked = false;
        if (await redisReady()) {
            for (let i = 0; i < 20 && !locked; i++) {
                locked = (await redis.set(lockKey(token), '1', 'PX', 3000, 'NX').catch(() => null)) === 'OK';
                if (!locked) await new Promise((r) => setTimeout(r, 50));
            }
        }
        try {
            return await fn();
        } finally {
            if (locked) await redis.del(lockKey(token)).catch(() => undefined);
        }
    });
    chains.set(token, run);
    try {
        return await run;
    } finally {
        if (chains.get(token) === run) chains.delete(token);
    }
}

export class CpePhoneScanService {
    static async create(userId: string, input: { label?: unknown; mode?: unknown }) {
        const token = randomBytes(24).toString('base64url');
        const mode: PhoneScanMode = input.mode === 'batch' ? 'batch' : 'single';
        const label = String(input.label ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80) || 'CPE serial';
        const s: Session = { userId, label, mode, createdAt: Date.now(), closed: false, items: [] };
        await write(token, s);
        return { token, mode, label, expiresInSeconds: PHONE_SCAN_TTL_SECONDS, expiresAt: expiresAt(s) };
    }

    /** The computer reads what the phone sent, from position `after` on. Only the person who opened the session may read it. */
    static async poll(userId: string, token: string, after: number) {
        const s = await read(token);
        if (!s || s.userId !== userId) throw AppError.notFound('This phone scan has ended; open it again');
        const from = Math.max(0, Math.floor(after) || 0);
        return { items: s.items.slice(from), total: s.items.length, closed: s.closed, phoneConnected: !!s.phoneSeenAt, expiresAt: expiresAt(s) };
    }

    static async close(userId: string, token: string) {
        return withSession(token, async () => {
            const s = await read(token);
            if (!s || s.userId !== userId) return { closed: true };
            s.closed = true;
            await write(token, s);
            return { closed: true };
        });
    }

    /** What the phone page shows (and the computer learns that the phone opened the link). The token is the only key: no user name or other data is returned. */
    static async info(token: string) {
        const s = await read(token);
        if (!s) throw AppError.notFound('This scan link has expired. Open "Scan with phone" again on the computer.');
        if (!s.phoneSeenAt && !s.closed) {
            await withSession(token, async () => {
                const fresh = await read(token);
                if (fresh && !fresh.phoneSeenAt) { fresh.phoneSeenAt = Date.now(); await write(token, fresh); }
            });
        }
        return {
            label: s.label, mode: s.mode, closed: s.closed || (s.mode === 'single' && s.items.length > 0), items: s.items,
            expiresAt: expiresAt(s), max: PHONE_SCAN_MAX_ITEMS,
        };
    }

    /**
     * The phone adds serials. A serial already in the session is ignored; text that is not a serial (a web link or a long QR text) is
     * refused with the reason; a single-serial session takes one and ends; a full session (500) takes no more.
     */
    static async add(token: string, raw: unknown) {
        return withSession(token, async () => {
            const s = await read(token);
            if (!s) throw AppError.notFound('This scan link has expired. Open "Scan with phone" again on the computer.');
            if (s.closed || (s.mode === 'single' && s.items.length > 0)) throw AppError.conflict('This scan is finished on the computer');
            const list = (Array.isArray(raw) ? raw : [raw]).slice(0, 50).map((v) => normalizeSerial(v)).filter(Boolean);
            const added: string[] = [];
            const refused: { serial: string; reason: string }[] = [];
            let duplicates = 0;
            for (const serial of list) {
                const problem = serialFormatProblem(serial);
                if (problem) { refused.push({ serial: serial.slice(0, 64), reason: problem }); continue; }
                if (s.items.includes(serial)) { duplicates++; continue; }
                if (s.items.length >= PHONE_SCAN_MAX_ITEMS) { refused.push({ serial, reason: `The list is full (${PHONE_SCAN_MAX_ITEMS})` }); continue; }
                s.items.push(serial);
                added.push(serial);
                if (s.mode === 'single') break;
            }
            if (added.length) await write(token, s);
            return {
                added, refused, duplicates, total: s.items.length,
                closed: s.mode === 'single' && s.items.length > 0, full: s.items.length >= PHONE_SCAN_MAX_ITEMS,
            };
        });
    }
}
