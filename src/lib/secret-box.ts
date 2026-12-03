import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Encrypts a secret kept in the database (AES-256-GCM). The key is derived from JWT_SECRET, so a copy of the database
 * alone does not reveal it. If JWT_SECRET is changed, saved secrets can no longer be read and must be entered again.
 */
function key(): Buffer {
    const base = process.env.JWT_SECRET;
    if (!base) throw new Error('JWT_SECRET is not set; secrets cannot be encrypted');
    return createHash('sha256').update(`sltserp:secret-box:v1:${base}`).digest();
}

export function sealSecret(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(), iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

/** null when the value is damaged or was sealed with another key. */
export function openSecret(sealed: string): string | null {
    try {
        const [version, iv, tag, data] = sealed.split('.');
        if (version !== 'v1') return null;
        const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'), { authTagLength: 16 });
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
        return null;
    }
}
