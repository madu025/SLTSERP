"use client";

import { PAST_INSTALL_CLOSE, portalStatusLabel } from "@/lib/sod-portal-status";
import { shownCompletedDate } from "@/lib/sod-dates";
import React, { useState, useMemo, useSyncExternalStore } from "react";
import { ServiceOrder } from "@/types/service-order";
import { Contractor } from "@/types/service-order/order-action.types";
import { Info, MessageSquare, CheckCircle2, Loader2, Check, Calendar, ChevronDown, CloudOff, Replace, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getComputedSodStatus } from "@/lib/constants/sod-constants";
import { slCalendarDaysBetween } from "@/lib/sl-time";
import { getPreviousReturnDetails } from "@/lib/utils/sod-reassigned-utils";
import { INVOICE_CHECK_COLUMNS, invoiceChecks, invoiceStage, checkDone, type CheckState, type InvoiceCheckKey } from "@/lib/sod-invoice-checks";

// The Install Closed sheet's row height, remembered on this computer (read after hydration, so the server render stays compact)
const noSubscribe = () => () => undefined;
const readComfortable = (): boolean => {
    try { return window.localStorage.getItem("sod-sheet-density") === "comfortable"; } catch { return false; }
};

// Asia/Colombo-pinned date formatting: return/completed date cells and their column
// filters must not depend on the viewer's machine timezone.
const fmtColomboDate = (value?: Date | string | null): string =>
    value
        ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Colombo", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(value))
        : "";
const fmtColomboTime = (value?: Date | string | null): string =>
    value
        ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Colombo", hour: "2-digit", minute: "2-digit", hour12: true }).format(new Date(value))
        : "";

import { PortalMaterialCell } from "./PortalMaterialCell";

interface SODSheetTableProps {
    orders: ServiceOrder[];
    filterType: "pending" | "install_closed" | "completed" | "return" | "disappeared";
    contractors: Contractor[];
    selectedIds: Set<string>;
    toggleSelect: (id: string) => void;
    toggleAll: () => void;
    isAllSelected: boolean;
    onSort: (key: keyof ServiceOrder) => void;
    sortConfig: { key: keyof ServiceOrder; direction: "asc" | "desc" } | null;
    onUpdateField: (id: string, data: Record<string, unknown>) => Promise<unknown>;
    onOpenModal: (order: ServiceOrder, type: "detail" | "schedule" | "comment" | "action") => void;
    onPendingReturn?: (order: ServiceOrder) => void;
    columnFilters?: Record<string, string>;
    onColumnFiltersChange?: (filters: Record<string, string>) => void;
    visibleColumns?: string[]; // Column keys from admin settings
    /** The person may tick "photos received and checked" (holds the check step); the server decides per order. */
    canCheck?: boolean;
    onTickPhotos?: (order: ServiceOrder, checked: boolean) => void;
}

/** Where the SLT portal has moved the order to, beside the customer so the SO number keeps its room. */
function PortalStatusMark({ order }: { order: { portalStatus?: string | null; portalStatusAt?: string | Date | null } }) {
    if (!order.portalStatus || !PAST_INSTALL_CLOSE.includes(order.portalStatus)) return null;
    return (
        <span
            className="mr-1.5 inline-block rounded border border-slate-600 bg-slate-100 px-1 text-[8px] font-black uppercase text-slate-900 whitespace-nowrap align-middle cursor-help"
            title={`SLT portal: ${portalStatusLabel(order.portalStatus)}${order.portalStatusAt ? `, ${new Date(order.portalStatusAt).toLocaleDateString("en-GB")}` : ""}`}
        >
            {portalStatusLabel(order.portalStatus)}
        </span>
    );
}

function getSlaAgingBadge(receivedDate?: Date | string | null) {
    if (!receivedDate) return { text: 'N/A', days: 0, category: 'UNKNOWN', className: 'text-slate-500', rowClassName: '' };
    const recDate = new Date(receivedDate);
    if (isNaN(recDate.getTime())) return { text: 'N/A', days: 0, category: 'UNKNOWN', className: 'text-slate-500', rowClassName: '' };
    // Colombo calendar days, not elapsed 24-hour periods: an order received yesterday is 1d this morning.
    const diffDays = slCalendarDaysBetween(recDate, new Date());

    // 5-Tier Executive SLA Aging Breakdown (Management Target Breakdown)
    if (diffDays <= 2) {
        return { 
            text: `${diffDays}d`, 
            days: diffDays, 
            category: 'WITHIN_2D',
            className: 'text-emerald-800 dark:text-emerald-300 font-extrabold',
            rowClassName: 'bg-emerald-100/80 dark:bg-emerald-900/40' 
        };
    } else if (diffDays <= 5) {
        return { 
            text: `${diffDays}d`, 
            days: diffDays, 
            category: 'WITHIN_5D',
            className: 'text-teal-800 dark:text-teal-300 font-extrabold',
            rowClassName: 'bg-teal-100/80 dark:bg-teal-900/40' 
        };
    } else if (diffDays <= 7) {
        return { 
            text: `${diffDays}d`, 
            days: diffDays, 
            category: 'WITHIN_7D',
            className: 'text-amber-800 dark:text-amber-300 font-extrabold',
            rowClassName: 'bg-amber-100/80 dark:bg-amber-900/40' 
        };
    } else if (diffDays <= 10) {
        return { 
            text: `${diffDays}d`, 
            days: diffDays, 
            category: 'WITHIN_10D',
            className: 'text-orange-800 dark:text-orange-300 font-extrabold',
            rowClassName: 'bg-orange-100/80 dark:bg-orange-900/40' 
        };
    } else {
        return { 
            text: `${diffDays}d OVERDUE`, 
            days: diffDays, 
            category: 'OVER_10D',
            className: 'text-rose-800 dark:text-rose-300 font-black animate-pulse',
            rowClassName: 'bg-rose-100/90 dark:bg-rose-900/50 border-y-2 border-rose-500/40' 
        };
    }
}

