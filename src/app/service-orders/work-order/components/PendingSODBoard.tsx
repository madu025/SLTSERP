"use client";

import React, { useMemo, useState } from "react";
import { Calendar, Check, CheckCircle2, ChevronDown, ChevronUp, Info, ListFilter, Loader2, MessageSquare, WifiOff, X, Zap } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { ServiceOrder } from "@/types/service-order";
import { Contractor } from "@/types/service-order/order-action.types";
import { getPreviousReturnDetails } from "@/lib/utils/sod-reassigned-utils";
import { fmtColomboDate, getSlaAgingBadge } from "./SODSheetTable";
import { PendingTeamAssign } from "./PendingTeamAssign";

type SortConfig = { key: keyof ServiceOrder; direction: "asc" | "desc" } | null;
type SaveState = "saving" | "saved" | "error" | null;

interface Props {
    orders: ServiceOrder[];
    contractors: Contractor[];
    selectedIds: Set<string>;
    toggleSelect: (id: string) => void;
    toggleAll: () => void;
    isAllSelected: boolean;
    onSort: (key: keyof ServiceOrder) => void;
    sortConfig: SortConfig;
    onUpdateField: (id: string, data: Record<string, unknown>) => Promise<unknown>;
    onOpenModal: (order: ServiceOrder, type: "detail" | "schedule" | "comment" | "action") => void;
    onPendingReturn?: (order: ServiceOrder) => void;
    columnFilters: Record<string, string>;
    onColumnFiltersChange: (filters: Record<string, string>) => void;
    /** Column keys the administrator left on for this list (empty = all). */
    visibleColumns?: string[];
}

/** The age scale keeps the five SLA tiers; the colour now sits on a rail beside the order, not across the whole row. */
const AGE_STYLE: Record<string, { rail: string; number: string; word: string }> = {
    WITHIN_2D: { rail: "bg-emerald-500", number: "text-emerald-800 dark:text-emerald-300", word: "days waiting" },
    WITHIN_5D: { rail: "bg-teal-500", number: "text-teal-800 dark:text-teal-300", word: "days waiting" },
    WITHIN_7D: { rail: "bg-amber-500", number: "text-amber-800 dark:text-amber-300", word: "days waiting" },
    WITHIN_10D: { rail: "bg-orange-500", number: "text-orange-800 dark:text-orange-300", word: "days waiting" },
    OVER_10D: { rail: "bg-rose-600", number: "text-rose-800 dark:text-rose-300", word: "overdue" },
    UNKNOWN: { rail: "bg-slate-300 dark:bg-slate-600", number: "text-slate-700 dark:text-slate-300", word: "no date" },
};

const STATUS_STYLE: Record<string, string> = {
    PENDING: "border-slate-300 bg-slate-100 text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100",
    INPROGRESS: "border-amber-300 bg-amber-100 text-amber-950 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-100",
    ASSIGNED: "border-violet-300 bg-violet-100 text-violet-950 dark:border-violet-500/40 dark:bg-violet-500/15 dark:text-violet-100",
    PROV_CLOSED: "border-blue-300 bg-blue-100 text-blue-950 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-100",
    COMPLETED: "border-emerald-300 bg-emerald-100 text-emerald-950 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-100",
    RETURN: "border-rose-300 bg-rose-100 text-rose-950 dark:border-rose-500/40 dark:bg-rose-500/15 dark:text-rose-100",
    DISAPPEARED: "border-slate-400 bg-slate-200 text-slate-900 dark:border-slate-500 dark:bg-slate-700 dark:text-slate-100",
};

/** Filters the server cannot apply for this list are applied here, on the loaded page (same rules as the sheet). */
const SERVER_FILTERED = ["sltsStatus", "contractorId", "teamId", "voiceNumber", "customerName", "soNum", "ontSerialNumber"];
const DATE_SORT_KEYS = ["completedDate", "statusDate", "receivedDate", "createdAt", "scheduledDate", "opmcPatDate", "hoPatDate"];

const FILTER_FIELDS: Array<{ key: string; label: string; placeholder: string; column: string }> = [
    { key: "soNum", label: "Order number", placeholder: "Part of the number", column: "" },
    { key: "customerName", label: "Customer or address", placeholder: "Name or address", column: "customerName" },
    { key: "voiceNumber", label: "Voice number", placeholder: "Phone number", column: "voiceNumber" },
    { key: "dp", label: "DP", placeholder: "Distribution point", column: "dp" },
    { key: "scheduledDate", label: "Appointment date", placeholder: "DD/MM/YYYY", column: "scheduledDate" },
    { key: "comments", label: "Note", placeholder: "Words in the note", column: "comments" },
];

