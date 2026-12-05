import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync('src/services/core/report.service.ts', 'utf8').replace(/\r\n/g, '\n');

test('the monthly pipeline counts the orders billed in the month and no unfinished ones', () => {
    const pipeline = src.slice(src.indexOf('computeMonthlyPipeline(selectedDate: Date)'), src.indexOf('const funnelMap'));
    assert.match(pipeline, /sltsStatus: \{ in: \['INSTALL_CLOSED', 'COMPLETED'\] \},\n\s+AND: \[billedIn\(\{ gte: startOfM, lte: endOfDayM \}\)\]/);
    assert.doesNotMatch(pipeline, /monthHistoryIds/);
});

test('a custom analytics range starts at Sri Lanka midnight', () => {
    assert.match(src, /startDate = .*test\(customFrom\) \? getSriLankaStartOfDay/);
});
