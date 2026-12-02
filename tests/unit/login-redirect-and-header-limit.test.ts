import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the server accepts a large Cookie header (more than the 16 KB default), so a browser with many cookies can still open /login', () => {
    const docker = readFileSync('Dockerfile', 'utf8');
    assert.match(docker, /CMD \["node", "--max-http-header-size=65536", "server\.js"\]/);
});

test('an expired session goes to the plain login page; the message travels in a one-time flag, and old ?session=expired links still show it', () => {
    const manager = readFileSync('src/components/SessionManager.tsx', 'utf8');
    assert.doesNotMatch(manager, /sessionParam/);
    assert.match(manager, /localStorage\.setItem\('login_notice', 'session-ended'\)/);
    assert.match(manager, /const targetLogin = isContractor \? '\/contractor\/login' : '\/login';/);
    const login = readFileSync('src/app/login/page.tsx', 'utf8');
    assert.match(login, /searchParams\.get\('session'\) === 'expired' \|\| sessionEnded/);
    assert.match(login, /localStorage\.removeItem\('login_notice'\)/);
});

test('the sidebar sync badge reads the last finished sweep from the sync log, not only the old queue-all job', () => {
    const src = readFileSync('src/services/admin/system.service.ts', 'utf8');
    assert.match(src, /feed: 'RTOM_SWEEP', finishedAt: \{ not: null \}/);
    assert.match(src, /staleAfterMs = 15 \* 60 \* 1000/);
});
