"use client";

import React from "react";
import { ChevronDown, ChevronUp, Download, FileSpreadsheet, Plus, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface Summary {
    totalSod: number;
    contractorAssigned: number;
    appointments: number;
    statusBreakdown: Record<string, number>;
}

const STATUS_PARTS: Array<{ key: string; label: string; bar: string; dot: string }> = [
    { key: "ASSIGNED", label: "Assigned", bar: "bg-violet-600", dot: "bg-violet-600" },
    { key: "INPROGRESS", label: "In progress", bar: "bg-amber-500", dot: "bg-amber-500" },
    { key: "PROV_CLOSED", label: "Prov closed", bar: "bg-blue-600", dot: "bg-blue-600" },
];

/** The queue at a glance: how many wait, how they split by status (click a status to list only those), and the gaps. */
export function PendingOverview({ summary, missingCount, statusFilter, onPickStatus }: {
    summary: Summary;
    missingCount: number;
    statusFilter: string;
    onPickStatus: (status: string) => void;
}) {
    const parts = STATUS_PARTS.map((p) => ({ ...p, count: summary.statusBreakdown?.[p.key] || 0 }));
    const split = parts.reduce((sum, p) => sum + p.count, 0);

    return (
        <section aria-label="Pending orders overview" className="flex flex-col gap-4 rounded-xl border border-border/50 bg-card px-4 py-3 lg:flex-row lg:items-center lg:gap-8">
            <div className="shrink-0">
                <div className="text-3xl font-bold tabular-nums leading-none text-foreground">{(summary.totalSod || 0).toLocaleString("en-GB")}</div>
                <div className="mt-1 text-xs text-slate-700 dark:text-slate-300">orders waiting for work</div>
            </div>

            <div className="min-w-0 flex-1">
                <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700" role="img"
                    aria-label={parts.map((p) => `${p.label} ${p.count}`).join(", ")}>
                    {split > 0 && parts.map((p) => p.count > 0 && <span key={p.key} className={p.bar} style={{ width: `${(p.count / split) * 100}%` }} />)}
                </div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                    {parts.map((p) => {
                        const on = statusFilter === p.key;
                        return (
                            <button key={p.key} type="button" aria-pressed={on} onClick={() => onPickStatus(on ? "DEFAULT" : p.key)}
                                title={on ? "Back to the work list" : `List only ${p.label.toLowerCase()} orders`}
                                className={`inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-foreground hover:bg-slate-200/70 dark:hover:bg-slate-700/60 ${on ? "bg-slate-200 font-semibold dark:bg-slate-700" : ""}`}>
                                <span className={`h-2 w-2 rounded-full ${p.dot}`} aria-hidden />
                                {p.label} <span className="font-semibold tabular-nums">{p.count.toLocaleString("en-GB")}</span>
                            </button>
                        );
                    })}
                </div>
            </div>

            <dl className="flex shrink-0 gap-6 text-xs">
                <div>
                    <dt className="text-slate-700 dark:text-slate-300">With a team</dt>
                    <dd className="mt-0.5 text-lg font-bold tabular-nums text-foreground">{(summary.contractorAssigned || 0).toLocaleString("en-GB")}</dd>
                </div>
                <div>
                    <dt className="text-slate-700 dark:text-slate-300">Appointments</dt>
                    <dd className="mt-0.5 text-lg font-bold tabular-nums text-foreground">{(summary.appointments || 0).toLocaleString("en-GB")}</dd>
                </div>
                <div>
                    <dt className="text-slate-700 dark:text-slate-300">Missing from portal</dt>
                    <dd className={`mt-0.5 text-lg font-bold tabular-nums ${missingCount > 0 ? "text-rose-800 dark:text-rose-300" : "text-foreground"}`}>{missingCount.toLocaleString("en-GB")}</dd>
                </div>
            </dl>
        </section>
    );
}

interface Opmc { id: string; rtom: string }

const STATUS_CHOICES: Array<{ value: string; label: string; title: string }> = [
    { value: "DEFAULT", label: "Work list", title: "The orders that still need work" },
    { value: "ALL", label: "Every status", title: "All orders, whatever the status" },
    { value: "ASSIGNED", label: "Assigned", title: "Only assigned orders" },
    { value: "INPROGRESS", label: "In progress", title: "Only orders in progress" },
    { value: "PROV_CLOSED", label: "Prov closed", title: "Only provisioning-closed orders" },
];

/** Where, what and how to look: area, search, status, material, offline; and the list's actions. */
export function PendingToolbar(props: {
    title: string;
    showOverview: boolean;
    onToggleOverview: () => void;
    opmcs: Opmc[];
    selectedRtomId: string;
    onRtomChange: (id: string) => void;
    searchTerm: string;
    onSearch: (v: string) => void;
    statusFilter: string;
    onStatus: (v: string) => void;
    matFilter: string;
    onMat: (v: string) => void;
    offlineOnly: boolean;
    onOffline: () => void;
    anyFilter: boolean;
    onClear: () => void;
    onExport: () => void;
    onSync: () => void;
    syncing: boolean;
    needOneRtom: boolean;
    onManual: () => void;
    onExcel: () => void;
}) {
    const p = props;
    const oneRtomHint = p.needOneRtom ? " (choose one RTOM first)" : "";
    return (
        <div className="rounded-xl border border-border/50 bg-card px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex items-center gap-1">
                    <h1 className="text-base font-semibold text-foreground">{p.title}</h1>
                    <button type="button" onClick={p.onToggleOverview} aria-expanded={p.showOverview}
                        title={p.showOverview ? "Hide the overview" : "Show the overview"}
                        className="rounded-md p-1 text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-700">
                        {p.showOverview ? <ChevronUp className="h-4 w-4" aria-hidden /> : <ChevronDown className="h-4 w-4" aria-hidden />}
                        <span className="sr-only">{p.showOverview ? "Hide the overview" : "Show the overview"}</span>
                    </button>
                </div>

                <Select value={p.selectedRtomId} onValueChange={p.onRtomChange}>
                    <SelectTrigger className="h-8 w-[130px] border-border/60 bg-background text-xs font-semibold" aria-label="RTOM"><SelectValue placeholder="RTOM" /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="ALL" className="text-xs font-bold">All RTOMs</SelectItem>
                        {p.opmcs.length > 0 ? p.opmcs.map((o) => <SelectItem key={o.id} value={o.id} className="text-xs">{o.rtom}</SelectItem>) : <SelectItem value="error" disabled>No RTOMs available</SelectItem>}
                    </SelectContent>
                </Select>

                <div className="relative min-w-[220px] flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-600 dark:text-slate-400" aria-hidden />
                    <Input aria-label="Search orders" placeholder="Search by order, customer or number" value={p.searchTerm} onChange={(e) => p.onSearch(e.target.value)}
                        className="h-8 border-border/60 bg-background pl-8 text-xs placeholder:text-slate-600 dark:placeholder:text-slate-400" />
                </div>

                <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs font-semibold" onClick={p.onExport}><Download className="h-3.5 w-3.5" aria-hidden />Export</Button>
                    <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs font-semibold" onClick={p.onSync} disabled={p.needOneRtom || p.syncing}
                        title={`Update from the portal${oneRtomHint}`}>
                        <RefreshCw className={`h-3.5 w-3.5 ${p.syncing ? "animate-spin" : ""}`} aria-hidden />{p.syncing ? "Updating" : "Update from portal"}
                    </Button>
                    <Button variant="outline" size="sm" className="h-8 gap-1.5 px-2.5 text-xs font-semibold" onClick={p.onExcel}><FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />Import Excel</Button>
                    <Button size="sm" className="h-8 gap-1.5 px-3 text-xs font-semibold" onClick={p.onManual} disabled={p.needOneRtom} title={`Add an order by hand${oneRtomHint}`}>
                        <Plus className="h-3.5 w-3.5" aria-hidden />Add order
                    </Button>
                </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border/40 pt-2.5">
                <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Status">
                    {STATUS_CHOICES.map((c) => {
                        const on = p.statusFilter === c.value;
                        return (
                            <button key={c.value} type="button" aria-pressed={on} title={c.title} onClick={() => p.onStatus(c.value)}
                                className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${on ? "border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-900" : "border-slate-400 text-slate-900 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-slate-800"}`}>
                                {c.label}
                            </button>
                        );
                    })}
                </div>

                <Select value={p.matFilter} onValueChange={p.onMat}>
                    <SelectTrigger className="h-8 w-[150px] border-border/60 bg-background text-xs font-semibold" aria-label="Material"><SelectValue placeholder="Material" /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="ALL" className="text-xs">Any material state</SelectItem>
                        <SelectItem value="PENDING" className="text-xs">Material pending</SelectItem>
                        <SelectItem value="COMPLETED" className="text-xs">Material done</SelectItem>
                    </SelectContent>
                </Select>

                <button type="button" aria-pressed={p.offlineOnly} onClick={p.onOffline} title="Show only orders marked Offline"
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${p.offlineOnly ? "border-rose-800 bg-rose-800 text-white" : "border-slate-400 text-slate-900 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-slate-800"}`}>
                    Offline only
                </button>

                {p.anyFilter && (
                    <button type="button" onClick={p.onClear} className="inline-flex items-center gap-1 text-xs font-semibold text-rose-800 hover:underline dark:text-rose-300">
                        <X className="h-3 w-3" aria-hidden /> Clear all filters
                    </button>
                )}
            </div>
        </div>
    );
}
