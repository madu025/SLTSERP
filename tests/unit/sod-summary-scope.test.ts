import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync('src/services/service-order/sod.query.service.ts', 'utf8');

test('every summary card query counts inside the page scope, so a card never counts orders its list would not show', () => {
    const run = src.slice(src.indexOf('// Run queries'));
    assert.ok(src.includes('summaryScopedWhere'));
    assert.ok(!/where: summaryWhereClause/.test(run), 'metrics must not use the unscoped clause');
    assert.ok(!/\.\.\.summaryWhereClause,/.test(run), 'metrics must not spread the unscoped clause');
});

test('the Not on portal list card uses the list month window', () => {
    assert.match(src, /filter === 'pending' && month && year \? \{ createdAt:/);
});

test('list filters use the same values the cards count: PAT_REJECTED spelling and the portal status', () => {
    assert.match(src, /opmcPatStatus: \{ in: \['REJECTED', 'PAT_REJECTED'\] \}/);
    assert.match(src, /hoPatStatus: \{ in: \['REJECTED', 'PAT_REJECTED'\] \}/);
    assert.match(src, /\['PENDING', 'INPROGRESS', 'ASSIGNED', 'PROV_CLOSED'\]\.includes\(statusFilter\)/);
    const cards = fs.readFileSync('src/app/service-orders/work-order/components/SODSummary.tsx', 'also'.length ? 'utf8' : 'utf8');
    assert.ok(!/patBreakdown\?\.(opmc|ho|slt)\?\.(REJECTED|APPROVED)/.test(cards), 'cards must count PAT_REJECTED / PAT_PASSED');
});
