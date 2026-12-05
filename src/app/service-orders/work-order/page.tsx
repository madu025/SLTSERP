"use client";

import { passPortalMaterial } from "./components/PortalMaterialCell";
import React, { useState, useEffect, Suspense } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import Sidebar from "@/components/Sidebar";
import Header from "@/components/Header";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { RefreshCw, Plus, Layers, Filter, Search, Calendar, FileSpreadsheet, AlertCircle, ChevronUp, ChevronDown, Download, X } from "lucide-react";
import { toast } from "sonner";
import { ServiceOrder } from "@/types/service-order";
import { OrderActionData, Contractor, InventoryItem, OrderCompletionData } from "@/types/service-order/order-action.types";

interface OPMC {
    id: string;
    rtom: string;
    name?: string;
}

import { useSODOperations } from "./hooks/useSODOperations";
import { useSODTable } from "./hooks/useSODTable";
import { shownCompletedDate } from "@/lib/sod-dates";
import { shownSodStatus } from "@/lib/sod-portal-status";
import { SODSummary } from "./components/SODSummary";
import { SODSheetTable } from "./components/SODSheetTable";
import { useTableColumnSettings } from "@/hooks/useTableColumnSettings";
import { RBAC_PERMISSIONS } from '@/config/rbac-permissions';

const ManualEntryModal = dynamic(() => import("@/components/modals/ManualEntryModal"), { ssr: false });
const ScheduleModal = dynamic(() => import("@/components/modals/ScheduleModal"), { ssr: false });
const CommentModal = dynamic(() => import("@/components/modals/CommentModal"), { ssr: false });
const DetailModal = dynamic(() => import("@/components/modals/DetailModal"), { ssr: false });
const OrderActionModal = dynamic(() => import("@/components/modals/OrderActionModal"), { ssr: false });
const ExcelImportModal = dynamic(() => import("@/components/modals/ExcelImportModal"), { ssr: false });