const wait = (order: ServiceOrder) => order.receivedDate ?? order.statusDate ?? order.createdAt ?? null;

export function PendingSODBoard(props: Props) {
    const {
        orders, contractors, selectedIds, toggleSelect, toggleAll, isAllSelected, onSort, sortConfig,
        onUpdateField, onOpenModal, onPendingReturn, columnFilters, onColumnFiltersChange, visibleColumns,
    } = props;

    const show = (key: string) => !visibleColumns || visibleColumns.length === 0 || visibleColumns.includes(key);
    const [saving, setSaving] = useState<Record<string, SaveState>>({});
    const [filtersOpen, setFiltersOpen] = useState(false);
    const setFilter = (key: string, value: string) => onColumnFiltersChange({ ...columnFilters, [key]: value });
    const activeFilters = Object.values(columnFilters).filter(Boolean).length;

    const rows = useMemo(() => {
        let result = [...orders];
        for (const [key, filterValue] of Object.entries(columnFilters)) {
            if (!filterValue || SERVER_FILTERED.includes(key)) continue;
            const lower = filterValue.toLowerCase();
            result = result.filter((order) => {
                if (key === "scheduledDate") return (order.scheduledDate ? new Date(order.scheduledDate).toLocaleDateString("en-GB") : "").includes(filterValue);
                if (key === "statusDate") return fmtColomboDate(order.statusDate).includes(filterValue);
                const val = order[key as keyof ServiceOrder];
                return val !== null && val !== undefined && String(val).toLowerCase().includes(lower);
            });
        }
        if (sortConfig) {
            const { key, direction } = sortConfig;
            result.sort((a, b) => {
                const aVal = a[key] ?? "";
                const bVal = b[key] ?? "";
                if (DATE_SORT_KEYS.includes(key as string)) {
                    const ta = aVal ? new Date(aVal as string | Date).getTime() : 0;
                    const tb = bVal ? new Date(bVal as string | Date).getTime() : 0;
                    if (ta !== tb) return direction === "asc" ? ta - tb : tb - ta;
                }
                if (typeof aVal === "number" && typeof bVal === "number") return direction === "asc" ? aVal - bVal : bVal - aVal;
                const cmp = String(aVal).localeCompare(String(bVal), undefined, { numeric: true, sensitivity: "base" });
                return direction === "asc" ? cmp : -cmp;
            });
        }
        return result;
    }, [orders, columnFilters, sortConfig]);

    const save = async (orderId: string, field: string, value: unknown) => {
        const cell = `${orderId}-${field}`;
        const order = orders.find((o) => o.id === orderId);
        if (order && field !== "teamAssignment") {
            const current = order[field as keyof ServiceOrder];
            if ((current === null || current === undefined ? "" : String(current)) === (value === null || value === undefined ? "" : String(value))) return;
        }
        setSaving((p) => ({ ...p, [cell]: "saving" }));
        try {
            const payload: Record<string, unknown> = { id: orderId };
            if (field === "teamAssignment") {
                const v = String(value);
                if (!v) { payload.contractorId = null; payload.teamId = null; payload.directTeamName = null; }
                else if (v.startsWith("CUSTOM:")) { payload.contractorId = null; payload.teamId = null; payload.directTeamName = v.replace("CUSTOM:", "").trim() || null; }
                else { const [cId, tId] = v.split("|"); payload.contractorId = cId || null; payload.teamId = tId || null; }
            } else if (field === "scheduledDate") {
                payload.scheduledDate = value ? new Date(value as string).toISOString() : null;
            } else {
                payload[field] = value === "" ? null : value;
            }
            await onUpdateField(orderId, payload);
            setSaving((p) => ({ ...p, [cell]: "saved" }));
            setTimeout(() => setSaving((p) => ({ ...p, [cell]: null })), 1500);
        } catch (error) {
            console.error("Error auto-saving field:", error);
            setSaving((p) => ({ ...p, [cell]: "error" }));
        }
    };

    /** Arrow keys move between rows in the same column; Enter saves and moves down. */
    const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>, rowIndex: number, field: string) => {
        const go = (to: number) => (document.querySelector(`[data-row-index="${to}"][data-field="${field}"]`) as HTMLElement | null)?.focus();
        if (e.key === "ArrowDown") { e.preventDefault(); go(rowIndex + 1); }
        else if (e.key === "ArrowUp") { e.preventDefault(); go(rowIndex - 1); }
        else if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLElement).blur(); go(rowIndex + 1); }
    };

    const savedMark = (orderId: string, field: string) => {
        const s = saving[`${orderId}-${field}`];
        if (s === "saving") return <Loader2 className="absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 animate-spin text-blue-700" aria-label="Saving" />;
        if (s === "saved") return <Check className="absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-emerald-700 dark:text-emerald-400" aria-label="Saved" />;
        if (s === "error") return <span className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-rose-700 dark:text-rose-400" role="alert">Not saved</span>;
        return null;
    };

    // One grid for the header and every row, so the columns stay in line without a table.
    const cols = [
        "24px",
        "minmax(190px,0.9fr)",
        show("customerName") || show("voiceNumber") || show("dp") ? "minmax(200px,1.5fr)" : null,
        show("contractorId") ? "minmax(150px,1fr)" : null,
        show("sltsStatus") ? "118px" : null,
        show("scheduledDate") ? "104px" : null,
        show("comments") ? "minmax(120px,1fr)" : null,
        "92px",
    ].filter(Boolean).join(" ");
    const gridStyle = { "--cols": cols } as React.CSSProperties;
    const grid = "grid gap-x-3 xl:[grid-template-columns:var(--cols)]";

    const sortButton = (key: keyof ServiceOrder, label: string) => {
        const on = sortConfig?.key === key;
        return (
            <button type="button" onClick={() => onSort(key)} aria-label={`Sort by ${label}`}
                className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-left text-xs font-semibold hover:bg-slate-200/70 dark:hover:bg-slate-700/60 ${on ? "text-foreground" : "text-slate-700 dark:text-slate-300"}`}>
                {label}
                {on && (sortConfig?.direction === "asc" ? <ChevronUp className="h-3 w-3" aria-hidden /> : <ChevronDown className="h-3 w-3" aria-hidden />)}
            </button>
        );
    };

    return (
        <div className="w-full" style={gridStyle}>
            {/* Header: sorting, select all, column filters */}
            <div className="sticky top-0 z-30 border-b border-border/50 bg-card/95 backdrop-blur">
                <div className={`${grid} items-center px-3 py-2`}>
                    <div className="flex items-center">
                        <Checkbox checked={isAllSelected} onCheckedChange={() => toggleAll()} aria-label="Select all orders on this page" className="border-slate-500 data-[state=checked]:border-primary data-[state=checked]:bg-primary" />
                    </div>
                    <div className="hidden items-center gap-1 xl:flex">{sortButton("receivedDate", "Waiting")}{sortButton("soNum", "Order")}</div>
                    {(show("customerName") || show("voiceNumber") || show("dp")) && <div className="hidden xl:block">{sortButton("customerName", "Customer")}</div>}
                    {show("contractorId") && <div className="hidden xl:block">{sortButton("contractorId", "Team")}</div>}
                    {show("sltsStatus") && <div className="hidden xl:block">{sortButton("sltsStatus", "Status")}</div>}
                    {show("scheduledDate") && <div className="hidden xl:block">{sortButton("scheduledDate", "Appointment")}</div>}
                    {show("comments") && <div className="hidden xl:block">{sortButton("comments", "Note")}</div>}
                    <div className="flex items-center justify-between gap-2 xl:justify-end">
                        <span className="text-xs text-slate-700 dark:text-slate-300 xl:hidden">Sort: {sortButton("receivedDate", "Waiting")}{sortButton("soNum", "Order")}{sortButton("sltsStatus", "Status")}</span>
                        <button type="button" onClick={() => setFiltersOpen((v) => !v)} aria-expanded={filtersOpen}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-semibold ${activeFilters ? "border-blue-700 bg-blue-50 text-blue-900 dark:bg-blue-500/15 dark:text-blue-100" : "border-slate-400 text-slate-800 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"}`}>
                            <ListFilter className="h-3.5 w-3.5" aria-hidden />
                            Filters{activeFilters ? ` (${activeFilters})` : ""}
                        </button>
                    </div>
                </div>

                {filtersOpen && (
                    <div className="border-t border-border/40 bg-muted/30 px-3 py-3">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                            {FILTER_FIELDS.filter((f) => !f.column || show(f.column)).map((f) => (
                                <label key={f.key} className="flex flex-col gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200">
                                    {f.label}
                                    <input type="text" value={columnFilters[f.key] || ""} placeholder={f.placeholder}
                                        onChange={(e) => setFilter(f.key, e.target.value)}
                                        className="h-8 rounded-md border border-slate-400 bg-background px-2 text-xs font-normal text-foreground placeholder:text-slate-500 focus:border-blue-700 focus:outline-none" />
                                </label>
                            ))}
                            {show("contractorId") && (
                                <label className="flex flex-col gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200">
                                    Contractor
                                    <select value={columnFilters.contractorId || ""} onChange={(e) => setFilter("contractorId", e.target.value)}
                                        className="h-8 rounded-md border border-slate-400 bg-background px-2 text-xs font-normal text-foreground focus:border-blue-700 focus:outline-none">
                                        <option value="">Any contractor</option>
                                        {contractors.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                                    </select>
                                </label>
                            )}
                            {show("sltsStatus") && (
                                <label className="flex flex-col gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200">
                                    Status
                                    <select value={columnFilters.sltsStatus || ""} onChange={(e) => setFilter("sltsStatus", e.target.value)}
                                        className="h-8 rounded-md border border-slate-400 bg-background px-2 text-xs font-normal text-foreground focus:border-blue-700 focus:outline-none">
                                        <option value="">Any status</option>
                                        <option value="PENDING">Pending</option>
                                        <option value="INPROGRESS">In progress</option>
                                        <option value="ASSIGNED">Assigned</option>
                                        <option value="COMPLETED">Completed</option>
                                        <option value="RETURN">Return</option>
                                        <option value="DISAPPEARED">Disappeared</option>
                                    </select>
                                </label>
                            )}
                        </div>
                        {activeFilters > 0 && (
                            <button type="button" onClick={() => onColumnFiltersChange({})} className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-rose-800 hover:underline dark:text-rose-300">
                                <X className="h-3 w-3" aria-hidden /> Clear these filters
                            </button>
                        )}
                    </div>
                )}
            </div>

            {/* Orders */}
            <ul role="list">
                {rows.length === 0 ? (
                    <li className="flex flex-col items-center gap-1 px-4 py-16 text-center">
                        <p className="text-sm font-semibold text-foreground">No order on this page matches the filters</p>
                        <p className="text-xs text-slate-700 dark:text-slate-300">Clear a filter above, or search the whole list with the search box.</p>
                    </li>
                ) : rows.map((order, index) => {
                    const when = wait(order);
                    const whenDate = when ? new Date(when) : null;
                    const validWhen = whenDate && !isNaN(whenDate.getTime()) ? whenDate : null;
                    const sla = getSlaAgingBadge(validWhen);
                    const age = AGE_STYLE[sla.category] ?? AGE_STYLE.UNKNOWN;
                    const selected = selectedIds.has(order.id);
                    const reassigned = getPreviousReturnDetails(order.comments);
                    const offline = order.isOfflineWorkOrder || String(order.completionMode ?? "").toUpperCase().includes("OFFLINE") || order.status?.toUpperCase() === "OFFLINE";
                    const canSchedule = !["INSTALL_CLOSED", "CLOSED", "COMPLETED", "RETURNED", "RETIN"].includes(order.sltsStatus || order.status || "");
                    const statusStyle = STATUS_STYLE[order.sltsStatus] ?? STATUS_STYLE.PENDING;

                    return (
                        <li key={order.id}
                            className={`group relative ${grid} items-start gap-y-2 border-b border-border/30 px-3 py-3 pl-4 transition-colors hover:bg-muted/40 xl:items-center ${selected ? "bg-primary/10 hover:bg-primary/10" : ""}`}>
                            <span aria-hidden className={`absolute bottom-0 left-0 top-0 w-1 ${age.rail}`} />

                            <div className="flex items-center pt-1 xl:pt-0">
                                <Checkbox checked={selected} onCheckedChange={() => toggleSelect(order.id)} aria-label={`Select ${order.soNum}`} className="border-slate-500 data-[state=checked]:border-primary data-[state=checked]:bg-primary" />
                            </div>

                            {/* Waiting + order */}
                            <div className="flex min-w-0 items-center gap-3">
                                <div className="w-11 shrink-0 text-center leading-none" title={validWhen ? `Received ${fmtColomboDate(validWhen)}` : "No received date"}>
                                    <div className={`text-2xl font-bold tabular-nums ${age.number}`}>{validWhen ? sla.days : "–"}</div>
                                    <div className="mt-1 text-[11px] text-slate-700 dark:text-slate-300">{sla.category === "OVER_10D" ? "overdue" : validWhen ? (sla.days === 1 ? "day" : "days") : "no date"}</div>
                                </div>
                                <div className="min-w-0">
                                    <button type="button" onClick={() => onOpenModal(order, "detail")} title={`${order.soNum}: view details`}
                                        className="block max-w-full truncate text-left font-mono text-[13px] font-semibold text-foreground hover:text-primary hover:underline">
                                        {order.soNum}
                                    </button>
                                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-700 dark:text-slate-300">
                                        <span>{validWhen ? `Received ${fmtColomboDate(validWhen)}` : "No received date"}</span>
                                        {offline && (
                                            <span className="inline-flex items-center gap-1 rounded bg-rose-700 px-1.5 py-0.5 font-semibold text-white" title={`Offline work order (${order.offlineReference || "contractor entry"})`}>
                                                <WifiOff className="h-3 w-3" aria-hidden /> Offline
                                            </span>
                                        )}
                                        {order.isManualEntry && <span className="rounded bg-slate-700 px-1.5 py-0.5 font-semibold text-white" title="Entered by hand, not received from the SLT portal">Manual</span>}
                                        {order.hasBridgeLog && (
                                            <span className="inline-flex items-center rounded-full border border-indigo-400 bg-indigo-50 p-1 text-indigo-800 dark:bg-indigo-500/15 dark:text-indigo-200" title="Synced through the SLT Bridge extension" aria-label="Synced through the SLT Bridge extension">
                                                <Zap className="h-3 w-3" aria-hidden />
                                            </span>
                                        )}
                                        {reassigned.isReassigned && (
                                            <span className="rounded border border-amber-500 bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-950 dark:bg-amber-500/15 dark:text-amber-100" title={reassigned.tooltip}>Re-assigned</span>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Customer */}
                            {(show("customerName") || show("voiceNumber") || show("dp")) && (
                                <div className="min-w-0" title={`${order.customerName || ""} - ${order.address || ""}`}>
                                    {show("customerName") && (
                                        <>
                                            <div className="truncate text-[13px] font-semibold leading-tight text-foreground">{order.customerName || "No name"}</div>
                                            {order.address && <div className="mt-0.5 truncate text-xs leading-tight text-slate-700 dark:text-slate-300">{order.address}</div>}
                                        </>
                                    )}
                                    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-700 dark:text-slate-300">
                                        {show("voiceNumber") && order.voiceNumber && <span className="font-mono">{order.voiceNumber}</span>}
                                        {show("voiceNumber") && order.orderType && <span className="font-semibold">{order.orderType}</span>}
                                        {show("dp") && order.dp && <span className="font-mono" title="Distribution point">DP {order.dp}</span>}
                                    </div>
                                </div>
                            )}

                            {/* Team */}
                            {show("contractorId") && (
                                <PendingTeamAssign order={order} contractors={contractors} rowIndex={index}
                                    onAssign={(value) => save(order.id, "teamAssignment", value)}
                                    status={savedMark(order.id, "teamAssignment")} />
                            )}

                            {/* Status */}
                            {show("sltsStatus") && (
                                <div className="relative">
                                    <select
                                        aria-label={`Status of ${order.soNum}`}
                                        value={order.sltsStatus}
                                        onChange={(e) => {
                                            const val = e.target.value;
                                            if (val === "COMPLETED") { e.target.value = order.sltsStatus; onOpenModal(order, "action"); return; }
                                            if (val === "RETURN" && order.sltsStatus !== "RETURN") { e.target.value = order.sltsStatus; onPendingReturn?.(order); return; }
                                            save(order.id, "sltsStatus", val);
                                        }}
                                        onKeyDown={(e) => handleKeyDown(e, index, "sltsStatus")}
                                        data-row-index={index}
                                        data-field="sltsStatus"
                                        className={`h-8 w-full cursor-pointer rounded-full border px-2.5 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700 ${statusStyle}`}
                                    >
                                        <option value="PENDING">Pending</option>
                                        <option value="INPROGRESS">In progress</option>
                                        <option value="ASSIGNED">Assigned</option>
                                        <option value="PROV_CLOSED">Prov closed</option>
                                        <option value="COMPLETED">Completed</option>
                                        <option value="RETURN">Return</option>
                                        <option value="DISAPPEARED">Disappeared</option>
                                    </select>
                                    {savedMark(order.id, "sltsStatus")}
                                </div>
                            )}

                            {/* Appointment */}
                            {show("scheduledDate") && (
                                <div className="relative">
                                    <label className={`relative flex h-8 cursor-pointer items-center justify-center rounded-md border px-1.5 text-xs font-semibold focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-blue-700 ${
                                        order.scheduledDate
                                            ? "border-indigo-300 bg-indigo-50 text-indigo-950 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-100"
                                            : "border-dashed border-slate-400 text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                                    }`} title={order.scheduledDate && order.scheduledTime ? `Appointment ${new Date(order.scheduledDate).toLocaleDateString("en-GB")} at ${order.scheduledTime}` : "Set the appointment date"}>
                                        <input type="date" aria-label={`Appointment date for ${order.soNum}`}
                                            value={order.scheduledDate ? new Date(order.scheduledDate).toISOString().split("T")[0] : ""}
                                            onChange={(e) => save(order.id, "scheduledDate", e.target.value)}
                                            className="absolute inset-0 h-full w-full cursor-pointer opacity-0" />
                                        {order.scheduledDate ? (
                                            <span className="flex flex-col items-center leading-tight">
                                                <span className="tabular-nums">{new Date(order.scheduledDate).toLocaleDateString("en-GB")}</span>
                                                {order.scheduledTime && <span className="text-[11px] font-medium">{order.scheduledTime}</span>}
                                            </span>
                                        ) : "Set date"}
                                    </label>
                                    {savedMark(order.id, "scheduledDate")}
                                </div>
                            )}

                            {/* Note */}
                            {show("comments") && (
                                <div className="group/note relative min-w-0">
                                    <input
                                        type="text"
                                        aria-label={`Note for ${order.soNum}`}
                                        defaultValue={order.comments || ""}
                                        onBlur={(e) => save(order.id, "comments", e.target.value)}
                                        onKeyDown={(e) => handleKeyDown(e, index, "comments")}
                                        data-row-index={index}
                                        data-field="comments"
                                        placeholder="Add a note"
                                        className="h-8 w-full truncate rounded-md border border-transparent bg-transparent px-2 pr-7 text-xs text-foreground placeholder:text-slate-600 hover:border-slate-300 focus:border-blue-700 focus:bg-background focus:outline-none dark:placeholder:text-slate-400"
                                    />
                                    {order.comments && order.comments.length > 20 && (
                                        <button type="button" onClick={() => onOpenModal(order, "comment")} title="Read the whole note"
                                            className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-blue-800 opacity-0 hover:bg-blue-100 focus-visible:opacity-100 group-hover/note:opacity-100 dark:text-blue-300 dark:hover:bg-blue-500/20">
                                            <Info className="h-3.5 w-3.5" aria-label="Read the whole note" />
                                        </button>
                                    )}
                                    {savedMark(order.id, "comments")}
                                </div>
                            )}

                            {/* Actions */}
                            <div className="flex items-center justify-start gap-0.5 xl:justify-end">
                                <button type="button" title="Order details" aria-label={`Details of ${order.soNum}`} onClick={() => onOpenModal(order, "detail")}
                                    className="rounded-md p-1.5 text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-700">
                                    <Info className="h-4 w-4" aria-hidden />
                                </button>
                                <button type="button" title="Notes history" aria-label={`Notes of ${order.soNum}`} onClick={() => onOpenModal(order, "comment")}
                                    className="relative rounded-md p-1.5 text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-700">
                                    <MessageSquare className={`h-4 w-4 ${order.comments ? "text-amber-700 dark:text-amber-400" : ""}`} aria-hidden />
                                    {order.comments && <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-600" aria-hidden />}
                                </button>
                                {canSchedule && (
                                    <button type="button" title="Book an appointment" aria-label={`Book an appointment for ${order.soNum}`} onClick={() => onOpenModal(order, "schedule")}
                                        className="rounded-md p-1.5 text-indigo-800 hover:bg-indigo-100 dark:text-indigo-300 dark:hover:bg-indigo-500/20">
                                        <Calendar className="h-4 w-4" aria-hidden />
                                    </button>
                                )}
                                <button type="button" title="Complete this order" aria-label={`Complete ${order.soNum}`} onClick={() => onOpenModal(order, "action")}
                                    className="rounded-md p-1.5 text-emerald-800 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-500/20">
                                    <CheckCircle2 className="h-4 w-4" aria-hidden />
                                </button>
                            </div>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
