"use client";

import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import PortalCompareTable from './order-action/PortalCompareTable';
import { PORTAL_TO_ERP_ITEM } from '@/lib/portal-material';
import { isPoleConcreted } from '@/lib/pole-tag';

interface PortalMaterials {
    existing: Array<{ code: string; name: string; quantity: number; usageType: string }>;
    saved: Array<{ code: string; name: string; quantity: number; usageType: string }>;
    lastSave: { at: string; by: string | null; reason: string | null } | null;
    fetchedAt: string | null;
    nextCheckAt: string | null;
    lastError: string | null;
    readings: Record<string, string>;
    portalStatus: string | null;
    portalStatusDate: string | null;
    log: Array<{ at: string; user: string; message: string }>;
    verifiedAt: string | null;
    verifiedBy: string | null;
    changedAfterVerify: boolean;
    items: Array<{
        code: string; description: string; quantity: number; existing: boolean; reused: boolean; isWork: boolean;
        erp: { code: string; name: string; unit: string | null } | null;
        serial?: string;
    }>;
}

const when = (value: string) => new Date(value).toLocaleString('en-GB', { timeZone: 'Asia/Colombo' });

interface UsageLine {
    quantity: number | string; usageType: string; serialNumber?: string | null;
    item?: { code?: string; name?: string; unit?: string | null } | null;
}

// items the comparison already shows (used quantity, drop wire F1)
const COMPARED_CODES = new Set([...Object.values(PORTAL_TO_ERP_ITEM), 'OSPFTA003']);

