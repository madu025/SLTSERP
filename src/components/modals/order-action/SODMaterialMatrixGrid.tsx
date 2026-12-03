"use client";

import React, { useMemo, useState } from "react";
import { RotateCcw, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import {
    SOD_STANDARD_MATRIX_CONFIG,
    MATRIX_CATEGORIES,
    SODMatrixItemConfig,
    matrixItemAllowsWastage,
    wastageKeyFor
} from "@/config/sod-matrix-config";

/** What the selected contractor holds (usable = backed by batches), keyed by upper-case item code. */
export type StockByCode = Record<string, { quantity: number; usable: number; unit?: string }>;
/** What SLT reported for this order, keyed by upper-case item code. */
export type SltByCode = Record<string, { quantity: number }>;

interface SODMaterialMatrixGridProps {
    matrixValues: Record<string, string>;
    onUpdateMatrixValue: (key: string, val: string) => void;
    poleNumber: string;
    onUpdatePoleNumber: (val: string) => void;
    onReset?: () => void;
    materialSource?: string;
    dropWireDistance?: number | null;
    stockByCode?: StockByCode;
    contractorSelected?: boolean;
    sltByCode?: SltByCode;
    sltReceivedAt?: string | null;
    sltLoaded?: boolean;
    /** the assumed opening balance rule is on: a quantity above the contractor's stock is accepted as material already held */
    assumedOpening?: boolean;
    /** Existing = already at the premises: recorded, not taken from the contractor's stock */
    isExisting?: (key: string) => boolean;
    onToggleExisting?: (key: string, existing: boolean) => void;
}

const num = (v: string | undefined) => parseFloat(v || "0") || 0;

/** Totals the completion form shows in its footer (drop wire, poles, items used, a missing pole number). */
export function matrixSummary(matrixValues: Record<string, string>, poleNumber: string) {
    const f1 = num(matrixValues["F1"]);
    const g1 = num(matrixValues["G1"]);
    const totalPoles = num(matrixValues["PLC_5_6_CE"]) + num(matrixValues["PLC_6_7_CE"]) + num(matrixValues["PLC_8"]);
    const usedItems = SOD_STANDARD_MATRIX_CONFIG.filter((i) => !i.isPoleNumber && num(matrixValues[i.key]) > 0).length;
    return { f1, g1, totalDw: f1 + g1, totalPoles, usedItems, poleNumberMissing: totalPoles > 0 && !poleNumber.trim() };
}

/**
 * The standard SOD material list as one compact table: item, used, wastage (only for items that can have wastage). Grouped by
 * category; a search box and "Only used items" keep it short. What the contractor holds and what SLT reported show under the item.
 */
export function SODMaterialMatrixGrid({
    matrixValues,
    onUpdateMatrixValue,
    poleNumber,
    onUpdatePoleNumber,
    onReset,
    dropWireDistance,
    stockByCode,
    contractorSelected = false,
    sltByCode,
    sltReceivedAt,
    sltLoaded = false,
    assumedOpening = false,
    isExisting,
    onToggleExisting
}: SODMaterialMatrixGridProps) {
    const [query, setQuery] = useState("");
    const [onlyUsed, setOnlyUsed] = useState(false);
    const pick = <T,>(map: Record<string, T> | undefined, item: SODMatrixItemConfig): T | undefined =>
        map?.[item.companyCode.toUpperCase()] ?? map?.[item.sltCode.toUpperCase()];
    const summary = useMemo(() => matrixSummary(matrixValues, poleNumber), [matrixValues, poleNumber]);

    const q = query.trim().toLowerCase();
    const visible = (item: SODMatrixItemConfig) => {
        if (item.isPoleNumber) return summary.totalPoles > 0;
        const used = num(matrixValues[item.key]) + num(matrixValues[wastageKeyFor(item.key)]) > 0;
        if (onlyUsed && !used) return false;
        if (!q) return true;
        return `${item.name} ${item.header} ${item.companyCode} ${item.sltCode}`.toLowerCase().includes(q);
    };

    const cell = "h-8 w-20 rounded border px-2 text-right font-mono text-sm tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700";

    return (
        <div className="space-y-2">
            {sltLoaded && (
                <p className={cn("rounded border px-2.5 py-1.5 text-xs", sltReceivedAt ? "border-amber-300 bg-amber-50 text-amber-950" : "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300")}>
                    {sltReceivedAt
                        ? <>SLT data received on {new Date(sltReceivedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}. It is shown under each item as &quot;SLT&quot;; enter what was actually used.</>
                        : <>No SLT data has been received for this order yet.</>}
                </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
                <label className="relative min-w-[180px] flex-1">
                    <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                    <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find an item" aria-label="Find a material item"
                        className="h-8 w-full rounded border border-slate-300 bg-white pl-7 pr-2 text-sm text-slate-900 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" />
                </label>
                <label className="flex items-center gap-1.5 text-sm text-slate-800 dark:text-slate-200">
                    <input type="checkbox" checked={onlyUsed} onChange={(e) => setOnlyUsed(e.target.checked)} className="h-3.5 w-3.5" />
                    Only used items
                </label>
                {onReset && (
                    <button type="button" onClick={onReset} title="Clear every quantity entered in this list"
                        className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
                        <RotateCcw className="h-3 w-3" />Clear all
                    </button>
                )}
            </div>

            <div className="overflow-x-auto rounded border border-slate-200 dark:border-slate-700">
                <table className="sod-material w-full border-collapse text-sm">
                    <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                            <th className="px-2.5 py-1.5">Item</th>
                            <th className="w-24 px-2 py-1.5 text-right">Used</th>
                            <th className="w-16 px-2 py-1.5 text-center" title="Tick when the material was already there: recorded only, not counted">Existing</th>
                            <th className="w-24 px-2 py-1.5 text-right">Wastage</th>
                        </tr>
                    </thead>
                    {MATRIX_CATEGORIES.map((cat) => {
                        const items = SOD_STANDARD_MATRIX_CONFIG.filter((i) => i.category === cat.id).filter(visible);
                        if (items.length === 0) return null;
                        const note = cat.id === "CABLES"
                            ? `Drop wire ${summary.totalDw} m${dropWireDistance ? ` (portal distance ${dropWireDistance} m)` : ""}`
                            : cat.id === "POLES" && summary.totalPoles > 0 ? `${summary.totalPoles} pole(s)` : "";
                        return (
                            <tbody key={cat.id}>
                                <tr className="border-b border-slate-200 bg-slate-100/70 dark:border-slate-700 dark:bg-slate-800/60">
                                    <th colSpan={4} className="px-2.5 py-1 text-left text-xs font-semibold text-slate-900 dark:text-slate-100">
                                        {cat.label}
                                        {note && <span className="ml-2 font-normal text-slate-700 dark:text-slate-300">{note}</span>}
                                    </th>
                                </tr>
                                {items.map((item) => {
                                    if (item.isPoleNumber) {
                                        return (
                                            <tr key={item.key} className="border-b border-slate-100 dark:border-slate-800">
                                                <td className="px-2.5 py-1">
                                                    <span className="font-medium text-slate-900 dark:text-slate-100">{item.name}</span>
                                                    <span className={cn("ml-2 text-xs", summary.poleNumberMissing ? "font-semibold text-red-700 dark:text-red-400" : "text-slate-600 dark:text-slate-400")}>
                                                        {summary.poleNumberMissing ? "Required when a pole is erected" : item.header}
                                                    </span>
                                                </td>
                                                <td colSpan={3} className="px-2 py-1">
                                                    <input value={poleNumber} onChange={(e) => onUpdatePoleNumber(e.target.value.toUpperCase())} placeholder={item.placeholder} aria-label={item.name}
                                                        className={cn("h-8 w-full rounded border px-2 font-mono text-sm uppercase", summary.poleNumberMissing ? "border-red-600 bg-red-50 dark:bg-red-950/40" : "border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900")} />
                                                </td>
                                            </tr>
                                        );
                                    }
                                    const value = matrixValues[item.key] || "";
                                    const wKey = wastageKeyFor(item.key);
                                    const wastage = matrixValues[wKey] || "";
                                    const used = num(value) > 0 || num(wastage) > 0;
                                    const stock = pick(stockByCode, item);
                                    const slt = pick(sltByCode, item);
                                    const existing = !!isExisting?.(item.key);
                                    const entered = (existing ? 0 : num(value)) + num(wastage);
                                    const over = contractorSelected && entered > 0 && (!stock || entered > stock.usable);
                                    return (
                                        <tr key={item.key} className={cn("border-b border-slate-100 dark:border-slate-800", used && "bg-blue-50/60 dark:bg-blue-950/30")}>
                                            <td className="px-2.5 py-1">
                                                <div className="flex flex-wrap items-baseline gap-x-2">
                                                    <span className="font-medium text-slate-900 dark:text-slate-100">{item.name}</span>
                                                    <span className="font-mono text-xs text-slate-600 dark:text-slate-400">{item.header}</span>
                                                    <span className="text-xs text-slate-600 dark:text-slate-400">{item.unit}</span>
                                                </div>
                                                {(contractorSelected || slt) && (
                                                    <div className="flex flex-wrap gap-x-3 text-xs">
                                                        {contractorSelected && (
                                                            <span className={over ? (assumedOpening ? "font-semibold text-amber-800 dark:text-amber-300" : "font-semibold text-red-700 dark:text-red-400") : "text-slate-600 dark:text-slate-400"}>
                                                                {stock ? `In hand ${stock.usable} ${item.unit}` : "Not in contractor stock"}
                                                                {over && (assumedOpening
                                                                    ? `: ${Math.round((entered - (stock?.usable ?? 0)) * 10000) / 10000} ${item.unit} will be taken as the contractor's opening balance`
                                                                    : stock ? ": More than the contractor holds" : "")}
                                                            </span>
                                                        )}
                                                        {slt && <span className="font-semibold text-amber-800 dark:text-amber-300">SLT {slt.quantity}</span>}
                                                    </div>
                                                )}
                                            </td>
                                            <td className="px-2 py-1 text-right">
                                                <input type="number" min="0" step={item.step || "1"} inputMode="decimal" value={value} placeholder="0" aria-label={`${item.name} used`}
                                                    onFocus={(e) => e.target.select()} onChange={(e) => onUpdateMatrixValue(item.key, e.target.value)}
                                                    className={cn(cell, num(value) > 0 ? "border-blue-700 bg-white font-semibold text-slate-900 dark:bg-slate-950 dark:text-slate-100" : "border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100")} />
                                            </td>
                                            <td className="px-2 py-1 text-center">
                                                {item.usageType !== "WASTAGE" && (
                                                    <input type="checkbox" checked={existing} disabled={!(num(value) > 0)} aria-label={`${item.name} existing`}
                                                        onChange={(e) => onToggleExisting?.(item.key, e.target.checked)} className="h-4 w-4 accent-blue-700 disabled:opacity-40" />
                                                )}
                                            </td>
                                            <td className="px-2 py-1 text-right">
                                                {matrixItemAllowsWastage(item) ? (
                                                    <input type="number" min="0" step={item.step || "1"} inputMode="decimal" value={wastage} placeholder="0" aria-label={`${item.name} wastage`}
                                                        onFocus={(e) => e.target.select()} onChange={(e) => onUpdateMatrixValue(wKey, e.target.value)}
                                                        className={cn(cell, num(wastage) > 0 ? "border-amber-700 bg-amber-50 font-semibold text-amber-950" : "border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100")} />
                                                ) : <span className="text-xs text-slate-500">–</span>}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        );
                    })}
                </table>
                {SOD_STANDARD_MATRIX_CONFIG.filter(visible).length === 0 && (
                    <p className="px-3 py-4 text-sm text-slate-700 dark:text-slate-300">{onlyUsed ? "No quantities entered yet. Clear \"Only used items\" to see the whole list." : `No item matches "${query}".`}</p>
                )}
            </div>
        </div>
    );
}
