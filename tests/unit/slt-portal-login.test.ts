import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openSecret, sealSecret } from '@/lib/secret-box';

test('a sealed secret opens with the same key only and never holds the plain text', () => {
    const before = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'unit-test-key-one';
    const sealed = sealSecret('portal-pass-123');
    assert.doesNotMatch(sealed, /portal-pass/);
    assert.equal(openSecret(sealed), 'portal-pass-123');
    process.env.JWT_SECRET = 'unit-test-key-two';
    assert.equal(openSecret(sealed), null);
    process.env.JWT_SECRET = before;
});

test('the portal login is admin only, never returns the password, and a refused login alerts administrators', () => {
    const route = readFileSync('src/app/api/admin/system/slt-portal/route.ts', 'utf8');
    assert.equal(route.match(/permissions: \[RBAC_PERMISSIONS\.ADMIN_RBAC\]/g)?.length, 2);
    const service = readFileSync('src/services/slt/slt-portal-auth.service.ts', 'utf8');
    const status = service.slice(service.indexOf('static async getStatus'), service.indexOf('static async saveCredentials'));
    assert.doesNotMatch(status, /password:/);
    assert.match(service, /audience: 'ADMINISTRATORS'/);
    assert.match(service, /REFUSED_BACKOFF_MS/);
});

test('sign-in follows the portal form and is proved on a page that needs a session; the search does not depend on it', () => {
    const service = readFileSync('src/services/slt/slt-portal-auth.service.ts', 'utf8');
    assert.match(service, /iShamp\/auth'/);
    assert.match(service, /token, username: input\.username/);
    assert.match(service, /SIGNED_IN_PAGE = 'https:\/\/serviceportal\.slt\.lk\/iShamp\/contr\/index'/);
    const sync = readFileSync('src/services/service-order/sod.sync.service.ts', 'utf8');
    assert.match(sync, /searchByCircuit\(order\.voiceNumber!, cookie \?\? ''\)/);
    assert.match(readFileSync('src/services/admin/prometheus.service.ts', 'utf8'), /slts_portal_login_failed/);
});