export function SODSheetTable(props: SODSheetTableProps) {
    const {
        orders,
        filterType,
        canCheck,
        onTickPhotos,
        contractors,
        selectedIds,
        toggleSelect,
        toggleAll,
        isAllSelected,
        onSort,
        sortConfig,
        onUpdateField,
        onOpenModal,
        onPendingReturn,
        columnFilters: externalColumnFilters,
        onColumnFiltersChange,
        visibleColumns
    } = props;

    // Helper to check if a column is visible (if visibleColumns is not provided, show all)
    const isColumnVisible = (columnKey: string): boolean => {
        if (!visibleColumns || visibleColumns.length === 0) return true;
        return visibleColumns.includes(columnKey);
    };
    // Map to keep track of saving states per cell (key: "orderId-fieldName")
    const [savingStates, setSavingStates] = useState<Record<string, "saving" | "saved" | "error" | null>>({});
    const [internalColumnFilters, setInternalColumnFilters] = useState<Record<string, string>>({});

    // Use external filters if provided, otherwise use internal state
    const columnFilters = externalColumnFilters ?? internalColumnFilters;
    const setColumnFilters = (updater: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => {
        if (onColumnFiltersChange) {
            // External mode: call parent handler
            const next = typeof updater === 'function' ? updater(columnFilters) : updater;
            onColumnFiltersChange(next);
        } else {
            // Internal mode: update local state
            setInternalColumnFilters(updater);
        }
    };

    // Install Closed and Completed: a sheet with one line per order, each check in its own column. A check header filters the loaded
    // rows to those where that check is still open; the row height (compact / comfortable) is remembered on this computer.
    // Install Closed shows only the field work (material, photos); the contractor and PAT checks, the invoice stage and the revenue
    // belong to Completed SOD (owner, 28 Nov 2026). Install Closed has no Status column: every row there is INSTALL_CLOSED.
    const sheet = filterType === "install_closed" || filterType === "completed";
    // Pending SOD uses the same spreadsheet look (one line per order, compact rows) with its own columns and no invoicing checks
    const pendingSheet = filterType === "pending";
    const oneLine = sheet || pendingSheet;
    const billingView = filterType === "completed";
    const sheetChecks = billingView ? INVOICE_CHECK_COLUMNS : INVOICE_CHECK_COLUMNS.filter((c) => c.key === "material" || c.key === "photos");
    const showStatusCol = filterType !== "install_closed";
    const [openChecks, setOpenChecks] = useState<InvoiceCheckKey[]>([]);
    const toggleOpenCheck = (k: InvoiceCheckKey) => setOpenChecks((l) => (l.includes(k) ? l.filter((x) => x !== k) : [...l, k]));
    const storedComfortable = useSyncExternalStore(noSubscribe, readComfortable, () => false);
    const [densityChoice, setDensityChoice] = useState<boolean | null>(null);
    const comfortable = densityChoice ?? storedComfortable;
    const setDensity = (c: boolean) => {
        setDensityChoice(c);
        try { window.localStorage.setItem("sod-sheet-density", c ? "comfortable" : "compact"); } catch { /* not stored */ }
    };

    const filteredAndSortedOrders = useMemo(() => {
        let result = [...orders];
        if (sheet && openChecks.length > 0) {
            result = result.filter((o) => {
                const c = invoiceChecks(o);
                return openChecks.every((k) => !checkDone(c[k]));
            });
        }

        // Client-side filtering only for fields NOT handled server-side
        // Server-side handles: sltsStatus, contractorId, teamId, voiceNumber, customerName, soNum, ontSerialNumber
        // Client-side handles: completedDate, statusDate, scheduledDate, returnReason
        for (const [key, filterValue] of Object.entries(columnFilters)) {
            if (!filterValue) continue;
            // Skip server-side filtered fields
            if (['sltsStatus', 'contractorId', 'teamId', 'voiceNumber', 'customerName', 'soNum', 'ontSerialNumber'].includes(key)) continue;
            
            const lowerFilter = filterValue.toLowerCase();
            result = result.filter(order => {
                if (key === "completedDate") {
                    const dateStr = fmtColomboDate(order.completedDate);
                    return dateStr.includes(filterValue);
                }
                if (key === "statusDate") {
                    const dateStr = fmtColomboDate(order.statusDate);
                    return dateStr.includes(filterValue);
                }
                if (key === "scheduledDate") {
                    const dateStr = order.scheduledDate ? new Date(order.scheduledDate).toLocaleDateString("en-GB") : "";
                    return dateStr.includes(filterValue);
                }
                if (key === "returnReason") {
                    const reason = order.returnReason || "";
                    return reason.toLowerCase().includes(lowerFilter);
                }
                if (key === "status") {
                    // Filter must match the displayed computed badge, not the raw workflow field
                    return getComputedSodStatus(order).toLowerCase().includes(lowerFilter);
                }
                
                const val = order[key as keyof ServiceOrder];
                if (val === null || val === undefined) return false;
                return String(val).toLowerCase().includes(lowerFilter);
            });
        }

        if (sortConfig) {
            const { key, direction } = sortConfig;
            result.sort((a, b) => {
                let aVal = a[key];
                let bVal = b[key];

                if (aVal === null || aVal === undefined) aVal = "";
                if (bVal === null || bVal === undefined) bVal = "";

                // Date fields: sort by exact timestamp so latest dates always appear first in desc
                if (key === 'completedDate' || key === 'statusDate' || key === 'receivedDate' || key === 'createdAt' || key === 'scheduledDate' || key === 'opmcPatDate' || key === 'hoPatDate') {
                    const timeA = aVal ? new Date(aVal as string | Date).getTime() : 0;
                    const timeB = bVal ? new Date(bVal as string | Date).getTime() : 0;
                    if (timeA !== timeB) {
                        return direction === "asc" ? timeA - timeB : timeB - timeA;
                    }
                }

                if (typeof aVal === "number" && typeof bVal === "number") {
                    return direction === "asc" ? aVal - bVal : bVal - aVal;
                }

                const aStr = String(aVal);
                const bStr = String(bVal);
                return direction === "asc"
                    ? aStr.localeCompare(bStr, undefined, { numeric: true, sensitivity: "base" })
                    : bStr.localeCompare(aStr, undefined, { numeric: true, sensitivity: "base" });
            });
        }

        return result;
    }, [orders, columnFilters, sortConfig, sheet, openChecks]);


    const handleSaveField = async (orderId: string, fieldName: string, value: unknown) => {
        const cellKey = `${orderId}-${fieldName}`;
        
        // Find existing order to verify if the value actually changed
        const order = orders.find(o => o.id === orderId);
        if (order && fieldName !== "teamAssignment") {
            const currentValue = order[fieldName as keyof ServiceOrder];
            // Normalize values for comparison
            const normCurrent = currentValue === null || currentValue === undefined ? "" : String(currentValue);
            const normNew = value === null || value === undefined ? "" : String(value);
            if (normCurrent === normNew) return; // Skip saving if value is identical
        }

        setSavingStates(prev => ({ ...prev, [cellKey]: "saving" }));
        
        try {
            const payload: Record<string, unknown> = { id: orderId };
            
            // Map specific fields if needed
            if (fieldName === "teamAssignment") {
                const valStr = String(value);
                if (!valStr) {
                    payload.contractorId = null;
                    payload.teamId = null;
                    payload.directTeamName = null;
                } else if (valStr.startsWith('CUSTOM:')) {
                    const customName = valStr.replace('CUSTOM:', '').trim();
                    payload.contractorId = null;
                    payload.teamId = null;
                    payload.directTeamName = customName || null;
                } else {
                    const [cId, tId] = valStr.split('|');
                    payload.contractorId = cId || null;
                    payload.teamId = tId || null;
                }
            } else if (fieldName === "scheduledDate") {
                payload.scheduledDate = value ? new Date(value as string).toISOString() : null;
            } else if (fieldName === "completedDate") {
                payload.completedDate = value ? new Date(value as string).toISOString() : null;
            } else {
                payload[fieldName] = value === "" ? null : value;
            }

            await onUpdateField(orderId, payload);
            
            setSavingStates(prev => ({ ...prev, [cellKey]: "saved" }));
            setTimeout(() => {
                setSavingStates(prev => ({ ...prev, [cellKey]: null }));
            }, 1500);
        } catch (error) {
            console.error("Error auto-saving field:", error);
            setSavingStates(prev => ({ ...prev, [cellKey]: "error" }));
        }
    };

    const handleKeyDown = (
        e: React.KeyboardEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>,
        rowIndex: number,
        field: string
    ) => {
        // Stop default browser behavior if navigating
        if (e.key === "ArrowDown") {
            e.preventDefault();
            const nextInput = document.querySelector(`[data-row-index="${rowIndex + 1}"][data-field="${field}"]`) as HTMLElement;
            if (nextInput) nextInput.focus();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            const prevInput = document.querySelector(`[data-row-index="${rowIndex - 1}"][data-field="${field}"]`) as HTMLElement;
            if (prevInput) prevInput.focus();
        } else if (e.key === "Enter") {
            // Only submit on Enter if it's not a multiline textarea, or if Shift+Enter is not used
            e.preventDefault();
            (e.target as HTMLElement).blur(); // trigger auto-save
            const nextInput = document.querySelector(`[data-row-index="${rowIndex + 1}"][data-field="${field}"]`) as HTMLElement;
            if (nextInput) nextInput.focus();
        }
    };

    // Helper to render inline save state indicators
    const renderCellStatus = (orderId: string, fieldName: string) => {
        const state = savingStates[`${orderId}-${fieldName}`];
        if (state === "saving") {
            return <Loader2 className="w-2.5 h-2.5 text-primary animate-spin absolute right-1.5 top-1/2 -translate-y-1/2 opacity-75" />;
        }
        if (state === "saved") {
            return <Check className="w-2.5 h-2.5 text-emerald-400 absolute right-1.5 top-1/2 -translate-y-1/2" />;
        }
        if (state === "error") {
            return <span className="text-[7px] text-rose-500 font-bold absolute right-1.5 top-1/2 -translate-y-1/2">ERR</span>;
        }
        return null;
    };

    // Style helper for inputs in Sheet Mode
    const cellInputClass = "w-full h-full bg-transparent border-none focus:outline-none focus:ring-1 focus:ring-blue-500/80 focus:bg-background/90 px-1 py-1 text-[10px] font-mono text-foreground rounded transition-all placeholder:opacity-35";

    const getStatusColorClass = (status: string | null | undefined) => {
        const s = status ? status.toUpperCase() : '';
        if (s.includes('COMPLETED') || s.includes('CLOSED') || s.includes('SUCCESS') || s.includes('PASSED')) {
            return 'bg-emerald-50 text-emerald-700 border-emerald-200/50 dark:bg-emerald-500/10 dark:text-emerald-400 dark:border-emerald-500/20';
        }
        if (s.includes('RETURN') || s.includes('REJECT') || s.includes('FAIL') || s.includes('ISSUE')) {
            return 'bg-rose-50 text-rose-700 border-rose-200/50 dark:bg-rose-500/10 dark:text-rose-400 dark:border-rose-500/20';
        }
        if (s.includes('PROGRESS') || s.includes('ASSIGN') || s.includes('CONSTRUCT')) {
            return 'bg-amber-50 text-amber-700 border-amber-200/50 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20';
        }
        return 'bg-blue-50 text-blue-700 border-blue-200/50 dark:bg-blue-500/10 dark:text-blue-400 dark:border-blue-500/20';
    };

    /** One mark per check: told apart by symbol and colour together (never colour alone). */
    const CHECK_MARK: Record<CheckState, { sym: string; cls: string; word: string }> = {
        ok: { sym: "✓", cls: "text-emerald-700 dark:text-emerald-400", word: "done" },
        missing: { sym: "✗", cls: "text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40", word: "missing" },
        rejected: { sym: "✗", cls: "text-red-800 dark:text-red-300 bg-red-100 dark:bg-red-950/60", word: "rejected" },
        wait: { sym: "…", cls: "text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40", word: "waiting" },
        na: { sym: "–", cls: "text-slate-600 dark:text-slate-400", word: "not needed (entered by hand)" },
    };

    /** Install Closed sheet: the invoicing check as one narrow cell per check, then the invoice stage. */
    const renderSheetCheckCells = (order: ServiceOrder) => {
        const c = invoiceChecks(order);
        const stage = invoiceStage(order);
        const material = order.materialLines ?? 0;
        return (
            <>
                {sheetChecks.map(({ key, title }) => {
                    const m = CHECK_MARK[c[key]];
                    if (key === "photos") {
                        return (
                            <td key={key} className={`border-r border-border/15 text-center ${c.photos === "ok" ? "" : m.cls}`} title={`${title}: ${m.word}`}>
                                <input type="checkbox" className="h-3 w-3 align-middle" checked={c.photos === "ok"} disabled={!canCheck || !onTickPhotos}
                                    onChange={(e) => onTickPhotos?.(order, e.target.checked)} aria-label={`Photos received and checked for ${order.soNum}`} />
                            </td>
                        );
                    }
                    const sym = key === "material" && material > 0 ? String(material) : m.sym;
                    return (
                        <td key={key} className={`border-r border-border/15 text-center text-[11px] font-black ${m.cls}`} title={`${title}: ${key === "material" && material > 0 ? `${material} line(s)` : m.word}`}>
                            {sym}
                        </td>
                    );
                })}
                {billingView && (
                <td className="px-1.5 border-r border-border/15 text-[10px] font-bold whitespace-nowrap" title={order.sodReturnNote ? `Came back to the check: ${order.sodReturnNote}` : undefined}>
                    {stage === "invoiced" ? <span className="text-emerald-800 dark:text-emerald-300">Invoiced</span>
                        : stage === "ready" ? <span className="text-emerald-800 dark:text-emerald-300" title="The contractor verifies each checked order before the Engineer invoices it">READY FOR INVOICE <span className={order.contractorVerifiedAt ? "text-emerald-800 dark:text-emerald-300" : "text-amber-800 dark:text-amber-300"}>({order.contractorVerifiedAt ? "Contractor verified" : "Waiting for the contractor"})</span></span>
                            : order.sodReturnNote ? <span className="text-red-800 dark:text-red-300">Returned to check</span>
                                : <span className="text-slate-700 dark:text-slate-300">Not ready</span>}
                </td>
                )}
            </>
        );
    };

    const renderContractorTeamDropdown = (order: ServiceOrder, index: number) => {
        const selectedContractor = contractors.find(c => c.id === order.contractorId);
        const selectedTeam = selectedContractor?.teams?.find(t => t.id === order.teamId) || (order.team ? { id: order.team.id, name: order.team.name } : null);
        const contractorName = selectedContractor?.name || order.contractor?.name;
        const teamName = selectedTeam?.name || order.team?.name;
        
        let label = "Select Team";
        let isSyncedTeam = false;

        const isGenericTaskName = (name?: string | null) => {
            if (!name) return true;
            const u = name.trim().toUpperCase();
            // Not a team: an equipment serial the completed feed used to store here (digits only), or the portal's empty "-- Select Team --"
            if (/^\d{6,}$/.test(u) || u.startsWith('--')) return true;
            if (u.includes('/')) return false;
            const genericPatterns = [
                'CONSTRUCT_OSP', 'RECONSTRUCT_OSP', 'MODIFY-LOCATION', 'MODIFY_LOCATION',
                'SERVICE_MODIFY', 'SERVICE-MODIFY', 'MAINTAIN_OSP', 'MAINTAIN-OSP',
                'FAULT_REPAIR', 'CONSTRUCT', 'RECONSTRUCT', 'OSP', 'REPAIR',
                'INSTALL', 'NEW_CONNECTION', 'UPGRADE', 'CHANGE_LOCATION', 'LOCATION_CHANGE'
            ];
            return genericPatterns.some(pattern => u === pattern || u.startsWith(pattern));
        };

        const extractSltCode = (teamObj?: { sltCode?: string | null; name?: string | null } | null, directTeamStr?: string | null) => {
            if (teamObj?.sltCode) return teamObj.sltCode;
            if (teamObj?.name) {
                const parts = teamObj.name.split('-');
                if (parts.length > 1 && parts[0].trim().toUpperCase().includes('_T')) {
                    return parts[0].trim();
                }
            }
            if (directTeamStr && !isGenericTaskName(directTeamStr)) {
                const raw = directTeamStr.split('/')[0].trim();
                const parts = raw.split('-');
                if (parts.length > 1 && parts[0].trim().toUpperCase().includes('_T')) {
                    return parts[0].trim();
                }
                return raw;
            }
            return null;
        };

        const sltCodeLabel = extractSltCode(selectedTeam || order.team, order.directTeam);

        if (sltCodeLabel) {
            label = sltCodeLabel;
            if (order.directTeam && !isGenericTaskName(order.directTeam)) isSyncedTeam = true;
        } else if (contractorName) {
            if (teamName) {
                label = `${contractorName} - ${teamName}`;
            } else {
                label = `${contractorName}`;
            }
        } else if (teamName) {
            label = teamName;
        } else if (order.directTeam && !isGenericTaskName(order.directTeam)) {
            const raw = order.directTeam;
            label = raw.split('/')[0].trim();
            isSyncedTeam = true;
        }

        let fullTooltip = contractorName ? (teamName ? `${contractorName} (${teamName})` : contractorName) : label;
        // Install Closed sheet: a finished order without a contractor says so in its own cell (it used to be a badge under the SO number)
        const noContractor = sheet && !order.contractorId;
        if (noContractor) {
            fullTooltip = `No contractor is recorded for this finished order${label !== "Select Team" ? ` (portal team ${label})` : ""}. Choose the contractor who did the work.`;
            label = label !== "Select Team" ? `No contractor · ${label}` : "No contractor";
        }

        return (
            <div className="w-full h-full relative" data-row-index={index} data-field="contractorId">
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button className={`w-full h-full flex items-center justify-between bg-transparent border-none focus:outline-none focus:ring-1 focus:ring-blue-500/80 focus:bg-primary/5 pl-1.5 pr-2 py-1 text-[10px] font-bold text-left hover:bg-primary/5 transition-colors ${noContractor ? 'text-red-700 dark:text-red-400' : isSyncedTeam ? 'text-indigo-600 dark:text-indigo-400 font-extrabold' : 'text-blue-600 dark:text-blue-400'}`}>
                            <span className="truncate" title={fullTooltip}>{label}</span>
                            <ChevronDown className="w-3 h-3 opacity-50 ml-1 shrink-0" />
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="w-56 p-1 max-h-80 overflow-y-auto" align="start">
                        <DropdownMenuLabel className="text-[10px] py-1 px-2 uppercase text-muted-foreground">Assign Contractor Team</DropdownMenuLabel>
                        <DropdownMenuSeparator className="my-1" />
                        <DropdownMenuItem onClick={() => handleSaveField(order.id, "teamAssignment", "")} className="text-[11px] py-1 px-2 h-auto min-h-0">
                            <span className="text-muted-foreground italic">Clear Assignment</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem 
                            onClick={() => {
                                const customName = prompt("Enter Custom Team Name:");
                                if (customName !== null && customName.trim()) {
                                    handleSaveField(order.id, "teamAssignment", `CUSTOM:${customName.trim()}`);
                                }
                            }} 
                            className="text-[11px] py-1 px-2 h-auto min-h-0 text-indigo-600 font-bold dark:text-indigo-400"
                        >
                            + Enter Custom Team Name...
                        </DropdownMenuItem>
                        {contractors.map((c) => {
                            const isContractorSelected = order.contractorId === c.id;
                            if (c.teams && c.teams.length > 0) {
                                const hasSelectedTeam = c.teams.some(t => t.id === order.teamId);
                                return (
                                    <DropdownMenuSub key={c.id}>
                                        <DropdownMenuSubTrigger 
                                            onClick={() => handleSaveField(order.id, "teamAssignment", `${c.id}|${c.teams?.[0]?.id || ''}`)}
                                            className={`text-[11px] py-1 px-2 h-auto min-h-0 flex justify-between items-center ${isContractorSelected || hasSelectedTeam ? 'bg-blue-50 text-blue-600 font-bold dark:bg-blue-950/50 dark:text-blue-300' : ''}`}
                                        >
                                            <span className="flex items-center gap-1.5 truncate">
                                                {(isContractorSelected || hasSelectedTeam) && <Check className="w-3.5 h-3.5 text-blue-600 shrink-0 font-bold" />}
                                                <span className="truncate">{c.name}</span>
                                            </span>
                                        </DropdownMenuSubTrigger>
                                        <DropdownMenuSubContent className="p-1 max-h-60 overflow-y-auto">
                                            {c.teams.map((t) => {
                                                const isTeamSelected = order.teamId === t.id;
                                                const teamCode = t.sltCode || (t.name.includes('-') ? t.name.split('-')[0].trim() : t.name);
                                                return (
                                                    <DropdownMenuItem
                                                        key={t.id}
                                                        onClick={() => handleSaveField(order.id, "teamAssignment", `${c.id}|${t.id}`)}
                                                        className={`text-[11px] py-1.5 px-2 h-auto min-h-0 font-medium flex items-center justify-between gap-2 ${isTeamSelected ? 'bg-blue-100 text-blue-700 font-extrabold dark:bg-blue-900/60 dark:text-blue-200' : ''}`}
                                                    >
                                                        <span className="flex items-center gap-1.5 truncate">
                                                            {isTeamSelected && <Check className="w-3.5 h-3.5 text-blue-600 font-bold shrink-0" />}
                                                            <span className="font-extrabold text-amber-600 dark:text-amber-400 font-mono">{teamCode}</span>
                                                            <span className="text-muted-foreground text-[10px] truncate">({t.name})</span>
                                                        </span>
                                                    </DropdownMenuItem>
                                                );
                                            })}
                                        </DropdownMenuSubContent>
                                    </DropdownMenuSub>
                                );
                            } else {
                                return (
                                    <DropdownMenuItem
                                        key={c.id}
                                        onClick={() => handleSaveField(order.id, "teamAssignment", `${c.id}|`)}
                                        className={`text-[11px] py-1 px-2 h-auto min-h-0 flex items-center justify-between ${isContractorSelected ? 'bg-blue-100 text-blue-700 font-extrabold dark:bg-blue-900/60 dark:text-blue-200' : ''}`}
                                    >
                                        <span className="flex items-center gap-1.5 truncate">
                                            {isContractorSelected && <Check className="w-3.5 h-3.5 text-blue-600 font-bold shrink-0" />}
                                            <span>{c.name}</span>
                                        </span>
                                        <span className="text-muted-foreground text-[9px] ml-2 shrink-0">(No Teams)</span>
                                    </DropdownMenuItem>
                                );
                            }
                        })}
                    </DropdownMenuContent>
                </DropdownMenu>
                {renderCellStatus(order.id, "teamAssignment")}
            </div>
        );
    };

    return (
        <div className="w-full h-full overflow-auto border-t border-border/20 custom-scrollbar">
            {oneLine && (
                <div className="sticky left-0 z-30 flex flex-wrap items-center gap-2 border-b border-border/30 bg-card px-2 py-1 text-[11px] text-slate-800 dark:text-slate-200">
                    {pendingSheet ? (
                        <span className="text-slate-700 dark:text-slate-300">Click a heading to sort. Type under a heading to filter the loaded orders.</span>
                    ) : openChecks.length > 0 ? (
                        <>
                            <span className="font-semibold">
                                Showing {filteredAndSortedOrders.length} of {orders.length} loaded orders still missing: {sheetChecks.filter((c) => openChecks.includes(c.key)).map((c) => c.title.toLowerCase()).join(", ")}
                            </span>
                            <button type="button" onClick={() => setOpenChecks([])} className="rounded border border-slate-400 bg-white px-2 py-0.5 font-semibold text-slate-900 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-100">Show all</button>
                        </>
                    ) : (
                        <span className="text-slate-700 dark:text-slate-300">Click a check heading ({sheetChecks.map((c) => c.label).join(", ")}) to see the orders where it is still open.</span>
                    )}
                    <div className="ml-auto flex items-center gap-1" role="group" aria-label="Row height">
                        <span className="text-slate-700 dark:text-slate-300">Rows</span>
                        {([[false, "Compact"], [true, "Comfortable"]] as const).map(([c, label]) => (
                            <button key={label} type="button" onClick={() => setDensity(c)} aria-pressed={comfortable === c}
                                className={`rounded border px-2 py-0.5 font-semibold ${comfortable === c ? "border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-900" : "border-slate-400 bg-white text-slate-900 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-100"}`}>
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
            )}
            <table className={`min-w-[1100px] w-full border-collapse text-left table-fixed ${oneLine ? `sod-sheet ${comfortable ? "" : "sod-sheet-compact"}` : ""}`}>
                <thead className="bg-muted/80 border-b border-border/40 sticky top-0 z-40 backdrop-blur-md">
                    <tr className="text-muted-foreground font-black uppercase tracking-tight text-[9px]">
                        <th className="w-[36px] px-1 py-1.5 border-r border-border/20 text-center md:sticky md:left-0 bg-muted/90 z-50">
                            <Checkbox checked={isAllSelected} onCheckedChange={() => toggleAll()} className="border-slate-400 dark:border-slate-500 data-[state=checked]:border-primary data-[state=checked]:bg-primary" />
                        </th>
                        <th className={`${filterType === "install_closed" || filterType === "completed" ? "w-[225px] min-w-[225px]" : "w-[150px] min-w-[150px]"} px-2 py-1.5 border-r border-border/20 md:sticky md:left-[36px] bg-muted/90 z-50`}>
                            <div className="flex flex-col gap-1">
                                <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("soNum")}>
                                    <span>SO Number</span>
                                    {sortConfig?.key === "soNum" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                </div>
                                <input
                                    type="text"
                                    placeholder="Filter..."
                                    value={columnFilters.soNum || ""}
                                    onChange={(e) => setColumnFilters(prev => ({ ...prev, soNum: e.target.value }))}
                                    onClick={(e) => e.stopPropagation()}
                                    className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                />
                            </div>
                        </th>
                        {/* Dynamic columns based on filterType */}
                        {filterType === "completed" || filterType === "install_closed" ? (
                            <>
                                {filterType === "completed" && (
                                <th className="w-[110px] px-2 py-1.5 border-r border-border/20 align-top" title="The date the order is billed by; the month filter uses it">Install Closed Date</th>
                                )}
                                {isColumnVisible('completedDate') && (
                                <th className="w-[110px] px-2 py-1.5 border-r border-border/20 text-emerald-450 dark:text-emerald-400">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("completedDate")}>
                                            <span>{filterType === "completed" ? "Completed Date" : "Install Closed Date"}</span>
                                            {sortConfig?.key === "completedDate" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="DD/MM/YYYY"
                                            value={columnFilters.completedDate || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, completedDate: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('customerName') && (
                                <th className="w-[210px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("customerName")}>
                                            <span>Customer Details</span>
                                            {sortConfig?.key === "customerName" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter name or address..."
                                            value={columnFilters.customerName || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, customerName: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('voiceNumber') && (
                                <th className="w-[125px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("voiceNumber")}>
                                            <span>Voice</span>
                                            {sortConfig?.key === "voiceNumber" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.voiceNumber || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, voiceNumber: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {sheet && isColumnVisible('voiceNumber') && (
                                <th className="w-[136px] px-1.5 py-1.5 border-r border-border/20 normal-case" title="Order type as the SLT portal gives it">Order type</th>
                                )}
                                {isColumnVisible('ontSerialNumber') && (
                                <th className="w-[115px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("ontSerialNumber")}>
                                            <span>ONT Serial</span>
                                            {sortConfig?.key === "ontSerialNumber" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter serial..."
                                            value={columnFilters.ontSerialNumber || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, ontSerialNumber: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('teamId') && (
                                <th className="w-[145px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("teamId")}>
                                            <span>Contractor Team</span>
                                            {sortConfig?.key === "teamId" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <select
                                            value={columnFilters.teamId || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, teamId: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none font-sans font-normal text-foreground"
                                        >
                                            <option value="">All Teams</option>
                                            {contractors.map((c) => (
                                                <optgroup key={c.id} label={c.name}>
                                                    {c.teams && c.teams.length > 0 ? (
                                                        c.teams.map(t => (
                                                            <option key={t.id} value={t.id}>
                                                                {c.name} - {t.name}
                                                            </option>
                                                        ))
                                                    ) : (
                                                        <option value={c.id} disabled>
                                                            {c.name} (No Teams)
                                                        </option>
                                                    )}
                                                </optgroup>
                                            ))}
                                        </select>
                                    </div>
                                </th>
                                )}
                                {/* Install Closed: every row is INSTALL_CLOSED, so the Status column is left out of the sheet */}
                                {showStatusCol && isColumnVisible('status') && (
                                <th className="w-[120px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("status")}>
                                            <span>Status</span>
                                            {sortConfig?.key === "status" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.status || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, status: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {sheetChecks.map(({ key, label, title }) => {
                                    const on = openChecks.includes(key);
                                    return (
                                        <th key={key} className={`w-[44px] px-0 py-1.5 border-r border-border/20 text-center normal-case ${on ? "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200" : ""}`}>
                                            <button type="button" onClick={() => toggleOpenCheck(key)} aria-pressed={on}
                                                title={on ? `Showing only orders where "${title}" is still open. Click to show all.` : `${title}. Click to show only the orders where it is still open (check for invoicing).`}
                                                className="w-full font-black text-[9px] hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700">
                                                {label}{on ? " ✗" : ""}
                                            </button>
                                        </th>
                                    );
                                })}
                                {billingView && <th className="w-[150px] px-1.5 py-1.5 border-r border-border/20 normal-case" title="Check for invoicing: ready when every check is done">Invoice</th>}
                            </>
                        ) : filterType === "return" ? (
                            <>
                                {isColumnVisible('completedDate') && (
                                <th className="w-[95px] px-2 py-1.5 border-r border-border/20 text-rose-455 dark:text-rose-400">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("completedDate")}>
                                            <span>Return Date</span>
                                            {sortConfig?.key === "completedDate" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="DD/MM/YYYY"
                                            value={columnFilters.completedDate || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, completedDate: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('customerName') && (
                                <th className="w-[175px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("customerName")}>
                                            <span>Customer Details</span>
                                            {sortConfig?.key === "customerName" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter name or address..."
                                            value={columnFilters.customerName || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, customerName: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('voiceNumber') && (
                                <th className="w-[110px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("voiceNumber")}>
                                            <span>Voice</span>
                                            {sortConfig?.key === "voiceNumber" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.voiceNumber || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, voiceNumber: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('contractorId') && (
                                <th className="w-[135px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("contractorId")}>
                                            <span>Contractor</span>
                                            {sortConfig?.key === "contractorId" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <select
                                            value={columnFilters.contractorId || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, contractorId: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none font-sans font-normal text-foreground"
                                        >
                                            <option value="">All Teams</option>
                                            {contractors.map((c) => (
                                                <option key={c.id} value={c.id}>
                                                    {c.name}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('sltsStatus') && (
                                <th className="w-[90px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("sltsStatus")}>
                                            <span>Status</span>
                                            {sortConfig?.key === "sltsStatus" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <select
                                            value={columnFilters.sltsStatus || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, sltsStatus: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none font-sans font-normal text-foreground"
                                        >
                                            <option value="">All</option>
                                            <option value="RETURN">RETURN</option>
                                            <option value="INPROGRESS">IN PROGRESS</option>
                                            <option value="COMPLETED">COMPLETED</option>
                                        </select>
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('returnReason') && (
                                <th className="w-[140px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("returnReason")}>
                                            <span>Return Reason</span>
                                            {sortConfig?.key === "returnReason" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter reasons..."
                                            value={columnFilters.returnReason || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, returnReason: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('comments') && (
                                <th className="w-[150px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("comments")}>
                                            <span>Comments/Notes</span>
                                            {sortConfig?.key === "comments" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter comments..."
                                            value={columnFilters.comments || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, comments: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                            </>
                        ) : (
                            // PENDING (Dispatcher Grid)
                            <>
                                {pendingSheet && (
                                <th className="w-[92px] min-w-[92px] px-2 py-1.5 border-r border-border/20" title="Days since the order was received">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("receivedDate")}>
                                            <span>Waiting</span>
                                            {sortConfig?.key === "receivedDate" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="DD/MM/YYYY"
                                            value={columnFilters.receivedDate || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, receivedDate: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('customerName') && (
                                <th className={`${pendingSheet ? "w-[210px] min-w-[210px]" : "w-[170px] min-w-[170px]"} px-2 py-1.5 border-r border-border/20`}>
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("customerName")}>
                                            <span>Customer Details</span>
                                            {sortConfig?.key === "customerName" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter name or address..."
                                            value={columnFilters.customerName || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, customerName: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('voiceNumber') && (
                                <th className={`${pendingSheet ? "w-[115px] min-w-[115px]" : "w-[95px] min-w-[95px]"} px-2 py-1.5 border-r border-border/20`}>
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("voiceNumber")}>
                                            <span>Voice</span>
                                            {sortConfig?.key === "voiceNumber" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.voiceNumber || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, voiceNumber: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {pendingSheet && isColumnVisible('voiceNumber') && (
                                <th className="w-[136px] min-w-[136px] px-2 py-1.5 border-r border-border/20 normal-case" title="Order type as the SLT portal gives it">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("orderType")}>
                                            <span>Order type</span>
                                            {sortConfig?.key === "orderType" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.orderType || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, orderType: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('dp') && (
                                 <th className="w-[110px] min-w-[110px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("dp")}>
                                            <span>DP</span>
                                            {sortConfig?.key === "dp" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.dp || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, dp: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('contractorId') && (
                                <th className="w-[115px] min-w-[115px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("contractorId")}>
                                            <span>Contractor</span>
                                            {sortConfig?.key === "contractorId" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <select
                                            value={columnFilters.contractorId || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, contractorId: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none font-sans font-normal text-foreground"
                                        >
                                            <option value="">All Teams</option>
                                            {contractors.map((c) => (
                                                <option key={c.id} value={c.id}>
                                                    {c.name}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('sltsStatus') && (
                                <th className="w-[95px] min-w-[95px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("sltsStatus")}>
                                            <span>Status</span>
                                            {sortConfig?.key === "sltsStatus" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <select
                                            value={columnFilters.sltsStatus || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, sltsStatus: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none font-sans font-normal text-foreground"
                                        >
                                            <option value="">All</option>
                                            <option value="PENDING">PENDING</option>
                                            <option value="INPROGRESS">IN PROGRESS</option>
                                            <option value="ASSIGNED">ASSIGNED</option>
                                            <option value="COMPLETED">COMPLETED</option>
                                            <option value="RETURN">RETURN</option>
                                            <option value="DISAPPEARED">DISAPPEARED</option>
                                        </select>
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('scheduledDate') && (
                                 <th className="w-[105px] min-w-[105px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("scheduledDate")}>
                                            <span>Appointment</span>
                                            {sortConfig?.key === "scheduledDate" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="DD/MM/YYYY"
                                            value={columnFilters.scheduledDate || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, scheduledDate: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-mono font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                                {isColumnVisible('comments') && (
                                <th className="w-[125px] min-w-[125px] px-2 py-1.5 border-r border-border/20">
                                    <div className="flex flex-col gap-1">
                                        <div className="flex items-center justify-between cursor-pointer hover:text-foreground transition-colors" onClick={() => onSort("comments")}>
                                            <span>Comments/Notes</span>
                                            {sortConfig?.key === "comments" && (sortConfig.direction === "asc" ? "▲" : "▼")}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Filter..."
                                            value={columnFilters.comments || ""}
                                            onChange={(e) => setColumnFilters(prev => ({ ...prev, comments: e.target.value }))}
                                            onClick={(e) => e.stopPropagation()}
                                            className="h-5 px-1 py-0.5 text-[8.5px] w-full bg-background border border-border/40 rounded focus:border-primary focus:outline-none placeholder:opacity-50 font-sans font-normal text-foreground"
                                        />
                                    </div>
                                </th>
                                )}
                            </>
                        )}
                        <th className="w-[100px] min-w-[100px] text-center md:sticky md:right-0 bg-muted/90 z-50">Actions</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-border/25">
                    {filteredAndSortedOrders.length > 0 ? (
                        filteredAndSortedOrders.map((order, index) => {
                            const sla = (filterType === "pending" || filterType === "disappeared") ? getSlaAgingBadge(order.receivedDate) : null;
                            const rowBg = pendingSheet ? '' : (sla?.rowClassName || '');
                            const stickyBg = rowBg ? 'bg-inherit' : 'bg-card';
                            
                            return (
                            <tr
                                key={order.id}
                                className={`hover:bg-primary/[0.05] dark:hover:bg-primary/[0.08] border-b border-border/10 transition-colors ${
                                    selectedIds.has(order.id) ? "bg-primary/10" : ""
                                } ${rowBg} ${oneLine ? `whitespace-nowrap ${comfortable ? "h-10" : "h-7"}` : ""}`}
                            >
                                {/* Checkbox */}
                                <td className={`px-1 text-center border-r border-border/15 md:sticky md:left-0 z-20 ${stickyBg}`}>
                                    <Checkbox checked={selectedIds.has(order.id)} onCheckedChange={() => toggleSelect(order.id)} className="border-slate-400 dark:border-slate-500 data-[state=checked]:border-primary data-[state=checked]:bg-primary" />
                                </td>
                                {/* SO Number (Read-only, clickable details) */}
                                <td className={`px-2 font-mono font-bold text-[10px] border-r border-border/15 md:sticky md:left-[36px] z-20 ${stickyBg}`}>
                                    <div className={oneLine ? "flex items-center gap-1 min-w-0" : "flex flex-col gap-0.5 py-0.5 min-w-0"}>
                                        <button
                                            type="button"
                                            className={`${oneLine ? "min-w-0 flex-1" : "w-full"} text-foreground hover:text-primary transition-colors text-left truncate font-bold`}
                                            onClick={() => onOpenModal(order, "detail")}
                                            title={pendingSheet
                                                ? `${order.soNum}: view details${order.receivedDate ? `
Received ${fmtColomboDate(order.receivedDate)}` : ""}`
                                                : sheet
                                                ? `${order.soNum}: view details${order.receivedDate ? `\nReceived ${fmtColomboDate(order.receivedDate)}` : ""}${order.receivedDate && order.completedDate ? `, closed in ${Math.max(0, Math.floor((new Date(order.completedDate).getTime() - new Date(order.receivedDate).getTime()) / 86_400_000))} days` : ""}`
                                                : `${order.soNum} — View Details`}
                                        >
                                            {order.soNum}
                                        </button>
                                        <PortalMaterialCell order={order} onOpen={() => onOpenModal(order, "detail")} />
                                        {/* Badges/dates live on the second line so the OFFLINE tag can never squeeze the SO number out of view */}
                                        <div className={`flex items-center gap-1.5 font-sans min-w-0 ${oneLine ? "shrink-0" : "flex-wrap"}`}>
                                            {(order.isOfflineWorkOrder || order.completionMode?.toUpperCase() === 'OFFLINE' || order.status?.toUpperCase() === 'OFFLINE' || String(order.completionMode).toUpperCase().includes('OFFLINE')) && (
                                                <span
                                                    className={`${oneLine ? "p-0.5" : "px-1.5 py-0.5"} text-[8px] font-black uppercase rounded-md bg-rose-600 text-white shadow-xs shrink-0 inline-flex items-center gap-1 cursor-help`}
                                                    title={`Offline Work Order Connection (${order.offlineReference || 'Contractor Entry'})`}
                                                    aria-label="Offline work order"
                                                >
                                                    <WifiOff className="w-2.5 h-2.5 text-white" />
                                                    {!oneLine && "OFFLINE"}
                                                </span>
                                            )}
                                            {/* Install Closed and Completed sheets show "No contractor" in the Contractor cell */}
                                            {order.isManualEntry && (
                                                <span
                                                    className="px-1.5 py-0.5 text-[8px] font-black uppercase rounded-md bg-slate-700 text-white shrink-0 cursor-help"
                                                    title="Entered by hand, not received from the SLT portal"
                                                >
                                                    MANUAL
                                                </span>
                                            )}
                                            {order.replacedBy && (
                                                <span
                                                    className={`${oneLine ? "p-0.5" : "px-1.5 py-0.5"} text-[8px] font-black uppercase rounded-md border border-slate-600 bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100 shrink-0 inline-flex items-center gap-1 cursor-help`}
                                                    title={`SLT gave this connection a new SO number: ${order.replacedBy.soNum} (${order.replacedBy.sltsStatus.replace(/_/g, " ").toLowerCase()}). This number was replaced.`}
                                                    aria-label={`Replaced by ${order.replacedBy.soNum}`}
                                                >
                                                    <Replace className="w-3 h-3" />
                                                    {!oneLine && `Replaced by ${order.replacedBy.soNum}`}
                                                </span>
                                            )}
                                            {order.replaces && (
                                                <span
                                                    className={`${oneLine ? "p-0.5" : "px-1.5 py-0.5"} text-[8px] font-black uppercase rounded-md border border-indigo-600 bg-indigo-50 text-indigo-900 dark:bg-indigo-500/15 dark:text-indigo-100 shrink-0 inline-flex items-center gap-1 cursor-help`}
                                                    title={`This order carries on the earlier SO number ${order.replaces}, which SLT replaced. Its team, appointment and notes were taken over.`}
                                                    aria-label={`Replaces ${order.replaces}`}
                                                >
                                                    <Replace className="w-3 h-3" />
                                                    {!oneLine && `Replaces ${order.replaces}`}
                                                </span>
                                            )}
                                            {order.completionMode === "PORTAL_ERROR" && (
                                                <span
                                                    className="px-1 py-0.5 text-[8px] font-black uppercase rounded-md border border-amber-600 bg-amber-100 text-amber-950 dark:bg-amber-500/15 dark:text-amber-100 shrink-0 cursor-help"
                                                    title="Closed by hand because of a portal error: the SLT portal kept listing the order as open. No contractor or material was recorded."
                                                >
                                                    PE
                                                </span>
                                            )}
                                            {pendingSheet && order.portalMissingSince && (() => {
                                                const since = new Date(order.portalMissingSince);
                                                const days = slCalendarDaysBetween(since, new Date());
                                                return (
                                                    <span
                                                        className="p-0.5 rounded-md border border-slate-500 bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100 shrink-0 inline-flex items-center justify-center cursor-help"
                                                        title={`Not on the SLT portal list since ${fmtColomboDate(since)} (${days} day${days === 1 ? "" : "s"}). The status is unchanged.${order.portalSearchStatus ? ` i-Shamp search: ${order.portalSearchStatus}.` : ""} Check the order in i-Shamp; if it is gone or with another contractor, set its status to Disappeared.`}
                                                        aria-label="Not on the SLT portal list"
                                                    >
                                                        <CloudOff className="w-3 h-3" />
                                                    </span>
                                                );
                                            })()}
                                            {(() => {
                                                const prevRet = getPreviousReturnDetails(order.comments);
                                                if (!prevRet.isReassigned) return null;
                                                return (
                                                    <span 
                                                        className="px-1 py-0.5 text-[7.5px] font-black uppercase rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 shrink-0 inline-flex items-center gap-0.5 cursor-help" 
                                                        title={prevRet.tooltip}
                                                        aria-label="Re-assigned"
                                                    >
                                                        {oneLine ? "RA" : "RE-ASSIGNED"}
                                                    </span>
                                                );
                                            })()}
                                         {/* Received Date Subtext & Dynamic KPI Aging/Turnaround Indicator */}
                                         {(() => {
                                             if (oneLine) return null; // the sheet keeps one line: the received date is in the SO number's tooltip (Pending SOD has its own Waiting column)
                                             const effectiveDate = order.receivedDate ? new Date(order.receivedDate) : (order.statusDate ? new Date(order.statusDate) : (order.createdAt ? new Date(order.createdAt) : null));
                                             if (!effectiveDate || isNaN(effectiveDate.getTime())) return null;

                                             return (
                                                 <div className="flex items-center gap-1.5 font-sans">
                                                     <span className="text-[8.5px] font-medium text-muted-foreground font-mono" title="SO Issue / Received Date">
                                                         {fmtColomboDate(effectiveDate)}
                                                     </span>
                                                 </div>
                                             );
                                         })()}
                                        </div>
                                    </div>
                                </td>

                                {/* COMPLETED & INSTALL CLOSED VIEW */}
                                {(filterType === "completed" || filterType === "install_closed") && (
                                    <>
                                        {filterType === "completed" && (
                                        <td className="px-2 border-r border-border/15 text-[10px] font-bold text-slate-800 dark:text-slate-200 font-mono">
                                            {order.installClosedAt || order.completedDate ? fmtColomboDate(order.installClosedAt ?? order.completedDate) : "-"}
                                        </td>
                                        )}
                                        {isColumnVisible('completedDate') && (
                                        <td className="px-2 border-r border-border/15 text-[10px] font-bold text-emerald-700 dark:text-emerald-400 font-mono">
                                            {filterType === "completed"
                                                ? (shownCompletedDate(order) ? fmtColomboDate(shownCompletedDate(order)) : "-")
                                                : order.installClosedAt || order.completedDate || order.statusDate
                                                    ? fmtColomboDate(order.installClosedAt || order.completedDate || order.statusDate)
                                                    : "-"
                                            }
                                        </td>
                                        )}
                                        {isColumnVisible('customerName') && (sheet ? (
                                        <td className="px-2 border-r border-border/15 text-[10px] text-foreground font-bold truncate" title={`${order.customerName || "-"}${order.address ? `\n${order.address}` : ""}`}>
                                            <PortalStatusMark order={order} />{order.customerName || "-"}
                                        </td>
                                        ) : (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] text-foreground" title={`${order.customerName || ""} - ${order.address || ""}`}>
                                            <div className="max-w-[175px] flex flex-col gap-0.5">
                                                <span className="font-bold truncate leading-tight"><PortalStatusMark order={order} />{order.customerName || "-"}</span>
                                                {order.address && <span className="text-muted-foreground font-normal truncate leading-tight">{order.address}</span>}
                                            </div>
                                        </td>
                                        ))}
                                        {isColumnVisible('voiceNumber') && (sheet ? (
                                        <>
                                            <td className="px-2 border-r border-border/15 text-[10px] font-mono font-medium text-foreground truncate">{order.voiceNumber || "-"}</td>
                                            <td className="px-1.5 border-r border-border/15 text-[10px] font-medium uppercase text-slate-800 dark:text-slate-200 truncate" title={order.orderType || undefined}>{order.orderType || "-"}</td>
                                        </>
                                        ) : (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] font-medium text-foreground truncate" title={`${order.voiceNumber || ""} - ${order.orderType || ""}`}>
                                            <div className="flex flex-col gap-0.5">
                                                <span>{order.voiceNumber || "-"}</span>
                                                {order.orderType && <span className="text-[8.5px] text-muted-foreground font-semibold uppercase">{order.orderType}</span>}
                                            </div>
                                        </td>
                                        ))}
                                        {isColumnVisible('ontSerialNumber') && (
                                        <td className="relative border-r border-border/15 p-0">
                                            <input
                                                type="text"
                                                defaultValue={order.ontSerialNumber || ""}
                                                onBlur={(e) => handleSaveField(order.id, "ontSerialNumber", e.target.value)}
                                                onKeyDown={(e) => handleKeyDown(e, index, "ontSerialNumber")}
                                                data-row-index={index}
                                                data-field="ontSerialNumber"
                                                className={cellInputClass}
                                                placeholder="N/A"
                                            />
                                            {renderCellStatus(order.id, "ontSerialNumber")}
                                        </td>
                                        )}
                                        {isColumnVisible('teamId') && (
                                        <td className="relative border-r border-border/15 p-0">
                                            {renderContractorTeamDropdown(order, index)}
                                        </td>
                                        )}
                                        {showStatusCol && isColumnVisible('status') && (
                                        <td className="px-2 border-r border-border/15">
                                            <span className={`px-2 py-0.5 rounded-full font-black text-[10px] uppercase border ${getStatusColorClass(getComputedSodStatus(order))}`} title={`Portal: ${order.sltsStatus || "-"} / Workflow: ${order.status || "-"}`}>
                                                {getComputedSodStatus(order)}
                                            </span>
                                        </td>
                                        )}
                                        {renderSheetCheckCells(order)}
                                    </>
                                )}

                                {/* RETURN VIEW */}
                                {filterType === "return" && (
                                    <>
                                        {isColumnVisible('completedDate') && (
                                        <td className="px-2 border-r border-border/15 text-[10px] font-bold text-rose-500 font-mono">
                                            {(order.completedDate || order.statusDate) ? (
                                                <div className="flex flex-col leading-tight">
                                                    <span>{fmtColomboDate(order.completedDate || order.statusDate)}</span>
                                                    <span className="text-[7.5px] font-semibold text-rose-400/80">{fmtColomboTime(order.completedDate || order.statusDate)}</span>
                                                </div>
                                            ) : "-"}
                                        </td>
                                        )}
                                        {isColumnVisible('customerName') && (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] text-foreground" title={`${order.customerName || ""} - ${order.address || ""}`}>
                                            <div className="max-w-[210px] flex flex-col gap-0.5">
                                                <span className="font-bold truncate leading-tight">{order.customerName || "-"}</span>
                                                {order.address && <span className="text-muted-foreground font-normal truncate leading-tight">{order.address}</span>}
                                            </div>
                                        </td>
                                        )}
                                        {isColumnVisible('voiceNumber') && (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] font-medium text-foreground truncate" title={`${order.voiceNumber || ""} - ${order.orderType || ""}`}>
                                            <div className="flex flex-col gap-0.5">
                                                <span>{order.voiceNumber || "-"}</span>
                                                {order.orderType && <span className="text-[8.5px] text-muted-foreground font-semibold uppercase">{order.orderType}</span>}
                                            </div>
                                        </td>
                                        )}
                                        {isColumnVisible('contractorId') && (
                                        <td className="relative border-r border-border/15 p-0">
                                            {renderContractorTeamDropdown(order, index)}
                                        </td>
                                        )}
                                        {isColumnVisible('sltsStatus') && (
                                        <td className="relative border-r border-border/15 p-0">
                                            <select
                                                value={order.sltsStatus}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    if (val === "COMPLETED") {
                                                        e.target.value = order.sltsStatus;
                                                        onOpenModal(order, "action");
                                                        return;
                                                    }
                                                    handleSaveField(order.id, "sltsStatus", val);
                                                }}
                                                onKeyDown={(e) => handleKeyDown(e, index, "sltsStatus")}
                                                data-row-index={index}
                                                data-field="sltsStatus"
                                                className="w-full h-full bg-transparent border-none focus:outline-none focus:ring-1 focus:ring-blue-500/80 focus:bg-background/90 pl-1 pr-3 py-1 text-[10px] font-black text-rose-400"
                                            >
                                                <option value="RETURN">RETURN</option>
                                                <option value="INPROGRESS">IN PROGRESS</option>
                                                {filterType !== "return" && <option value="COMPLETED">COMPLETED</option>}
                                            </select>
                                            {renderCellStatus(order.id, "sltsStatus")}
                                        </td>
                                        )}
                                        {isColumnVisible('returnReason') && (
                                        <td className="px-2 border-r border-border/15 text-[10px] truncate font-semibold text-rose-500 uppercase" title={['INSTALL_CLOSED', 'COMPLETED'].includes(order.sltsStatus) ? "" : (order.returnReason || "")}>
                                            {['INSTALL_CLOSED', 'COMPLETED'].includes(order.sltsStatus) ? "-" : (order.returnReason || "-")}
                                        </td>
                                        )}
                                        {isColumnVisible('comments') && (
                                        <td className="relative border-r border-border/15 p-0 group">
                                            <input
                                                type="text"
                                                defaultValue={order.comments || ""}
                                                onBlur={(e) => handleSaveField(order.id, "comments", e.target.value)}
                                                onKeyDown={(e) => handleKeyDown(e, index, "comments")}
                                                data-row-index={index}
                                                data-field="comments"
                                                className="w-full h-full bg-transparent border-none focus:outline-none focus:ring-1 focus:ring-blue-500/80 focus:bg-background/90 pl-1.5 pr-6 py-1 text-[10px] font-sans text-foreground rounded transition-all placeholder:opacity-35"
                                                placeholder="No comments"
                                            />
                                            {order.comments && order.comments.length > 20 && (
                                                <button
                                                    type="button"
                                                    onClick={() => onOpenModal(order, "comment")}
                                                    className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center p-0.5 bg-background/80 rounded"
                                                    title="View Full Comments"
                                                >
                                                    <Info className="w-3.5 h-3.5 text-blue-400 hover:text-blue-500" />
                                                </button>
                                            )}
                                            {renderCellStatus(order.id, "comments")}
                                        </td>
                                        )}
                                    </>
                                )}

                                {/* PENDING / DISPATCH VIEW */}
                                {(filterType === "pending" || filterType === "disappeared") && (
                                    <>
                                        {pendingSheet && (() => {
                                            const waited = order.receivedDate ?? order.statusDate ?? order.createdAt ?? null;
                                            const waitedSla = getSlaAgingBadge(waited);
                                            return (
                                                <td className="px-2 border-r border-border/15 text-[10px]" title={waited ? `Received ${fmtColomboDate(waited)}` : "No received date"}>
                                                    <span className="font-mono text-foreground">{waited ? fmtColomboDate(waited).slice(0, 5) : "-"}</span>
                                                    <span className={`ml-1.5 font-black ${waitedSla.className.replace("animate-pulse", "")}`}>{waited ? waitedSla.text.replace(" OVERDUE", "+") : ""}</span>
                                                </td>
                                            );
                                        })()}
                                        {isColumnVisible('customerName') && (pendingSheet ? (
                                        <td className="px-2 border-r border-border/15 text-[10px] text-foreground font-bold truncate" title={`${order.customerName || "-"}${order.address ? `\n${order.address}` : ""}`}>
                                            {order.customerName || "-"}
                                        </td>
                                        ) : (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] text-foreground" title={`${order.customerName || ""} - ${order.address || ""}`}>
                                            <div className="max-w-[175px] flex flex-col gap-0.5">
                                                <span className="font-bold truncate leading-tight">{order.customerName || "-"}</span>
                                                {order.address && <span className="text-muted-foreground font-normal truncate leading-tight">{order.address}</span>}
                                            </div>
                                        </td>
                                        ))}
                                        {isColumnVisible('voiceNumber') && (pendingSheet ? (
                                        <>
                                            <td className="px-2 border-r border-border/15 text-[10px] font-mono font-medium text-foreground truncate">{order.voiceNumber || "-"}</td>
                                            <td className="px-1.5 border-r border-border/15 text-[10px] font-medium uppercase text-slate-800 dark:text-slate-200 truncate" title={order.orderType || undefined}>{order.orderType || "-"}</td>
                                        </>
                                        ) : (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] font-medium text-foreground truncate" title={`${order.voiceNumber || ""} - ${order.orderType || ""}`}>
                                            <div className="flex flex-col gap-0.5">
                                                <span>{order.voiceNumber || "-"}</span>
                                                {order.orderType && <span className="text-[8.5px] text-muted-foreground font-semibold uppercase">{order.orderType}</span>}
                                            </div>
                                        </td>
                                        ))}
                                        {isColumnVisible('dp') && (
                                        <td className="px-2 border-r border-border/15 py-1 text-[10px] font-mono text-foreground truncate max-w-[120px]" title={order.dp || ""}>
                                            {order.dp || "-"}
                                        </td>
                                        )}
                                        {isColumnVisible('contractorId') && (
                                        <td className="relative border-r border-border/15 p-0">
                                            {renderContractorTeamDropdown(order, index)}
                                        </td>
                                        )}
                                        {isColumnVisible('sltsStatus') && (
                                        <td className="relative border-r border-border/15 p-0">
                                            <select
                                                value={order.sltsStatus}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    if (val === "COMPLETED") {
                                                        e.target.value = order.sltsStatus;
                                                        onOpenModal(order, "action");
                                                        return;
                                                    }
                                                    if (val === "RETURN" && order.sltsStatus !== "RETURN") {
                                                        e.target.value = order.sltsStatus;
                                                        onPendingReturn?.(order);
                                                        return;
                                                    }
                                                    handleSaveField(order.id, "sltsStatus", val);
                                                }}
                                                onKeyDown={(e) => handleKeyDown(e, index, "sltsStatus")}
                                                data-row-index={index}
                                                data-field="sltsStatus"
                                                className={`w-full h-full bg-transparent border-none focus:outline-none focus:ring-1 focus:ring-blue-500/80 focus:bg-background/90 pl-1 pr-3 py-1 text-[10px] font-black ${
                                                    order.sltsStatus === "COMPLETED" ? "text-emerald-500" :
                                                    order.sltsStatus === "ASSIGNED" ? "text-emerald-600" :
                                                    order.sltsStatus === "RETURN" ? "text-rose-500" : 
                                                    order.sltsStatus === "OFFLINE" ? "text-slate-400" : 
                                                    order.sltsStatus === "PROV_CLOSED" ? "text-blue-500" : order.sltsStatus === "DISAPPEARED" ? "text-gray-500" : "text-amber-500"
                                                }`}
                                            >
                                                <option value="PENDING">PENDING</option>
                                                <option value="INPROGRESS">IN PROGRESS</option>
                                                <option value="ASSIGNED">ASSIGNED</option>
                                                <option value="PROV_CLOSED">PROV CLOSED</option>
                                                <option value="COMPLETED">COMPLETED</option>
                                                <option value="RETURN">RETURN</option>
                                                <option value="DISAPPEARED">DISAPPEARED</option>
                                            </select>
                                            {renderCellStatus(order.id, "sltsStatus")}
                                        </td>
                                        )}
                                        {isColumnVisible('scheduledDate') && (
                                        <td className="relative border-r border-border/15 p-0 w-[105px] min-w-[105px]">
                                            <div className={`relative w-full ${pendingSheet ? "" : "min-h-[32px]"} flex items-center justify-center px-1 py-0.5`}>
                                                <input
                                                    type="date"
                                                    value={order.scheduledDate ? new Date(order.scheduledDate).toISOString().split("T")[0] : ""}
                                                    onChange={(e) => handleSaveField(order.id, "scheduledDate", e.target.value)}
                                                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                                                    title={order.scheduledTime ? `Appointment: ${new Date(order.scheduledDate!).toLocaleDateString('en-GB')} at ${order.scheduledTime}` : "Click to set appointment date"}
                                                />
                                                <div className={`text-[9.5px] font-mono font-bold px-1 py-0.5 rounded transition-colors text-center flex ${pendingSheet ? "flex-row gap-1 whitespace-nowrap" : "flex-col"} items-center leading-tight w-full ${
                                                    order.scheduledDate 
                                                        ? "text-indigo-600 dark:text-indigo-400 bg-indigo-500/15 border border-indigo-500/30" 
                                                        : "text-muted-foreground/40 font-normal hover:text-foreground"
                                                }`}>
                                                    {order.scheduledDate ? (
                                                        <>
                                                            <span>{new Date(order.scheduledDate).toLocaleDateString('en-GB')}</span>
                                                            {order.scheduledTime && (
                                                                <span className="text-[8.5px] font-extrabold text-indigo-700 dark:text-indigo-300 truncate max-w-full">
                                                                    {order.scheduledTime}
                                                                </span>
                                                            )}
                                                        </>
                                                    ) : "-"}
                                                </div>
                                            </div>
                                            {renderCellStatus(order.id, "scheduledDate")}
                                        </td>
                                        )}
                                        {isColumnVisible('comments') && (
                                        <td className="relative border-r border-border/15 p-0 group">
                                            <input
                                                type="text"
                                                defaultValue={order.comments || ""}
                                                onBlur={(e) => handleSaveField(order.id, "comments", e.target.value)}
                                                onKeyDown={(e) => handleKeyDown(e, index, "comments")}
                                                data-row-index={index}
                                                data-field="comments"
                                                className="w-full h-full bg-transparent border-none focus:outline-none focus:ring-1 focus:ring-blue-500/80 focus:bg-background/90 pl-1.5 pr-6 py-1 text-[10px] font-sans text-foreground rounded transition-all placeholder:opacity-35"
                                                placeholder="No comments"
                                            />
                                            {order.comments && order.comments.length > 20 && (
                                                <button
                                                    type="button"
                                                    onClick={() => onOpenModal(order, "comment")}
                                                    className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center p-0.5 bg-background/80 rounded"
                                                    title="View Full Comments"
                                                >
                                                    <Info className="w-3.5 h-3.5 text-blue-400 hover:text-blue-500" />
                                                </button>
                                            )}
                                            {renderCellStatus(order.id, "comments")}
                                        </td>
                                        )}
                                    </>
                                )}

                                {/* Sticky Actions column */}
                                <td className={`text-center border-l border-border/15 md:sticky md:right-0 z-30 shadow-[-2px_0_5px_-2px_rgba(0,0,0,0.1)] ${stickyBg}`}>
                                    <div className="flex items-center gap-1 justify-center py-0.5">
                                        <Button
                                            size="icon"
                                            variant="ghost"
                                            className="h-6 w-6"
                                            title="Order Info"
                                            onClick={() => onOpenModal(order, "detail")}
                                        >
                                            <Info className="w-3.5 h-3.5 text-muted-foreground/60" />
                                        </Button>
                                        <Button
                                            size="icon"
                                            variant="ghost"
                                            className={`h-6 w-6 relative ${order.comments ? "bg-amber-500/10" : ""}`}
                                            title="Comments History"
                                            onClick={() => onOpenModal(order, "comment")}
                                        >
                                            <MessageSquare className={`w-3.5 h-3.5 ${order.comments ? "text-amber-400" : "text-muted-foreground/40"}`} />
                                            {order.comments && (
                                                <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-amber-500" />
                                            )}
                                        </Button>
                                        {filterType === "pending" && 
                                          !["INSTALL_CLOSED", "CLOSED", "COMPLETED", "RETURNED", "RETIN"].includes(order.sltsStatus || order.status || "") && (
                                             <Button
                                                 size="icon"
                                                 variant="ghost"
                                                 className="h-6 w-6 hover:bg-indigo-500/10"
                                                 title="Schedule Appointment"
                                                 onClick={() => onOpenModal(order, "schedule")}
                                             >
                                                 <Calendar className="w-3.5 h-3.5 text-indigo-400" />
                                             </Button>
                                         )}
                                        {filterType !== "return" && (
                                        <Button
                                            size="icon"
                                            variant="ghost"
                                            className="h-6 w-6 hover:bg-emerald-500/10"
                                            title="Confirm Completion"
                                            onClick={() => onOpenModal(order, "action")}
                                        >
                                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                                        </Button>
                                        )}
                                    </div>
                                </td>
                            </tr>
                        );
                    })
                    ) : (
                        <tr>
                            <td colSpan={20} className="px-3 py-16 text-center">
                                <div className="flex flex-col items-center gap-2">
                                    <div className="w-10 h-10 rounded-xl bg-muted/60 border border-border/30 flex items-center justify-center">
                                        <Info className="w-5 h-5 text-muted-foreground/30" />
                                    </div>
                                    <p className="text-xs font-semibold text-muted-foreground">No matching records</p>
                                    <p className="text-[10px] text-muted-foreground/60">Try adjusting column filters above</p>
                                </div>
                            </td>
                        </tr>
                    )}
                </tbody>
            </table>
        </div>
    );
}
