import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p: string) => fs.readFileSync(p, 'utf8');

test('dashboard open-order counts use the Pending list rule, not the portal status INPROGRESS alone', () => {
    const s = read('src/services/service-order/sod-dashboard.service.ts');
    assert.ok(!/sltsStatus: 'INPROGRESS', receivedDate/.test(s));
    assert.match(s, /const openWhere: Prisma\.ServiceOrderWhereInput/);
});

test('completion counts read the portal status as well as the work status', () => {
    const perf = read('src/services/service-order/sod-performance.service.ts');
    assert.ok(!/WHERE (so\.)?"status"::text = ANY\(\$1::text\[\]\) AND/.test(perf));
    const health = read('src/services/core/company-health.service.ts');
    assert.ok(!/status: DONE, completedDate/.test(health));
    assert.match(health, /"sltsStatus"::text = ANY\(\$1::text\[\]\)/);
});