function ServiceOrdersContent({ filterType = 'pending', pageTitle = 'Service Orders' }: { filterType?: 'pending' | 'install_closed' | 'completed' | 'return' | 'disappeared'; pageTitle?: string; }) {
    const queryClient = useQueryClient();
    const searchParams = useSearchParams();
    const urlSearch = searchParams.get('search');
    const urlRtom = searchParams.get('rtom');
    const urlCheck = searchParams.get('check');

    const hasSetDefault = React.useRef(false);
    const hasAppliedUrlRtom = React.useRef(false);

    // Filter State
    const [selectedRtomId, setSelectedRtomId] = useState<string>("");
    const [selectedRtom, setSelectedRtom] = useState<string>("");
    const [selectedMonth, setSelectedMonth] = useState<string>(String(new Date().getMonth() + 1));
    const [selectedYear, setSelectedYear] = useState<string>(String(new Date().getFullYear()));
    const [searchTerm, setSearchTerm] = useState(urlSearch || "");
    const [debouncedSearchTerm, setDebouncedSearchTerm] = useState(urlSearch || "");
    const [currentPage, setCurrentPage] = useState(1);
    const PAGE_LIMIT = 50;

    useEffect(() => {
        const handler = setTimeout(() => {
            setDebouncedSearchTerm(searchTerm);
        }, 400);
        return () => clearTimeout(handler);
    }, [searchTerm]);
    // Initialize with consistent default to avoid hydration mismatch
    // Then read from localStorage after mount
    const [showMetrics, setShowMetrics] = useState<boolean>(true);
    useEffect(() => {
        const timer = setTimeout(() => {
            const stored = localStorage.getItem('sod_show_metrics');
            if (stored !== null) {
                setShowMetrics(stored !== 'false');
            }
        }, 0);
        return () => clearTimeout(timer);
    }, []);
    const [statusFilter, setStatusFilter] = useState(filterType === 'completed' || filterType === 'install_closed' ? 'ALL' : 'DEFAULT');
    const [patFilter, setPatFilter] = useState(pageTitle === 'Invoicable Service Orders' ? 'READY' : "ALL");
    const [matFilter, setMatFilter] = useState("ALL");
    const [offlineOnly, setOfflineOnly] = useState(false);
    // Pending list: only the open orders noted as off the SLT portal list
    const [missingOnly, setMissingOnly] = useState(false);
    // The check on finished orders: '' = all, 'waiting', 'nocontractor', 'ready'
    const [checkFilter, setCheckFilter] = useState(['waiting', 'nocontractor', 'ready'].includes(urlCheck ?? '') ? (urlCheck as string) : '');
    const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
    // Typing under a heading asks the server once the typing pauses
    const [debouncedColumnFilters, setDebouncedColumnFilters] = useState<Record<string, string>>({});
    useEffect(() => {
        const timer = setTimeout(() => setDebouncedColumnFilters(columnFilters), 400);
        return () => clearTimeout(timer);
    }, [columnFilters]);
    const [sortConfig, setSortConfig] = useState<{ key: keyof ServiceOrder; direction: "asc" | "desc" } | null>({
        key: filterType === 'completed' || filterType === 'install_closed' || filterType === 'return' ? 'completedDate' : (filterType === 'disappeared' ? 'statusDate' : 'createdAt'),
        direction: "desc"
    });

    // Modals State
    const [showManualModal, setShowManualModal] = useState(false);
    const [showScheduleModal, setShowScheduleModal] = useState(false);
    const [showCommentModal, setShowCommentModal] = useState(false);
    const [showDetailModal, setShowDetailModal] = useState(false);
    const [showActionModal, setShowActionModal] = useState(false);
    const [showExcelModal, setShowExcelModal] = useState(false);
    const [selectedOrder, setSelectedOrder] = useState<ServiceOrder | null>(null);
    const [pendingReturnOrder, setPendingReturnOrder] = useState<ServiceOrder | null>(null);

    const clearSodNotifications = React.useCallback(async () => {
        if (!selectedRtomId) return;
        try {
            await fetch(`/api/notifications?link=/service-orders&opmcId=${selectedRtomId}&_t=${Date.now()}`, {
                method: 'PATCH'
            });
            window.dispatchEvent(new Event('slts-notification'));
        } catch (err) {
            console.error("Failed to clear SOD notifications:", err);
        }
    }, [selectedRtomId]);

    useEffect(() => {
        clearSodNotifications();
    }, [filterType, clearSodNotifications]);

    useEffect(() => {
        const handleNotification = (e: Event) => {
            const customEvent = e as CustomEvent;
            if (customEvent.detail) {
                clearSodNotifications();
            }
        };
        window.addEventListener('slts-notification', handleNotification);
        return () => window.removeEventListener('slts-notification', handleNotification);
    }, [clearSodNotifications]);

    // --- HOOKS ---
    const { syncMutation, addOrderMutation, updateStatusMutation, scheduleMutation, commentMutation } = useSODOperations(selectedRtomId, selectedRtom, filterType);

    // Table column visibility settings from admin
    const tableName = filterType === 'completed' || filterType === 'install_closed' ? 'completed_sod' : filterType === 'return' ? 'return_sod' : 'pending_sod';
    const { visibleColumns } = useTableColumnSettings(tableName);

    // Fetch OPMCs for context
    const { data: opmcs = [] } = useQuery<OPMC[]>({
        queryKey: ["opmcs"],
        queryFn: async () => {
             const res = await fetch("/api/opmcs");
             if (!res.ok) return [];
             const allOpmcs = (await res.json()) as OPMC[];

             const storedUser = localStorage.getItem('user') || localStorage.getItem('erp_user');
             if (!storedUser) return [];
             
             try {
                const user = JSON.parse(storedUser) as {
                    permissions?: string[];
                    username: string;
                    accessibleOpmcs?: OPMC[];
                };
                  const globalViewPermissions: string[] = [
                    RBAC_PERMISSIONS.ADMIN_RBAC,
                    RBAC_PERMISSIONS.REPORTS_MANAGER_READ,
                  ];
                  const canFilterGlobally = user.permissions?.some((permission) => globalViewPermissions.includes(permission)) ?? false;
                if (canFilterGlobally) {
                     return allOpmcs;
                 }

                // Non-global users use the server-issued OPMC scope carried
                // by the validated session. Missing scope fails closed.
                 if (Array.isArray(user.accessibleOpmcs) && user.accessibleOpmcs.length > 0) {
                     const assignedIds = user.accessibleOpmcs.map((o) => o.id);
                     const filtered = allOpmcs.filter((o) => assignedIds.includes(o.id));
                     if (filtered.length > 0) return filtered;
                 }
             
                 // FIX: Non-admin with ZERO accessible OPMCs → show no OPMC options.
                 // Previously fell through to `return allOpmcs` which leaked all
                 // regional OPMCs in the dropdown even though the API blocks access.
                return [];
             } catch (e) {
                 console.error("Error parsing user from localStorage:", e);
             }
             
            return [];
        }
    });

    // Serialize columnFilters for stable query key (prevents unnecessary refetches)
    const columnFiltersKey = React.useMemo(() => JSON.stringify(debouncedColumnFilters), [debouncedColumnFilters]);

    const { data: qData, isLoading: isLoadingOrders, isError, refetch } = useQuery<{ items: ServiceOrder[], summary: { totalSod: number, contractorAssigned: number, appointments: number, statusBreakdown: Record<string, number>, missingCount?: number }, meta?: { total: number, totalPages: number, page: number } }>({
        queryKey: ["service-orders", selectedRtomId, filterType, selectedMonth, selectedYear, debouncedSearchTerm, statusFilter, patFilter, matFilter, offlineOnly, missingOnly, checkFilter, columnFiltersKey, currentPage, sortConfig],
        queryFn: async () => {
            if (!selectedRtomId) return { items: [], summary: { totalSod: 0, contractorAssigned: 0, appointments: 0, statusBreakdown: {}, missingCount: 0 } };
            const monthParam = filterType === 'pending' ? '' : `&month=${selectedMonth}`;
            const yearParam = filterType === 'pending' ? '' : `&year=${selectedYear}`;
            const searchParam = debouncedSearchTerm ? `&search=${encodeURIComponent(debouncedSearchTerm)}` : '';
            const statusParam = statusFilter ? `&statusFilter=${statusFilter}` : '';
            const patParam = patFilter ? `&patFilter=${patFilter}` : '';
            const matParam = (matFilter ? `&matFilter=${matFilter}` : '') + (offlineOnly ? '&offline=1' : '') + (missingOnly ? '&missing=1' : '') + (checkFilter ? `&check=${checkFilter}` : '');
            const columnFiltersParam = columnFiltersKey !== '{}' ? `&columnFilters=${encodeURIComponent(columnFiltersKey)}` : '';

            const sortParam = sortConfig ? `&sortKey=${String(sortConfig.key)}&sortDir=${sortConfig.direction}` : '';

            const res = await fetch(`/api/service-orders?rtomId=${selectedRtomId}&filter=${filterType}${monthParam}${yearParam}${searchParam}${statusParam}${patParam}${matParam}${columnFiltersParam}${sortParam}&page=${currentPage}&limit=${PAGE_LIMIT}&_t=${Date.now()}`, {
                cache: 'no-store',
                headers: {
                    'Pragma': 'no-cache',
                    'Cache-Control': 'no-cache'
                }
            });
            const json = await res.json();
            return json as { items: ServiceOrder[], summary: { totalSod: number, contractorAssigned: number, appointments: number, statusBreakdown: Record<string, number>, missingCount?: number }, meta?: { total: number, totalPages: number, page: number } };
        },
        enabled: !!selectedRtomId,
        // keep the table (and the cursor in a filter box) on screen while the next page or filter loads
        placeholderData: keepPreviousData
    });

    const { data: contractors = [] } = useQuery<Contractor[]>({
        queryKey: ["sod-contractors", selectedRtomId],
        queryFn: async () => {
            // /api/contractors (CONTRACTOR_READ, OPMC scoped) instead of the ADMIN-only /api/admin/contractors,
            // which returned an empty list for every non-admin staff member.
            const rtomParam = selectedRtomId && selectedRtomId !== 'ALL' ? `&rtomId=${selectedRtomId}` : '';
            const res = await fetch(`/api/contractors?type=SOD&status=ACTIVE&limit=1000${rtomParam}`);
            const json = (await res.json()) as Record<string, unknown>;
            const actualData = (json?.success && json?.data ? json.data : json) as Record<string, unknown>;
            return (actualData?.contractors || []) as Contractor[];
        },
        staleTime: 5 * 60 * 1000
    });

    // Complete order offers only the contractors of the order's own RTOM, even when the page shows All RTOMs.
    const orderOpmcId = (selectedOrder as { opmcId?: string | null } | null)?.opmcId || null;
    const { data: orderContractors } = useQuery<Contractor[]>({
        queryKey: ["sod-contractors", orderOpmcId],
        queryFn: async () => {
            const res = await fetch(`/api/contractors?type=SOD&status=ACTIVE&limit=1000&rtomId=${orderOpmcId}`);
            const json = (await res.json()) as Record<string, unknown>;
            const actualData = (json?.success && json?.data ? json.data : json) as Record<string, unknown>;
            return (actualData?.contractors || []) as Contractor[];
        },
        enabled: showActionModal && !!orderOpmcId && orderOpmcId !== selectedRtomId,
        staleTime: 5 * 60 * 1000
    });
    const actionContractors = orderOpmcId && orderOpmcId !== selectedRtomId && orderContractors?.length ? orderContractors : contractors;

    const { data: inventoryItems = [] } = useQuery<InventoryItem[]>({
        queryKey: ["inventory-items"],
        queryFn: async () => {
             const res = await fetch("/api/service-orders/material-items");
             const data = await res.json();
             if (Array.isArray(data)) return data as InventoryItem[];
             if (Array.isArray(data?.items)) return data.items as InventoryItem[];
             if (Array.isArray(data?.data)) return data.data as InventoryItem[];
             return [] as InventoryItem[];
        },
        staleTime: 10 * 60 * 1000
    });

    const { data: systemConfigs = {} } = useQuery<Record<string, string>>({
        queryKey: ["system-configs"],
        queryFn: async () => {
            const res = await fetch("/api/ui-settings/sod-config");
            return await res.json() as Record<string, string>;
        },
        staleTime: 15 * 60 * 1000
    });

    const serviceOrders: ServiceOrder[] = Array.isArray(qData?.items) ? qData!.items : [];
    // from the data on screen, so a list served from the cache shows its own counts
    const totalPages = qData?.meta?.totalPages || 1;
    const totalItems = qData?.meta?.total || 0;
    const summary = qData?.summary || { totalSod: 0, contractorAssigned: 0, appointments: 0, statusBreakdown: {}, missingCount: 0 };
    
    // Explicit array cast for safety
    const safeOpmcs: OPMC[] = React.useMemo(() => Array.isArray(opmcs) ? opmcs : [], [opmcs]);

    const { selectedIds, setSelectedIds, toggleSelect, toggleAll, isAllSelected } = useSODTable(serviceOrders);

    // Ticked orders are those on screen: another page or filter clears them, so a bulk action never reaches unseen rows
    const shownIds = serviceOrders.map(o => o.id).sort().join(',');
    useEffect(() => {
        const timer = setTimeout(() => setSelectedIds(new Set()), 0);
        return () => clearTimeout(timer);
    }, [shownIds, setSelectedIds]);

    useEffect(() => {
        // Only set default if one isn't already set and we have OPMCs
        if (safeOpmcs.length > 0 && !selectedRtomId && !hasSetDefault.current) {
            const matchedOpmc = urlRtom ? safeOpmcs.find(o => o.rtom === urlRtom) : null;
            const defaultOpmc = matchedOpmc || safeOpmcs[0];
            hasSetDefault.current = true;
            // Someone registered on several RTOMs (an Engineer) starts on all of them; one RTOM is chosen from the list when needed.
            const startOnAll = !matchedOpmc && safeOpmcs.length > 1;
            // Use setTimeout to avoid synchronous setState warning and cascading renders
            setTimeout(() => {
                setSelectedRtomId(startOnAll ? 'ALL' : defaultOpmc.id);
                setSelectedRtom(startOnAll ? 'ALL' : defaultOpmc.rtom);
            }, 0);
        }
    }, [safeOpmcs, selectedRtomId, urlRtom]);

    useEffect(() => {
        if (urlSearch && urlSearch !== searchTerm) {
            setTimeout(() => {
                setSearchTerm(urlSearch);
            }, 0);
        }
    }, [urlSearch, searchTerm]);

    // Apply urlRtom ONCE on first load only. Never re-apply after user manually changes RTOM.
    useEffect(() => {
        if (urlRtom && safeOpmcs.length > 0 && !hasAppliedUrlRtom.current) {
            const matchedOpmc = safeOpmcs.find(o => o.rtom === urlRtom);
            if (matchedOpmc) {
                hasAppliedUrlRtom.current = true;
                setTimeout(() => {
                    setSelectedRtomId(matchedOpmc.id);
                    setSelectedRtom(matchedOpmc.rtom);
                }, 0);
            }
        }
    }, [urlRtom, safeOpmcs]);

    // Another RTOM or list starts at its first page
    useEffect(() => {
        const timer = setTimeout(() => setCurrentPage(1), 0);
        return () => clearTimeout(timer);
    }, [selectedRtomId, filterType]);

    // Reset currentPage when columnFilters change
    useEffect(() => {
        const timer = setTimeout(() => {
            setCurrentPage(1);
        }, 0);
        return () => clearTimeout(timer);
    }, [columnFilters]);

    const handleOpmcChange = (value: string) => {
        if (value === 'ALL') {
            setSelectedRtomId('ALL');
            setSelectedRtom('ALL');
            return;
        }
        const opmc = safeOpmcs.find(o => o.id === value);
        if (opmc) {
            setSelectedRtomId(value);
            setSelectedRtom(opmc.rtom);
        }
    };

    // Whether the person holds the step that checks finished orders (the gate decides per order; this only decides whether to offer the tick)
    const { data: canCheck = false } = useQuery<boolean>({
        queryKey: ['sod-can-check'],
        queryFn: async () => {
            const res = await fetch('/api/service-orders/approvals/summary');
            if (!res.ok) return false;
            const json = await res.json();
            return ((json.data ?? json).stages ?? []).length > 0;
        },
        staleTime: 5 * 60 * 1000,
    });

    // "Photos received and checked": kept on the order; an order that then has its connection, material and photos in order is passed to ready.
    const tickPhotos = async (ids: string[], checked: boolean) => {
        try {
            const res = await fetch('/api/service-orders/approvals/photos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sodIds: ids, checked }) });
            const json = await res.json().catch(() => null);
            if (!res.ok) throw new Error(json?.error?.message || 'Could not save');
            const r = (json?.data ?? json) as { marked: number; passed: Array<{ soNum: string }>; failed: Array<{ soNum: string; message?: string }> };
            if (r.passed.length > 0) toast.success(`${r.passed.length} order${r.passed.length === 1 ? '' : 's'} ready for invoice`);
            else if (checked && r.marked > 0) toast.info('Photos noted. The order becomes ready once its connection and material are in order.');
            // An order that lacks something is not an error of the tick: say what it lacks
            const problems = r.failed.filter((f) => f.message);
            if (problems.length > 0) toast.error(`${problems[0].soNum}: ${problems[0].message}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}`);
            queryClient.invalidateQueries({ queryKey: ['service-orders'] });
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Could not save');
        }
    };

    const handleBulkAction = async (action: string) => {
        if (selectedIds.size === 0) return;
        const ids = Array.from(selectedIds);
        toast.info(`Applying ${action} to ${ids.length} orders...`);
        try {
            const patchOrder = async (id: string, body: Record<string, unknown>) => {
                const response = await fetch("/api/service-orders", {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id, ...body })
                });
                const payload = await response.json().catch(() => null);
                if (!response.ok) {
                    throw new Error(payload?.error?.message || payload?.error || payload?.message || "Request failed");
                }
            };
            if (action === 'COMPLETE') {
                const without = ids.filter(id => !serviceOrders.find(o => o.id === id)?.contractorId);
                if (without.length > 0) {
                    toast.error(`${without.length} of the selected orders have no contractor. Assign the contractor who did the work first, then complete them.`);
                    return;
                }
            }
            if (action === 'ASSIGN') {
                // Bulk assign: set sltsStatus to ASSIGNED
                await Promise.all(ids.map(id => patchOrder(id, { sltsStatus: "INPROGRESS" })));
                toast.success(`${ids.length} orders marked as In Progress`);
            } else if (action === 'COMPLETE') {
                await Promise.all(ids.map(id => patchOrder(id, { sltsStatus: "COMPLETED" })));
                toast.success(`${ids.length} orders marked as Completed`);
            } else if (action === 'DELETE') {
                await Promise.all(ids.map(id => patchOrder(id, { sltsStatus: "RETURN", returnReason: "Bulk removal" })));
                toast.success(`${ids.length} orders marked as Return`);
            }
            queryClient.invalidateQueries({ queryKey: ["service-orders"] });
        } catch (error) {
            toast.error(`Bulk ${action} failed: ${error instanceof Error ? error.message : 'Request failed'}`);
        }
    };

    // Work done, but the SLT portal keeps listing the order as open (a portal error): close it by hand, with a reason, without contractor or material.
    const handleClosePortalError = async () => {
        if (selectedIds.size === 0) return;
        const reason = window.prompt(`Why are these ${selectedIds.size} order${selectedIds.size === 1 ? '' : 's'} closed? (for example: the work is done but the SLT portal still lists the order as open)`);
        if (reason === null) return;
        if (reason.trim().length < 5) { toast.error('Write the reason in a few words.'); return; }
        try {
            const res = await fetch('/api/service-orders/close-portal-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sodIds: Array.from(selectedIds), reason: reason.trim() }) });
            const json = await res.json().catch(() => null);
            if (!res.ok) throw new Error(json?.error?.message || json?.error || 'Could not close the orders');
            const r = (json?.data ?? json) as { closed: string[]; skipped: Array<{ soNum: string; why: string }> };
            if (r.closed.length > 0) toast.success(`${r.closed.length} order${r.closed.length === 1 ? '' : 's'} closed (portal error)`);
            if (r.skipped.length > 0) toast.error(`${r.skipped[0].soNum}: ${r.skipped[0].why}${r.skipped.length > 1 ? ` (and ${r.skipped.length - 1} more not closed)` : ''}`);
            setSelectedIds(new Set());
            queryClient.invalidateQueries({ queryKey: ["service-orders"] });
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not close the orders');
        }
    };

    const handleBulkCopy = () => {
        const selected = serviceOrders.filter(o => selectedIds.has(o.id));
        const formattedText = selected.map(order => {
            let text = `Voice Number: ${order.voiceNumber || 'N/A'}\n`;
            text += `Customer Name: ${order.customerName || 'N/A'}\n`;
            if (order.address) text += `Address: ${order.address}\n`;
            if (order.dp) text += `DP: ${order.dp}\n`;
            if (order.comments) text += `Comments: ${order.comments}\n`;
            return text.trim();
        }).join('\n\n------------------------\n\n');

        navigator.clipboard.writeText(formattedText).then(() => {
            toast.success(`${selected.length} orders copied to clipboard`);
        }).catch(() => {
            toast.error("Failed to copy to clipboard");
        });
    };

    const handleExportCSV = async () => {
        if (!selectedRtomId) { toast.error("Select an RTOM first"); return; }
        toast.loading("Fetching all records for export...");
        try {
            // Fetch ALL records (bypass pagination) with same filters
            const monthParam = filterType === 'pending' ? '' : `&month=${selectedMonth}`;
            const yearParam = filterType === 'pending' ? '' : `&year=${selectedYear}`;
            const searchParam = debouncedSearchTerm ? `&search=${encodeURIComponent(debouncedSearchTerm)}` : '';
            const statusParam = statusFilter ? `&statusFilter=${statusFilter}` : '';
            const patParam = patFilter ? `&patFilter=${patFilter}` : '';
            const matParam = (matFilter ? `&matFilter=${matFilter}` : '') + (offlineOnly ? '&offline=1' : '') + (missingOnly ? '&missing=1' : '') + (checkFilter ? `&check=${checkFilter}` : '')
                + (Object.values(columnFilters).some(Boolean) ? `&columnFilters=${encodeURIComponent(JSON.stringify(columnFilters))}` : '')
                + (sortConfig ? `&sortKey=${String(sortConfig.key)}&sortDir=${sortConfig.direction}` : '');
            const res = await fetch(`/api/service-orders?rtomId=${selectedRtomId}&filter=${filterType}${monthParam}${yearParam}${searchParam}${statusParam}${patParam}${matParam}&page=1&limit=10000`, { cache: 'no-store' });
            const json = await res.json();
            const allOrders: ServiceOrder[] = Array.isArray(json?.items) ? json.items : [];
            if (allOrders.length === 0) { toast.dismiss(); toast.error("No data to export"); return; }
            const headers = ["SO Number", "Customer", "Voice Number", "Status", "SLTS Status", "Contractor", "LEA", "Package", "Install Closed Date", "Completed Date", "Revenue", "Contractor Amount"];
            const rows = allOrders.map(o => [
                o.soNum, o.customerName || "", o.voiceNumber || "", filterType === "completed" ? shownSodStatus(o) : o.status, o.sltsStatus,
                o.contractor?.name || o.directTeam || "", o.lea || "", o.package || "",
                (o.installClosedAt ?? o.completedDate) ? new Date((o.installClosedAt ?? o.completedDate)!).toLocaleDateString('en-GB', { timeZone: 'Asia/Colombo' }) : "",
                shownCompletedDate(o) ? new Date(shownCompletedDate(o)!).toLocaleDateString('en-GB', { timeZone: 'Asia/Colombo' }) : "",
                o.revenueAmount ?? "", o.contractorAmount ?? ""
            ]);
            const csv = [headers.join(","), ...rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(","))].join("\n");
            const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `SOD_${filterType}_${selectedRtom}_${new Date().toISOString().slice(0, 10)}.csv`;
            a.click();
            URL.revokeObjectURL(url);
            toast.dismiss();
            toast.success(`Exported ${allOrders.length} orders`);
        } catch {
            toast.dismiss();
            toast.error("Failed to export data");
        }
    };

    const requestSort = (key: keyof ServiceOrder) => {
        let direction: "asc" | "desc" = "asc";
        if (sortConfig && sortConfig.key === key && sortConfig.direction === "asc") direction = "desc";
        setSortConfig({ key, direction });
        setCurrentPage(1);
    };

    return (
        <div className="h-screen flex bg-background text-foreground overflow-hidden">
            <Sidebar />
            <main className="flex-1 flex flex-col min-w-0 h-full">
                <Header />
                <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
                    <div className="flex-none px-5 py-1 space-y-1">
                        {showMetrics && (
                            <div className="pt-1">
                                <SODSummary filterType={filterType} summary={summary} missingCount={summary.missingCount || 0} />
                            </div>
                        )}

                        <div className="bg-card px-3 py-1.5 rounded-xl border border-border/40 shadow-sm flex flex-wrap xl:flex-nowrap gap-2 items-center justify-between">
                             <div className="flex items-center gap-2 flex-wrap flex-1 min-w-0">
                                 <div className="flex items-center gap-1.5 shrink-0">
                                     <Layers className="w-4 h-4 text-primary" />
                                     <span className="text-sm font-bold text-foreground whitespace-nowrap tracking-tight">{pageTitle}</span>
                                     <Button variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground hover:text-foreground" onClick={() => { const newVal = !showMetrics; setShowMetrics(newVal); localStorage.setItem('sod_show_metrics', String(newVal)); }} title={showMetrics ? "Hide Summary Metrics" : "Show Summary Metrics"}>
                                         {showMetrics ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                                     </Button>
                                 </div>

                                 <div className="flex items-center gap-1.5 px-2 py-0.5 bg-muted/60 rounded-lg border border-border/20 shrink-0">
                                     <Filter className="w-3.5 h-3.5 text-muted-foreground" />
                                     <Select value={selectedRtomId} onValueChange={handleOpmcChange}>
                                         <SelectTrigger className="h-7 border-none bg-transparent w-[110px] focus:ring-0 shadow-none font-bold text-xs"><SelectValue placeholder="RTOM" /></SelectTrigger>
                                         <SelectContent>
                                             <SelectItem value="ALL" className="text-xs font-bold text-primary">All RTOMs</SelectItem>
                                             {safeOpmcs.length > 0 ? safeOpmcs.map(o => <SelectItem key={o.id} value={o.id} className="text-xs">{o.rtom}</SelectItem>) : <SelectItem value="error" disabled>No RTOMs Available</SelectItem>}
                                         </SelectContent>
                                     </Select>
                                 </div>

                                 {/* Date Range Picker for completed/return views */}
                                 {filterType !== 'pending' && (
                                     <div className="flex items-center gap-1 px-2 py-0.5 bg-muted/60 rounded-lg border border-border/20 shrink-0">
                                         <Calendar className="w-3.5 h-3.5 text-muted-foreground" />
                                         <Select value={selectedMonth} onValueChange={(v) => { setSelectedMonth(v); setCurrentPage(1); }}>
                                             <SelectTrigger className="h-7 border-none bg-transparent w-[88px] focus:ring-0 shadow-none text-xs font-bold"><SelectValue /></SelectTrigger>
                                             <SelectContent>
                                                 <SelectItem value="ALL" className="text-xs font-bold text-primary">All Months</SelectItem>
                                                 {['1','2','3','4','5','6','7','8','9','10','11','12'].map(m => <SelectItem key={m} value={m} className="text-xs">{new Date(2000, Number(m)-1).toLocaleString('default', { month: 'short' })}</SelectItem>)}
                                             </SelectContent>
                                         </Select>
                                         <Select value={selectedYear} onValueChange={(v) => { setSelectedYear(v); setCurrentPage(1); }}>
                                             <SelectTrigger className="h-7 border-none bg-transparent w-[88px] focus:ring-0 shadow-none text-xs font-bold"><SelectValue /></SelectTrigger>
                                             <SelectContent>
                                                 <SelectItem value="ALL" className="text-xs font-bold text-primary">All Years</SelectItem>
                                                 {['2024','2025','2026'].map(y => <SelectItem key={y} value={y} className="text-xs">{y}</SelectItem>)}
                                             </SelectContent>
                                         </Select>
                                     </div>
                                 )}

                                 <div className="relative flex items-center min-w-[200px] flex-1">
                                     <Search className="absolute left-2.5 w-3.5 h-3.5 text-muted-foreground pointer-events-none" />
                                     <Input placeholder="Search orders, customers, numbers..." value={searchTerm} onChange={e => { setSearchTerm(e.target.value); setCurrentPage(1); }} className="h-7 pl-8 bg-muted/30 border-border/40 text-xs" />
                                 </div>
                             </div>

                             <div className="flex items-center gap-1.5 shrink-0">
                                 {/* Status Filter (Only needed for Pending Dispatcher Grid) */}
                                 {filterType === 'pending' && (
                                     <Select value={statusFilter} onValueChange={(v) => { setStatusFilter(v); setCurrentPage(1); setColumnFilters(prev => { const next = { ...prev }; delete next['sltsStatus']; return next; }); }}>
                                         <SelectTrigger className="h-7 w-[125px] border-border/40 bg-card text-xs font-semibold"><SelectValue /></SelectTrigger>
                                         <SelectContent>
                                             <SelectItem value="DEFAULT" className="text-xs">Filter by Status</SelectItem>
                                             <SelectItem value="ALL" className="text-xs">Show All</SelectItem>
                                             <SelectItem value="ASSIGNED" className="text-xs text-emerald-600 dark:text-emerald-400">Assigned</SelectItem>
                                             <SelectItem value="INPROGRESS" className="text-xs">In Progress</SelectItem>
                                             <SelectItem value="PROV_CLOSED" className="text-xs">Prov Closed</SelectItem>
                                         </SelectContent>
                                     </Select>
                                 )}

                                 {/* PAT Filter (Only shown on dedicated PAT Status Monitor or Invoicable SOD pages) */}
                                 {(pageTitle?.includes('PAT') || pageTitle?.includes('Invoicable')) && (
                                     <Select value={patFilter} onValueChange={(v) => { setPatFilter(v); setCurrentPage(1); }}>
                                         <SelectTrigger className="h-7 w-[95px] border-border/40 bg-card text-xs font-semibold"><SelectValue placeholder="PAT" /></SelectTrigger>
                                         <SelectContent>
                                             <SelectItem value="ALL" className="text-xs">All PAT</SelectItem>
                                             <SelectItem value="READY" className="text-xs text-emerald-500 font-bold">Invoicable</SelectItem>
                                             <SelectItem value="OPMC_REJECTED" className="text-xs text-rose-500">OPMC Rejected</SelectItem>
                                             <SelectItem value="HO_REJECTED" className="text-xs text-rose-500">HO Rejected</SelectItem>
                                             <SelectItem value="HO_PASS" className="text-xs text-emerald-500">HO Passed</SelectItem>
                                             <SelectItem value="PENDING" className="text-xs text-amber-500">PAT Pending</SelectItem>
                                         </SelectContent>
                                     </Select>
                                 )}

                                 {/* Material Filter */}
                                 <Select value={matFilter} onValueChange={(v) => { setMatFilter(v); setCurrentPage(1); }}>
                                     <SelectTrigger className="h-7 w-[165px] border-border/40 bg-card text-xs font-semibold"><SelectValue placeholder="Material" /></SelectTrigger>
                                     <SelectContent>
                                         <SelectItem value="ALL" className="text-xs">All Material</SelectItem>
                                         <SelectItem value="PENDING" className="text-xs text-amber-500">Mat Pending</SelectItem>
                                         <SelectItem value="COMPLETED" className="text-xs text-emerald-500">Mat Done</SelectItem>
                                         <SelectItem value="PM_NONE" className="text-xs">Portal: not synced</SelectItem>
                                         <SelectItem value="PM_UNVERIFIED" className="text-xs">Portal: not passed</SelectItem>
                                         <SelectItem value="PM_CHANGED" className="text-xs">Portal: changed</SelectItem>
                                     </SelectContent>
                                 </Select>

                                 {matFilter === 'PM_UNVERIFIED' && selectedIds.size > 0 && (
                                     <Button size="sm" className="h-7 px-2.5 text-xs font-semibold" onClick={async () => {
                                         try {
                                             const { updated } = await passPortalMaterial([...selectedIds], true);
                                             toast.success(`Material passed for ${updated} order(s)`);
                                             queryClient.invalidateQueries({ queryKey: ['service-orders'] });
                                         } catch (err) {
                                             toast.error(err instanceof Error ? err.message : 'Could not pass the material');
                                         }
                                     }}>
                                         Pass material ({selectedIds.size})
                                     </Button>
                                 )}

                                 {/* Offline orders are a mark on an order (completed outside the portal), so they are a filter on every list, not a page of their own */}
                                 <Button variant={offlineOnly ? 'default' : 'outline'} size="sm" className="h-7 px-2.5 text-xs font-semibold" aria-pressed={offlineOnly} title="Show only orders marked Offline" onClick={() => { setOfflineOnly(v => !v); setCurrentPage(1); }}>
                                     Offline only
                                 </Button>

                                 {/* Open orders the portal sweep no longer finds on the SLT worklist (status unchanged); a person decides whether to mark them Disappeared */}
                                 {filterType === 'pending' && (
                                     <Button variant={missingOnly ? 'default' : 'outline'} size="sm" className="h-7 px-2.5 text-xs font-semibold" aria-pressed={missingOnly} title="Show only open orders that are no longer on the SLT portal list" onClick={() => { setMissingOnly(v => !v); setCurrentPage(1); }}>
                                         Not on portal list
                                     </Button>
                                 )}

                                 {/* The check that makes a finished order ready for invoicing is done here, on the finished-order lists */}
                                 {(filterType === 'completed' || filterType === 'install_closed') && (
                                     <Select value={checkFilter || 'ALL'} onValueChange={(v) => { setCheckFilter(v === 'ALL' ? '' : v); setCurrentPage(1); }}>
                                         <SelectTrigger className="h-7 w-[150px] border-border/40 bg-card text-xs font-semibold" aria-label="Check for invoicing"><SelectValue /></SelectTrigger>
                                         <SelectContent>
                                             <SelectItem value="ALL" className="text-xs">All orders</SelectItem>
                                             <SelectItem value="waiting" className="text-xs">Waiting for the check</SelectItem>
                                             <SelectItem value="nocontractor" className="text-xs">No contractor</SelectItem>
                                             <SelectItem value="ready" className="text-xs">Ready for invoice</SelectItem>
                                         </SelectContent>
                                     </Select>
                                 )}

                                 {/* Clear Filters */}
                                 {(statusFilter !== 'DEFAULT' || patFilter !== 'ALL' || matFilter !== 'ALL' || offlineOnly || missingOnly || checkFilter !== '' || Object.keys(columnFilters).length > 0) && (
                                     <Button variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground hover:text-rose-500" onClick={() => { setStatusFilter(filterType === 'completed' || filterType === 'install_closed' ? 'ALL' : 'DEFAULT'); setPatFilter(pageTitle === 'Invoicable Service Orders' ? 'READY' : 'ALL'); setMatFilter('ALL'); setOfflineOnly(false); setMissingOnly(false); setCheckFilter(''); setColumnFilters({}); setCurrentPage(1); }} title="Clear all filters">
                                         <X className="w-3.5 h-3.5" />
                                     </Button>
                                 )}

                                 {/* CSV Export */}
                                 <Button variant="outline" size="sm" className="h-7 px-2.5 border-blue-500/20 text-blue-500 bg-blue-500/5 hover:bg-blue-500/10 shadow-sm" onClick={handleExportCSV} title="Export CSV">
                                     <Download className="w-3.5 h-3.5" />
                                 </Button>

                                 <div className="h-4 w-px bg-border/60 mx-0.5" />

                                 {/* Action Icons */}
                                 <Button variant="outline" size="sm" className="h-7 px-2.5 shadow-sm border-border/40 hover:bg-muted" onClick={() => syncMutation.mutate()} disabled={!selectedRtomId || selectedRtomId === 'ALL' || syncMutation.isPending} title="Update from Portal" aria-label={selectedRtomId === 'ALL' ? 'Update from Portal (choose one RTOM first)' : 'Update from Portal'}>
                                     <RefreshCw className={`w-3.5 h-3.5 ${syncMutation.isPending ? 'animate-spin' : ''}`} />
                                 </Button>
                                 {filterType === 'pending' && <Button size="sm" className="h-7 px-2.5 bg-primary hover:bg-primary-dark text-white font-semibold shadow-sm" onClick={() => setShowManualModal(true)} disabled={!selectedRtomId || selectedRtomId === 'ALL'} title="Manual Entry" aria-label={selectedRtomId === 'ALL' ? 'Manual Entry (choose one RTOM first)' : 'Manual Entry'}><Plus className="w-3.5 h-3.5" /></Button>}
                                 {filterType === 'pending' && <Button variant="outline" size="sm" className="h-7 px-2.5 border-emerald-500/20 text-emerald-500 bg-emerald-500/5 hover:bg-emerald-500/10 shadow-sm" onClick={() => setShowExcelModal(true)} title="Excel Import"><FileSpreadsheet className="w-3.5 h-3.5" /></Button>}
                             </div>
                        </div>
                    </div>

                    <div className="flex-1 mx-5 mb-2 bg-card rounded-xl border border-border/40 shadow-sm flex flex-col min-h-0 overflow-hidden relative">
                        {/* Bulk Action Overlay */}
                        {selectedIds.size > 0 && (
                            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-[60] bg-slate-900 dark:bg-slate-800 text-white px-6 py-2.5 rounded-full shadow-2xl flex items-center gap-4 animate-in fade-in slide-in-from-top-4">
                                <span className="text-sm font-bold border-r border-slate-700 pr-4">{selectedIds.size} Selected</span>
                                <div className="flex items-center gap-1">
                                    <Button variant="ghost" size="sm" className="h-8 px-3 text-xs font-bold uppercase hover:bg-slate-700/60 text-white rounded-full" onClick={() => handleBulkAction('ASSIGN')}>Assign Team</Button>
                                    <Button variant="ghost" size="sm" className="h-8 px-3 text-xs font-bold uppercase hover:bg-slate-700/60 text-emerald-400 rounded-full" onClick={() => handleBulkAction('COMPLETE')}>Complete</Button>
                                    <Button variant="ghost" size="sm" className="h-8 px-3 text-xs font-bold uppercase hover:bg-slate-700/60 text-blue-400 rounded-full" onClick={handleBulkCopy}>Copy</Button>
                                    {filterType === 'pending' && (
                                        <Button variant="ghost" size="sm" className="h-8 px-3 text-xs font-bold uppercase hover:bg-slate-700/60 text-amber-300 rounded-full" title="The work is done but the SLT portal keeps listing these orders as open: close them by hand, with a reason" onClick={handleClosePortalError}>Close - portal error</Button>
                                    )}
                                    {canCheck && (filterType === 'completed' || filterType === 'install_closed') && (
                                        <Button variant="ghost" size="sm" className="h-8 px-3 text-xs font-bold uppercase hover:bg-slate-700/60 text-teal-300 rounded-full" title="The photos of every selected order were received and checked" onClick={() => { if (window.confirm(`I confirm that the photos of the ${selectedIds.size} selected order${selectedIds.size === 1 ? '' : 's'} were received and checked.`)) { tickPhotos(Array.from(selectedIds), true); setSelectedIds(new Set()); } }}>Photos checked</Button>
                                    )}
                                    {Array.from(selectedIds).every(id => serviceOrders.find(o => o.id === id)?.isManualEntry) && (
                                        <Button variant="ghost" size="sm" className="h-8 px-3 text-xs font-bold uppercase hover:bg-slate-700/60 text-rose-400 rounded-full" onClick={() => handleBulkAction('DELETE')}>Remove</Button>
                                    )}
                                    <button onClick={() => setSelectedIds(new Set())} className="ml-2 p-1.5 hover:bg-slate-700 rounded-full transition-colors" title="Clear selection"><X className="w-4 h-4" /></button>
                                </div>
                            </div>
                        )}

                        <div className="flex-1 overflow-auto custom-scrollbar flex flex-col">
                            {isLoadingOrders ? (
                                /* Professional Skeleton Loading */
                                <div className="flex-1 p-4 space-y-2" aria-busy="true" aria-label="Loading service orders">
                                    {Array.from({ length: 12 }).map((_, i) => (
                                        <div key={i} className="flex items-center gap-3 animate-pulse">
                                            <div className="w-4 h-4 rounded bg-muted/80" />
                                            <div className="w-24 h-3.5 rounded bg-muted/80" />
                                            <div className="w-20 h-3.5 rounded bg-muted/60" />
                                            <div className="flex-1 h-3.5 rounded bg-muted/50" />
                                            <div className="w-16 h-3.5 rounded bg-muted/60" />
                                            <div className="w-20 h-3.5 rounded bg-muted/40" />
                                            <div className="w-14 h-3.5 rounded bg-muted/60" />
                                        </div>
                                    ))}
                                    <p className="text-center text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-widest pt-4">Loading Service Orders...</p>
                                </div>
                            ) : isError ? (
                                /* Professional Error State */
                                <div className="flex items-center justify-center h-full flex-1">
                                    <div className="text-center max-w-[280px]">
                                        <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center">
                                            <AlertCircle className="w-7 h-7 text-rose-500" />
                                        </div>
                                        <h3 className="text-sm font-bold text-foreground mb-1">Failed to Load Orders</h3>
                                        <p className="text-xs text-muted-foreground mb-4">Something went wrong while fetching service orders. Please check your connection and try again.</p>
                                        <Button variant="outline" size="sm" className="h-8 px-4 text-xs font-semibold gap-2" onClick={() => refetch()}>
                                            <RefreshCw className="w-3.5 h-3.5" /> Retry
                                        </Button>
                                    </div>
                                </div>
                            ) : serviceOrders.length === 0 && Object.values(columnFilters).every(v => !v) ? (
                                /* Professional Empty State */
                                <div className="flex items-center justify-center h-full flex-1">
                                    <div className="text-center max-w-[300px]">
                                        <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-muted/60 border border-border/40 flex items-center justify-center">
                                            <Layers className="w-7 h-7 text-muted-foreground/40" />
                                        </div>
                                        <h3 className="text-sm font-bold text-foreground mb-1">No Service Orders</h3>
                                        <p className="text-xs text-muted-foreground">No orders match the current filters. Try adjusting your search criteria or selecting a different RTOM.</p>
                                    </div>
                                </div>
                            ) : (
                                <SODSheetTable
                                    orders={serviceOrders}
                                    filterType={filterType}
                                    contractors={contractors}
                                    selectedIds={selectedIds}
                                    toggleSelect={toggleSelect}
                                    toggleAll={toggleAll}
                                    isAllSelected={isAllSelected}
                                    onSort={requestSort}
                                    sortConfig={sortConfig}
                                    visibleColumns={visibleColumns}
                                    canCheck={canCheck}
                                    onTickPhotos={(order, checked) => tickPhotos([order.id], checked)}
                                    onUpdateField={async (id, data) => {
                                        return updateStatusMutation.mutateAsync({ id, ...data });
                                    }}
                                    onOpenModal={(order, type) => {
                                        setSelectedOrder(order);
                                        if (type === 'detail') setShowDetailModal(true);
                                        if (type === 'schedule') setShowScheduleModal(true);
                                        if (type === 'comment') setShowCommentModal(true);
                                        if (type === 'action') setShowActionModal(true);
                                    }}
                                    onPendingReturn={(order) => {
                                        setSelectedOrder(order);
                                        setPendingReturnOrder(order);
                                        setShowCommentModal(true);
                                    }}
                                    columnFilters={columnFilters}
                                    onColumnFiltersChange={setColumnFilters}
                                />
                            )}
                        </div>

                        {/* Pagination Controls */}
                        {totalItems > 0 && (
                            <div className="flex-none px-4 py-2.5 border-t border-border/40 flex items-center justify-between bg-muted/20">
                                <span className="text-[11px] font-medium text-muted-foreground">
                                    Showing <span className="font-bold text-foreground">{((currentPage - 1) * PAGE_LIMIT) + 1}</span>–<span className="font-bold text-foreground">{Math.min(currentPage * PAGE_LIMIT, totalItems)}</span> of <span className="font-bold text-foreground">{totalItems}</span> orders
                                </span>
                                <div className="flex items-center gap-1.5">
                                    <Button variant="outline" size="sm" className="h-7 px-3 text-[11px] font-semibold rounded-lg" disabled={currentPage <= 1} onClick={() => setCurrentPage(p => Math.max(1, p - 1))}>← Prev</Button>
                                    <span className="px-3 py-1 text-[11px] font-bold text-foreground bg-primary/10 rounded-lg border border-primary/20 min-w-[52px] text-center">{currentPage} / {totalPages}</span>
                                    <Button variant="outline" size="sm" className="h-7 px-3 text-[11px] font-semibold rounded-lg" disabled={currentPage >= totalPages} onClick={() => setCurrentPage(p => p + 1)}>Next →</Button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <ManualEntryModal isOpen={showManualModal} onClose={() => setShowManualModal(false)} contractors={contractors} onSubmit={(data) => addOrderMutation.mutate({ ...data, contractorId: data.contractorId || undefined } as never, { onSuccess: () => setShowManualModal(false) })} />
                <ScheduleModal isOpen={showScheduleModal} onClose={() => setShowScheduleModal(false)} onSubmit={(data) => scheduleMutation.mutate({ orderId: selectedOrder?.id as string, data })} selectedOrder={selectedOrder} />
                <CommentModal isOpen={showCommentModal} onClose={() => { setShowCommentModal(false); setPendingReturnOrder(null); }} onSubmit={(comment, returnDate) => {
                    if (pendingReturnOrder) {
                        updateStatusMutation.mutate({
                            id: pendingReturnOrder.id,
                            sltsStatus: 'RETURN',
                            returnReason: comment,
                            comments: [pendingReturnOrder.comments, `${pendingReturnOrder.sltsStatus === 'DISAPPEARED' ? '[MANUAL RETURN from DISAPPEARED]' : '[MANUAL RETURN]'} ${comment}`].filter(Boolean).join('\n'),
                            // Set statusDate to return date (NOT completedDate - connection did not complete)
                            statusDate: returnDate ? new Date(returnDate).toISOString() : new Date().toISOString(),
                        });
                        setPendingReturnOrder(null);
                    } else {
                        commentMutation.mutate({ orderId: selectedOrder?.id as string, comment });
                    }
                    setShowCommentModal(false);
                }} selectedOrder={selectedOrder} mode={pendingReturnOrder ? 'return' : 'comment'} />
                <DetailModal isOpen={showDetailModal} onClose={() => setShowDetailModal(false)} selectedOrder={selectedOrder} />
                <OrderActionModal 
                    isOpen={showActionModal} 
                    onClose={() => setShowActionModal(false)} 
                    orderData={selectedOrder as unknown as OrderActionData} 
                    contractors={actionContractors}
                    items={inventoryItems}
                    materialSource={selectedOrder?.materialSource || systemConfigs['OSP_MATERIAL_SOURCE'] || 'SLT'}
                    categoryOrder={systemConfigs['OSP_CATEGORY_ORDER'] ? JSON.parse(systemConfigs['OSP_CATEGORY_ORDER']) : []}
                    itemSortOrder={systemConfigs['OSP_ITEM_ORDER'] ? JSON.parse(systemConfigs['OSP_ITEM_ORDER']) : []}
                    onConfirm={(data: OrderCompletionData) => { 
                        if (selectedOrder?.id) {
                            const mutationData = { 
                                ...data, 
                                id: selectedOrder.id,
                                sltsStatus: 'COMPLETED',
                                completedDate: data.completedDate || data.date
                            };
                            // Close only after the save: if it is refused (for example more than the contractor holds) the drawer stays open with the values.
                            return updateStatusMutation.mutateAsync(mutationData).then(() => setShowActionModal(false));
                        }
                        setShowActionModal(false);
                    }}
                    title={'Complete order'} 
                    isComplete 
                />
                <ExcelImportModal isOpen={showExcelModal} onClose={() => setShowExcelModal(false)} onImportSuccess={() => queryClient.invalidateQueries({ queryKey: ["service-orders"] })} />
            </main>
        </div>
    );
}

interface ServiceOrdersPageProps {
    filterType?: "pending" | "install_closed" | "completed" | "return" | "disappeared";
    pageTitle?: string;
}

export default function ServiceOrdersPage(props: ServiceOrdersPageProps) {
    return (
        <Suspense fallback={<div className="min-h-screen flex items-center justify-center bg-background text-foreground text-xs font-medium">Loading Service Orders...</div>}>
            <ServiceOrdersContent {...props} />
        </Suspense>
    );
}
