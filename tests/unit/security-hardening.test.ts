import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('every response carries HSTS and a Permissions-Policy that keeps the camera for the app and blocks the rest', () => {
    const src = readFileSync('src/middleware.ts', 'utf8');
    assert.match(src, /'Strict-Transport-Security': 'max-age=31536000'/);
    assert.match(src, /'Permissions-Policy': 'camera=\(self\)[^']*microphone=\(\)/);
    assert.match(src, /for \(const \[key, value\] of Object\.entries\(transportHeaders\)\) response\.headers\.set\(key, value\);/);
});

test('the public health answer holds no internals: details need the operator token', () => {
    const src = readFileSync('src/app/api/health/route.ts', 'utf8');
    assert.match(src, /timingSafeEqual\(given, expected\)/);
    assert.match(src, /: \{ status: report\.status, timestamp: report\.timestamp, services: \{ database: report\.services\.database \} \};/);
    assert.doesNotMatch(src, /Response\.json\(report,/);
});

test('mail is only sent over a verified TLS certificate unless the exception is set on purpose', () => {
    const src = readFileSync('src/services/notification/email.service.ts', 'utf8');
    assert.match(src, /rejectUnauthorized: process\.env\.SMTP_ALLOW_INVALID_CERT !== 'true'/);
    assert.doesNotMatch(src, /rejectUnauthorized: false/);
});
