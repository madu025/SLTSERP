"use client";

import React from 'react';
import { compareMaterial } from '@/lib/portal-material-deviation';

export interface PortalCompareLine {
    code: string; description: string; quantity: number; existing: boolean; reused: boolean; isWork: boolean;
    erp: { code: string; name: string } | null;
    serial?: string;
}

interface Props {
    lines: PortalCompareLine[];
    /** What is typed in the form, or what is saved on the order. */
    saved: Array<{ code: string; name: string; quantity: number; usageType: string }>;
}

/** Each i-Shamp line (New or Existing) beside the ERP quantity; a difference is marked. */
export default function PortalCompareTable({ lines, saved }: Props) {
    // one row per item and New / Existing: two poles of one type are two portal lines
    const materials = [...lines.filter((l) => !l.isWork).reduce((map, l) => {
        const key = `${l.code}-${l.existing}`;
        const row = map.get(key);
        const serials = [row?.serial, l.serial].filter(Boolean).join(', ');
        return map.set(key, { ...l, quantity: l.quantity + (row?.quantity ?? 0), serial: serials || undefined });
    }, new Map<string, PortalCompareLine>()).values()];
    if (materials.length === 0) return null;
    const { differences } = compareMaterial(materials, saved);
    // ERP items the portal can report but did not (or only as existing)
    const extra = differences.filter((d) => !materials.some((l) => !l.existing && l.erp?.code === d.code));
    const rows = [
        ...materials.map((line) => {
            const difference = line.existing ? undefined : differences.find((d) => d.code === line.erp?.code);
            return {
                key: `${line.code}-${line.existing}`,
                name: `${line.erp?.name ?? line.description ?? line.code}${line.serial ? ` (pole no. ${line.serial})` : ''}`,
                type: line.existing ? 'Existing' : line.reused ? 'New (re-used)' : 'New',
                portal: line.quantity,
                erp: line.existing ? 'Not counted' : !line.erp ? 'Not mapped' : difference ? difference.erpQty : line.quantity,
                changed: !!difference,
            };
        }),
        ...extra.map((d) => ({
            key: d.code, name: saved.find((s) => s.code === d.code)?.name ?? d.code,
            type: 'Not in i-Shamp', portal: 0, erp: d.erpQty, changed: true,
        })),
    ];

    return (
        <table className="w-full text-xs border border-slate-300">
            <thead>
                <tr className="text-left">
                    {['i-Shamp material', 'Type', 'i-Shamp', 'ERP'].map((h) => (
                        <th key={h} className="!bg-slate-100 !text-slate-900 px-2 py-1">{h}</th>
                    ))}
                </tr>
            </thead>
            <tbody>
                {rows.map((r) => (
                    <tr key={r.key} className={`border-t border-slate-300 text-slate-900 ${r.changed ? 'bg-amber-100' : 'bg-white'}`}>
                        <td className="px-2 py-1">{r.name}</td>
                        <td className={`px-2 py-1 ${r.type === 'Existing' ? 'font-bold text-blue-800' : ''}`}>{r.type}</td>
                        <td className="px-2 py-1 font-semibold">{r.portal}</td>
                        <td className="px-2 py-1 font-semibold">{r.erp}{r.changed && <span className="ml-1 text-amber-900">(changed)</span>}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