export default function PortalMaterialsPanel({ orderId, usage = [], poles = [] }: { orderId: string; usage?: UsageLine[]; poles?: Array<{ poleType: string; poleNumber: string }> }) {
    const [data, setData] = useState<PortalMaterials | null>(null);
    const [loading, setLoading] = useState(true);
    const [syncing, setSyncing] = useState(false);

    const call = useCallback(async (init?: RequestInit) => {
        const res = await fetch(init ? '/api/service-orders/portal-materials' : `/api/service-orders/portal-materials?orderId=${orderId}`, init);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error?.message || json.error || json.message || 'Request failed');
        setData(json.data ?? null);
    }, [orderId]);

    useEffect(() => {
        setLoading(true);
        setData(null);
        call().catch((err: Error) => toast.error(err.message)).finally(() => setLoading(false));
    }, [call]);

    const sync = async () => {
        setSyncing(true);
        try {
            await call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId }) });
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Material sync failed');
        } finally {
            setSyncing(false);
        }
    };

    const materials = data?.items.filter((i) => !i.isWork) ?? [];
    const work = data?.items.filter((i) => i.isWork) ?? [];
    // one table per fact: once material is saved, the comparison replaces the portal list
    const compared = materials.length > 0 && (data?.saved?.length ?? 0) > 0;
    const others = compared
        ? usage.filter((u) => u.usageType === 'USED_G1' || u.usageType === 'WASTAGE' || !COMPARED_CODES.has(u.item?.code ?? ''))
        : usage;

    return (
        <div className="space-y-4 text-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-slate-600">
                    As entered on the SLT portal. It does not change stock or invoices.
                    {data?.fetchedAt && <> Read {when(data.fetchedAt)}.</>}
                    {data?.nextCheckAt && <> Next read {when(data.nextCheckAt)}.</>}
                </p>
                <Button size="sm" onClick={sync} disabled={syncing}>
                    <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${syncing ? 'animate-spin' : ''}`} />
                    {syncing ? 'Reading the portal (up to a minute)...' : 'Material sync'}
                </Button>
            </div>
            {data?.portalStatus && <p className="text-xs text-slate-700">Portal status: <b>{data.portalStatus}</b> {/^\d/.test(data.portalStatusDate ?? "") ? data.portalStatusDate : null}</p>}
            {data?.verifiedAt && <p className="text-xs font-semibold text-blue-800">Passed by {data.verifiedBy ?? 'a user'} on {when(data.verifiedAt)}</p>}
            {data?.changedAfterVerify && <p className="text-xs font-semibold text-red-700">The portal list changed after it was passed. Check it again.</p>}
            {data?.lastError && <p className="text-xs font-semibold text-red-700">Last read failed: {data.lastError}</p>}

            {loading ? <p className="text-xs text-slate-600">Loading...</p> : !data?.fetchedAt ? (
                <p className="text-xs text-slate-600">Not read from the portal yet.</p>
            ) : compared ? null : materials.length === 0 ? (
                <p className="text-xs text-slate-600">The portal showed no material for this order.</p>
            ) : (
                <table className="w-full text-xs border border-slate-200">
                    <thead>
                        <tr className="bg-slate-100 text-slate-900 text-left">
                            <th className="p-2">Portal code</th><th className="p-2">ERP item</th><th className="p-2 text-right">Quantity</th><th className="p-2">Note</th>
                        </tr>
                    </thead>
                    <tbody>
                        {materials.map((line) => (
                            <tr key={`${line.code}-${line.serial ?? ''}`} className="border-t border-slate-200 bg-white">
                                <td className="p-2"><span className="font-mono font-semibold">{line.code}</span><div className="text-slate-600">{line.description}{line.serial ? ` no. ${line.serial}` : ''}</div></td>
                                <td className="p-2">{line.erp ? <>{line.erp.name}<div className="font-mono text-slate-600">{line.erp.code}</div></> : <span className="text-amber-800">Not mapped</span>}</td>
                                <td className="p-2 text-right font-semibold">{line.quantity} {line.erp?.unit ?? ''}</td>
                                <td className="p-2">{[line.existing && 'Existing', line.reused && 'Reused'].filter(Boolean).join(', ')}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}

            {data && compared && (
                <div className="space-y-1">
                    <h4 className="text-xs font-bold text-slate-900">i-Shamp against the saved ERP material</h4>
                    <PortalCompareTable lines={data.items} saved={data.saved} />
                    {data.lastSave && (
                        <p className="text-xs text-slate-700">
                            Saved by {data.lastSave.by ?? 'a user'} on {when(data.lastSave.at)}.
                            {data.lastSave.reason && <> Reason for difference: <b>{data.lastSave.reason}</b></>}
                        </p>
                    )}
                </div>
            )}

            {others.length > 0 && (
                <div className="space-y-1">
                    <h4 className="text-xs font-bold text-slate-900">{compared ? 'Other saved ERP material' : 'Saved ERP material'}</h4>
                    <table className="w-full text-xs border border-slate-200">
                        <thead>
                            <tr className="text-left">
                                {['Item', 'Type', 'Quantity'].map((h) => <th key={h} className="!bg-slate-100 !text-slate-900 p-2">{h}</th>)}
                            </tr>
                        </thead>
                        <tbody>
                            {others.map((u, i) => (
                                <tr key={i} className="border-t border-slate-200 bg-white">
                                    <td className="p-2">{u.item?.name ?? 'Unknown item'}<div className="font-mono text-slate-600">{u.item?.code}{u.serialNumber ? ` · SN ${u.serialNumber}` : ''}</div></td>
                                    <td className="p-2">{({ USED: 'Used', USED_F1: 'Drop wire F1', USED_G1: 'Drop wire G1', WASTAGE: 'Wastage', PORTAL_SYNC: 'Portal sync' } as Record<string, string>)[u.usageType] ?? u.usageType}</td>
                                    <td className="p-2 font-semibold">{Number(u.quantity)} {u.item?.unit ?? ''}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {poles.length > 0 && (
                <p className="text-xs text-slate-900">
                    <b>Saved poles ({poles.filter((p) => isPoleConcreted(p.poleType)).length} of {poles.length} concreted):</b>{' '}
                    {poles.map((p) => `${p.poleType.split('|')[0]} ${p.poleNumber}${isPoleConcreted(p.poleType) ? ' (concreted)' : ''}`).join(', ')}
                </p>
            )}

            {data && data.existing?.length > 0 && (
                <p className="text-xs text-slate-900">
                    <b>Marked Existing (not counted):</b> {data.existing.map((e) => `${e.name} x ${e.quantity}`).join(', ')}
                </p>
            )}

            {work.length > 0 && (
                <p className="text-xs text-slate-700">Work entries: {work.map((w) => `${w.description || w.code} x ${w.quantity}`).join(', ')}</p>
            )}
            {data && data.log?.length > 0 && (
                <div>
                    <h4 className="text-xs font-bold text-slate-900 mb-1">Portal log</h4>
                    <ul className="text-xs text-slate-700 space-y-0.5">
                        {data.log.map((entry, i) => <li key={i}><span className="font-mono">{entry.at}</span> · {entry.user} · {entry.message}</li>)}
                    </ul>
                </div>
            )}
            {data && Object.keys(data.readings).length > 0 && (
                <p className="text-xs text-slate-700">Drop wire fields: {Object.entries(data.readings).map(([k, v]) => `${k} = ${v}`).join(', ')}</p>
            )}
        </div>
    );
}
