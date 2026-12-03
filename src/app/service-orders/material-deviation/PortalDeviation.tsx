"use client";

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { toErrorText } from '@/lib/error-text';

interface Row {
    orderId: string; soNum: string; rtom: string | null; completedDate: string | null; contractor: string | null;
    item: string; code: string; portalQty: number; erpQty: number; difference: number; g1: number; wastage: number;
    changedAfterSave: boolean; enteredBy: string | null; savedAt: string | null; reason: string | null;
}
interface Report {
    summary: { portalRead: number; portalWithMaterial: number; notEnteredInErp: number; compared: number; differing: number };
    rows: Row[];
}

const date = (v: string | null) => (v ? new Date(v).toLocaleDateString('en-GB', { timeZone: 'Asia/Colombo' }) : '');
const HEAD = ['SO number', 'RTOM', 'Date', 'Contractor', 'Item', 'i-Shamp', 'ERP', 'Difference', 'G1', 'Wastage', 'Entered by', 'Reason', 'Portal changed after save'];
const cells = (r: Row) => [r.soNum, r.rtom ?? '', date(r.completedDate), r.contractor ?? '', r.item, r.portalQty, r.erpQty, r.difference, r.g1, r.wastage, r.enteredBy ?? '', r.reason ?? '', r.changedAfterSave ? 'Yes' : ''];

export default function PortalDeviation() {
    const [data, setData] = useState<Report | null>(null);
    const [from, setFrom] = useState('2026-12-01');
    const [to, setTo] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);

    const load = useCallback(async (f: string, t: string) => {
        setLoading(true);
        setError('');
        try {
            const res = await fetch(`/api/service-orders/material-deviation/portal?from=${f}&to=${t}`);
            const json = await res.json();
            if (!res.ok) throw new Error(toErrorText(json?.error ?? json) || 'Unable to load the report');
            setData(json.data ?? json);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to load the report');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { load('2026-12-01', ''); }, [load]);

    const exportCsv = () => {
        // a leading = + - @ would run as a formula in Excel
        const safe = (v: unknown) => {
            const s = String(v);
            return `"${(typeof v === 'string' && /^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
        };
        const csv = [HEAD, ...(data?.rows ?? []).map(cells)].map((line) => line.map(safe).join(',')).join('\r\n');
        const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `ishamp-vs-erp-material-${from}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const byPerson = Object.entries((data?.rows ?? []).reduce<Record<string, { more: number; less: number }>>((acc, r) => {
        const key = r.enteredBy ?? 'Not recorded';
        acc[key] ??= { more: 0, less: 0 };
        if (r.difference > 0) acc[key].more++; else acc[key].less++;
        return acc;
    }, {})).sort((a, b) => b[1].more + b[1].less - a[1].more - a[1].less);

    return (
        <section className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 text-slate-900">
            <div className="flex flex-wrap items-end gap-2">
                <div className="mr-auto">
                    <h2 className="text-base font-bold">i-Shamp vs ERP material</h2>
                    <p className="text-xs text-slate-600">Orders install-closed from 1 December 2026. G1 and wastage are typed by hand and are not counted as a difference.</p>
                </div>
                <label className="text-xs">From<input type="date" min="2026-12-01" value={from} onChange={(e) => setFrom(e.target.value)} className="block rounded border border-slate-300 bg-white px-2 py-1 text-slate-900" /></label>
                <label className="text-xs">To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="block rounded border border-slate-300 bg-white px-2 py-1 text-slate-900" /></label>
                <Button size="sm" onClick={() => load(from, to)} disabled={loading}>{loading ? 'Loading...' : 'Show'}</Button>
                <Button size="sm" variant="outline" onClick={exportCsv} disabled={!data?.rows.length}>Export CSV</Button>
            </div>
            {error && <p className="text-sm text-red-700">{error}</p>}
            {data && (
                <>
                    <p className="text-sm">
                        Read from i-Shamp <b>{data.summary.portalRead}</b> · with material <b>{data.summary.portalWithMaterial}</b> · not entered in ERP <b>{data.summary.notEnteredInErp}</b> · compared <b>{data.summary.compared}</b> · different <b className="text-red-700">{data.summary.differing}</b>
                    </p>
                    {byPerson.length > 0 && (
                        <p className="text-xs text-slate-700">By person (lines more / less than i-Shamp): {byPerson.map(([name, n]) => `${name} ${n.more} / ${n.less}`).join(' · ')}</p>
                    )}
                    <div className="overflow-x-auto">
                        <table className="w-full text-xs border border-slate-200">
                            <thead>
                                <tr className="bg-slate-100 text-left">{HEAD.map((h) => <th key={h} className="p-2 text-slate-900">{h}</th>)}</tr>
                            </thead>
                            <tbody>
                                {data.rows.length === 0 && <tr><td colSpan={HEAD.length} className="p-3 text-slate-600">No differences in this period.</td></tr>}
                                {data.rows.slice(0, 500).map((r) => (
                                    <tr key={`${r.orderId}-${r.code}`} className="border-t border-slate-200">
                                        {cells(r).map((value, i) => (
                                            <td key={i} className={`p-2 ${i === 7 ? `font-bold ${r.difference > 0 ? 'text-red-700' : 'text-amber-800'}` : ''}`}>
                                                {i === 7 && r.difference > 0 ? `+${value}` : value}
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {data.rows.length > 500 && <p className="text-xs text-slate-600">First 500 lines shown; export for all {data.rows.length}.</p>}
                </>
            )}
        </section>
    );
}
