"use client";

import React from 'react';
import { composePoleTag, parsePoleTag, type PoleManufacturer } from '@/lib/pole-tag';

/** Pole tag entry: the maker's prefix is picked, the number typed; LL is added. */
export default function PoleTagInput({ value, makers, onChange }: { value: string; makers: PoleManufacturer[]; onChange: (tag: string) => void }) {
    const { prefix, number } = parsePoleTag(value);
    const box = 'h-8 rounded border border-slate-300 bg-white px-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
    return (
        <div className="flex flex-1 flex-wrap items-center gap-1.5">
            <select aria-label="Pole manufacturer prefix" className={box} value={prefix} onChange={(e) => onChange(composePoleTag(e.target.value, number))}>
                <option value="">Pole manufacturer...</option>
                {makers.map((m) => <option key={m.prefix} value={m.prefix}>{m.prefix} ({m.name})</option>)}
                {prefix && !makers.some((m) => m.prefix === prefix) && <option value={prefix}>{prefix}</option>}
            </select>
            <input aria-label="Pole number" inputMode="numeric" placeholder="Number" className={`${box} w-28 font-mono`} value={number}
                onChange={(e) => onChange(composePoleTag(prefix, e.target.value.replace(/\D/g, '')))} />
            <span className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                {prefix && number ? value : 'Choose the manufacturer and type the number'}
            </span>
            {makers.length === 0 && <span className="text-xs font-semibold text-red-700">An administrator must add the pole manufacturers first (Pole Manufacturers page).</span>}
        </div>
    );
}
