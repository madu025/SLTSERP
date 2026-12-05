"use client";

import { portalStatusLabel } from "@/lib/sod-portal-status";
import React, { useState, useEffect } from 'react';
import {
    Dialog,
    DialogContent,
    DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DetailedServiceOrder, AuditItem } from "@/types/service-order";
import {
    Activity,
    Box,
    Camera,
    CheckCircle2,
    Clock,
    FileJson,
    History,
    Info,
    Package,
    RefreshCw,
    RotateCcw,
    ShieldCheck,
    Smartphone,
    User,
    GitBranch,
    MessageSquare,
    X
} from 'lucide-react';
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn, formatSLTDateTime, formatSLTDate } from "@/lib/utils";
import PortalMaterialsPanel from "./PortalMaterialsPanel";
import { shownCompletedDate } from "@/lib/sod-dates";

// a returned order keeps its own date under "Returned Date"
const completedOrReturned = (o: Parameters<typeof shownCompletedDate>[0]) => (o.sltsStatus === "RETURN" ? o.completedDate : shownCompletedDate(o));

interface DetailModalProps {
    isOpen: boolean;
    onClose: () => void;
    selectedOrder: DetailedServiceOrder | null;
}

export default function DetailModal({ isOpen, onClose, selectedOrder }: DetailModalProps) {
    const [activeTab, setActiveTab] = useState("details");

    // Initialize with prop, strictly typed
    const [coreOrder, setCoreOrder] = useState<DetailedServiceOrder | null>(selectedOrder);
    const [isLoadingCore, setIsLoadingCore] = useState(false);

    const isReturnSod = (coreOrder?.sltsStatus || selectedOrder?.sltsStatus) === 'RETURN';

    // When the drawer opens on an order: back to the first tab and load the order. Keyed on the order number only: this effect also
    // depended on the selected tab, so every tab click reset the tab to "Standard Details" at once (the other tabs
    // could not be opened) and loaded the order again.
    const soNum = selectedOrder?.soNum;
    useEffect(() => {
        if (!isOpen || !soNum) return;
        let cancelled = false;
        setActiveTab("details"); // Reset stale tab selection
        setCoreOrder(selectedOrder); // Reset to prop first
        (async () => {
            setIsLoadingCore(true);
            try {
                const res = await fetch(`/api/service-orders/core-data/${soNum}`);
                const json = await res.json();
                if (json.success && !cancelled) setCoreOrder(json.data as DetailedServiceOrder);
            } catch (err) {
                console.error("Core fetch error:", err);
            } finally {
                if (!cancelled) setIsLoadingCore(false);
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when another order is opened, not on every parent render
    }, [isOpen, soNum]);

    // PRINT REPORT had no action at all: it prints the order's details and work history in a clean page of its own
    const printReport = () => {
        const o = (coreOrder ?? selectedOrder) as (DetailedServiceOrder & Record<string, unknown>) | null;
        if (!o) return;
        const esc = (v: unknown) => String(v ?? "-").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
        const day = (v: unknown) => (v ? new Date(v as string).toLocaleDateString() : "-");
        const rows: [string, unknown][] = [
            ["SO Number", o.soNum], ["SLTS Status", o.sltsStatus], ["Status", o.status], ["Customer Name", o.customerName], ["Voice Number", o.voiceNumber],
            ["Service Type", o.serviceType], ["Order Type", o.orderType], ["Package", o.package], ["DP", o.dp], ["RTOM", o.rtom], ["LEA", o.lea],
            ["IPTV Number", o.iptv], ["WORO Task", o.woroTaskName], ["Tech Contact", o.techContact], ["Sales Person", o.sales],
            ["Received Date", day(o.receivedDate)], ["Status Date", day(o.statusDate)], ["Completed Date", day(shownCompletedDate(o))],
            ["Return Reason", o.returnReason], ["Address", o.address],
        ];
        const history = (o.statusHistory ?? []) as { status?: string; statusDate?: string; createdAt?: string }[];
        const w = window.open("", "_blank", "width=900,height=1000");
        if (!w) { alert("Allow pop-ups for this site to print the report."); return; }
        w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(o.soNum)} - Service Order Report</title>
<style>body{font-family:Arial,sans-serif;color:#0f172a;margin:24px}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 16px;color:#334155;font-size:12px}
table{border-collapse:collapse;width:100%;margin-bottom:18px;font-size:12px}th,td{border:1px solid #94a3b8;padding:5px 8px;text-align:left;vertical-align:top}
th{background:#e2e8f0;width:30%}h2{font-size:14px;margin:12px 0 6px}</style></head><body>
<h1>Service Order Report: ${esc(o.soNum)}</h1><p>Printed ${esc(new Date().toLocaleString())}</p>
<table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>
${history.length ? `<h2>Work History</h2><table><tr><th>Status</th><th>Date</th></tr>${history.map((h) => `<tr><td>${esc(h.status)}</td><td>${esc(day(h.statusDate ?? h.createdAt))}</td></tr>`).join("")}</table>` : ""}
</body></html>`);
        w.document.close();
        w.focus();
        w.print();
    };

    if (!selectedOrder) return null;

    return (
        <Dialog open={isOpen} onOpenChange={onClose}>
            <DialogContent 
                showCloseButton={false}
                className="fixed !inset-y-0 !right-0 !top-0 !left-auto !translate-x-0 !translate-y-0 !h-full w-[65vw] md:w-[65vw] sm:w-full !max-w-none flex flex-col !p-0 !gap-0 overflow-hidden bg-white dark:bg-slate-950 border-l border-slate-200 dark:border-slate-800 shadow-2xl z-50 duration-300 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right !rounded-none text-foreground"
            >
                <div className="relative p-6 pb-4 flex-shrink-0 bg-slate-50 dark:bg-slate-900/60 border-b border-slate-200/60 dark:border-slate-800/60">
                    <div className="absolute top-0 right-0 p-5">
                        <button 
                            type="button"
                            onClick={onClose} 
                            className="p-2 rounded-full hover:bg-slate-200/50 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 transition-colors"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                    <div className="flex items-center justify-between mr-8">
                        <div>
                            <DialogTitle className="text-xl font-black tracking-tight flex items-center gap-2">
                                <Box className="w-5 h-5 text-blue-600" />
                                {coreOrder?.soNum || selectedOrder.soNum}
                                {isLoadingCore && <RefreshCw className="w-3 h-3 animate-spin text-slate-400" />}
                            </DialogTitle>
                            <p className="text-xs text-slate-500 font-medium mt-1 uppercase tracking-wider">
                                {coreOrder?.customerName || selectedOrder.customerName || "Service Order Details"}
                            </p>
                        </div>
                        <div className="flex gap-2">
                            <Badge variant={(coreOrder?.sltsStatus || selectedOrder.sltsStatus) === 'COMPLETED' ? "default" : "secondary"} className={(coreOrder?.sltsStatus || selectedOrder.sltsStatus) === 'COMPLETED' ? "bg-emerald-500 text-white border-none font-bold" : "font-bold"}>
                                {coreOrder?.sltsStatus || selectedOrder.sltsStatus}
                            </Badge>
                        </div>
                    </div>
                </div>

                <Tabs value={activeTab} onValueChange={setActiveTab} className="flex-1 flex flex-col min-h-0">
                    <div className="px-6 border-b">
                        <TabsList className="bg-transparent h-12 p-0 gap-6">
                            <TabsTrigger value="details" className="data-[state=active]:bg-transparent data-[state=active]:shadow-none data-[state=active]:border-b-2 data-[state=active]:border-blue-600 rounded-none px-0 h-12 font-bold text-xs uppercase tracking-widest text-slate-500 data-[state=active]:text-slate-900">
                                <History className="w-3.5 h-3.5 mr-2" />
                                Standard Details
                            </TabsTrigger>
                            <TabsTrigger value="portal-materials" className="data-[state=active]:bg-transparent data-[state=active]:shadow-none data-[state=active]:border-b-2 data-[state=active]:border-amber-600 rounded-none px-0 h-12 font-bold text-xs uppercase tracking-widest text-slate-500 data-[state=active]:text-amber-800">
                                Materials
                            </TabsTrigger>
                            <TabsTrigger value="history" className="data-[state=active]:bg-transparent data-[state=active]:shadow-none data-[state=active]:border-b-2 data-[state=active]:border-emerald-600 rounded-none px-0 h-12 font-bold text-xs uppercase tracking-widest text-slate-500 data-[state=active]:text-emerald-700">
                                <GitBranch className="w-3.5 h-3.5 mr-2" />
                                Work History
                                {coreOrder?.statusHistory && coreOrder.statusHistory.length > 0 && (
                                    <span className="ml-2 text-[9px] bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded font-black">{coreOrder.statusHistory.length}</span>
                                )}
                            </TabsTrigger>
                        </TabsList>
                    </div>

                    <ScrollArea className="flex-1 w-full">
                        {/* Tab 1: Standard Details */}
                        <TabsContent value="details" className="p-6 m-0 outline-none">
                            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                                <DetailItem icon={<Info className="w-3.5 h-3.5" />} label="SO Number" value={coreOrder?.soNum} isMono />
                                <DetailItem icon={<CheckCircle2 className="w-3.5 h-3.5" />} label="SLTS Status" value={coreOrder?.sltsStatus} isBold />
                                <DetailItem icon={<CheckCircle2 className="w-3.5 h-3.5" />} label="SLT Portal Status" value={coreOrder?.portalStatus ? `${portalStatusLabel(coreOrder.portalStatus)}${coreOrder.portalStatusAt ? ` (${new Date(coreOrder.portalStatusAt).toLocaleDateString()})` : ''}` : '-'} isBold />
                                {(coreOrder?.returnReason || selectedOrder?.returnReason) && (
                                    <DetailItem icon={<RotateCcw className="w-3.5 h-3.5" />} label="Return Reason / Last Return" value={coreOrder?.returnReason || selectedOrder?.returnReason || null} isBold />
                                )}
                                <DetailItem icon={<User className="w-3.5 h-3.5" />} label="Customer Name" value={coreOrder?.customerName} />
                                <DetailItem icon={<Smartphone className="w-3.5 h-3.5" />} label="Voice Number" value={coreOrder?.voiceNumber} />
                                <DetailItem icon={<Package className="w-3.5 h-3.5" />} label="Service Type" value={coreOrder?.serviceType} />
                                <DetailItem icon={<Box className="w-3.5 h-3.5" />} label="DP" value={coreOrder?.dp} />
                                {coreOrder?.status !== coreOrder?.sltsStatus && <DetailItem icon={<Activity className="w-3.5 h-3.5" />} label="Status" value={coreOrder?.status} />}
                                <DetailItem icon={<FileJson className="w-3.5 h-3.5" />} label="Order Type" value={coreOrder?.orderType} />
                                <DetailItem icon={<Package className="w-3.5 h-3.5" />} label="Package" value={coreOrder?.package} />
                                <DetailItem icon={<Smartphone className="w-3.5 h-3.5" />} label="Tech Contact" value={coreOrder?.techContact} />
                                <DetailItem icon={<User className="w-3.5 h-3.5" />} label="Sales Person" value={coreOrder?.sales} />
                                <DetailItem icon={<Box className="w-3.5 h-3.5" />} label="RTOM" value={coreOrder?.rtom} />
                                <DetailItem icon={<Box className="w-3.5 h-3.5" />} label="LEA" value={coreOrder?.lea} />
                                <DetailItem icon={<Smartphone className="w-3.5 h-3.5" />} label="IPTV Number" value={coreOrder?.iptv} />
                                <DetailItem icon={<FileJson className="w-3.5 h-3.5" />} label="WORO Task" value={coreOrder?.woroTaskName} />
                                <DetailItem icon={<Clock className="w-3.5 h-3.5" />} label="Status Date" value={coreOrder?.statusDate ? new Date(coreOrder.statusDate).toLocaleDateString() : '-'} />
                                <DetailItem icon={<Clock className="w-3.5 h-3.5" />} label="Received Date" value={coreOrder?.receivedDate ? new Date(coreOrder.receivedDate).toLocaleDateString() : (coreOrder?.statusDate ? new Date(coreOrder.statusDate).toLocaleDateString() : '-')} />
                                <DetailItem icon={<Clock className="w-3.5 h-3.5" />} label="Imported Date" value={coreOrder?.createdAt ? new Date(coreOrder.createdAt).toLocaleDateString() : '-'} />
                                <DetailItem icon={<ShieldCheck className="w-3.5 h-3.5" />} label="SEIT (OSP)" value={coreOrder?.woroSeit} />
                                <DetailItem icon={<ShieldCheck className="w-3.5 h-3.5" />} label="SEIT (Inst)" value={coreOrder?.ftthInstSeit} />
                                {coreOrder?.contractor?.name && (
                                    <DetailItem icon={<ShieldCheck className="w-3.5 h-3.5" />} label="Contractor" value={coreOrder.contractor.name} isBold />
                                )}
                                {coreOrder?.directTeam && (
                                    <DetailItem icon={<User className="w-3.5 h-3.5" />} label="Execution Team" value={coreOrder.directTeam} />
                                )}
                                {coreOrder?.completionMode && <DetailItem icon={<Activity className="w-3.5 h-3.5" />} label="Completion Mode" value={coreOrder.completionMode} />}

                                {coreOrder && completedOrReturned(coreOrder) && (
                                    <DetailItem
                                        icon={<Clock className="w-3.5 h-3.5" />}
                                        label={coreOrder.sltsStatus === 'RETURN' ? "Returned Date" : "Completed Date"}
                                        value={formatSLTDateTime(completedOrReturned(coreOrder)!)}
                                        isBold
                                    />
                                )}
                                {(coreOrder?.sltsStatus === 'RETURN' || coreOrder?.status?.includes('RETURN')) && !coreOrder?.completedDate && coreOrder?.statusDate && (
                                    <DetailItem
                                        icon={<Clock className="w-3.5 h-3.5" />}
                                        label="Return Date (SLT)"
                                        value={formatSLTDate(coreOrder.statusDate)}
                                        isBold
                                    />
                                )}
                                <div className="md:col-span-2 lg:col-span-3">
                                    <DetailItem icon={<Box className="w-3.5 h-3.5" />} label="Address" value={coreOrder?.address} />
                                </div>

                                {coreOrder?.scheduledDate && (
                                    <div className="md:col-span-2 lg:col-span-3 bg-slate-50 p-4 rounded-lg border border-slate-100 flex items-start gap-4">
                                        <div className="p-2 bg-blue-100 rounded-full text-blue-600">
                                            <Clock className="w-4 h-4" />
                                        </div>
                                        <div>
                                            <label className="text-xs font-bold text-slate-500 uppercase block mb-1">Scheduled Appointment</label>
                                            <p className="text-sm text-slate-900 font-bold">
                                                {new Date(coreOrder.scheduledDate).toLocaleDateString()} at {coreOrder.scheduledTime}
                                            </p>
                                        </div>
                                    </div>
                                )}

                                {coreOrder?.ontSerialNumber && <DetailItem icon={<Smartphone className="w-3.5 h-3.5" />} label="ONT Serial Number" value={coreOrder.ontSerialNumber} isMono />}
                                {coreOrder?.iptvSerialNumbers && <DetailItem icon={<Smartphone className="w-3.5 h-3.5" />} label="IPTV Serials" value={String(coreOrder.iptvSerialNumbers)} isMono />}
                                {coreOrder?.dpDetails && coreOrder.dpDetails !== coreOrder.dp && <DetailItem icon={<Box className="w-3.5 h-3.5" />} label="DP Details" value={coreOrder.dpDetails} />}

                                {/* NEW: Forensic Audit Summary in Standard View */}
                                {coreOrder?.forensicAudit && !isReturnSod && (
                                    <div className="md:col-span-2 lg:col-span-3">
                                        <div className="flex items-center gap-2 mb-3 mt-2">
                                            <Camera className="w-3.5 h-3.5 text-indigo-600" />
                                            <h3 className="text-[11px] font-black text-slate-900 uppercase tracking-widest">Forensic Photo Audit</h3>
                                            <span className="text-[9px] bg-indigo-100 text-indigo-600 px-1.5 py-0.5 rounded font-bold">CAPTURE STATUS</span>
                                        </div>
                                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-wrap gap-4 items-center justify-between">
                                            <div className="flex gap-4">
                                                <div className="flex flex-col">
                                                    <span className="text-[10px] text-slate-400 uppercase font-black">Photos Captured</span>
                                                    <span className="text-sm font-black text-slate-900">
                                                        {coreOrder.forensicAudit?.auditData?.filter(a => a.status === 'OK' || a.status === 'UPLOADED').length || 0} / {coreOrder.forensicAudit?.auditData?.length || 0}
                                                    </span>
                                                </div>
                                                <div className="flex flex-col border-l pl-4">
                                                    <span className="text-[10px] text-slate-400 uppercase font-black">Voice Test</span>
                                                    <Badge variant="outline" className={`mt-0.5 font-bold ${coreOrder.forensicAudit.voiceTestStatus?.includes('PASS') ? 'bg-emerald-50 text-emerald-600 border-emerald-200' : 'bg-amber-50 text-amber-600 border-amber-200'}`}>
                                                        {coreOrder.forensicAudit.voiceTestStatus || 'NOT TESTED'}
                                                    </Badge>
                                                </div>
                                            </div>
                                        </div>
                                        {!!coreOrder.forensicAudit?.auditData?.length && (
                                            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-4">
                                                <AuditGridCategory
                                                    title="Category A: Drop Wire & FDP"
                                                    items={coreOrder.forensicAudit.auditData}
                                                    filter={['dw', 'fdp', 'wire', 'card', 'label', 'brand']}
                                                />
                                                <AuditGridCategory
                                                    title="Category B: Rosette & Premise"
                                                    items={coreOrder.forensicAudit.auditData}
                                                    filter={['rosette', 'power', 'premise', 'hook', 'outside']}
                                                />
                                                <AuditGridCategory
                                                    title="Category C: ONT & Performance"
                                                    items={coreOrder.forensicAudit.auditData}
                                                    filter={['ont', 'rear', 'wiring', 'wifi', 'strength', 'speed']}
                                                />
                                                <AuditGridCategory
                                                    title="Category D: Pole Infographics"
                                                    items={coreOrder.forensicAudit.auditData}
                                                    filter={['pole', 'l-hook', 'span', 'path', 'sketch', 'upper', 'lower']}
                                                />
                                                <AuditGridCategory
                                                    title="Category E: Team & Feedback"
                                                    items={coreOrder.forensicAudit.auditData}
                                                    filter={['customer', 'feedback', 'request', 'team', 'additional']}
                                                    isFullWidth
                                                />
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        </TabsContent>

                        {/* Tab 2: Work History (Status Timeline) */}
                        <TabsContent value="portal-materials" className="p-6 m-0 outline-none">
                            {selectedOrder?.id && <PortalMaterialsPanel orderId={selectedOrder.id} usage={coreOrder?.materialUsage ?? []} poles={(coreOrder as { erectedPoles?: Array<{ poleType: string; poleNumber: string }> } | null)?.erectedPoles ?? []} />}
                        </TabsContent>

                        <TabsContent value="history" className="p-6 m-0 outline-none">
                            <div className="space-y-6">

                                {/* Comments history (NEW) */}
                                {(coreOrder?.commentsHistory && coreOrder.commentsHistory.length > 0) ? (
                                    <div className="mb-6">
                                        <div className="flex items-center gap-2 mb-4">
                                            <div className="w-7 h-7 rounded-lg bg-rose-600 flex items-center justify-center text-white">
                                                <MessageSquare className="w-3.5 h-3.5" />
                                            </div>
                                            <div>
                                                <h3 className="text-sm font-black text-slate-800 uppercase tracking-tight">Comments Log</h3>
                                                <p className="text-[9px] text-slate-400 uppercase font-bold tracking-widest">Historical user & system notes</p>
                                            </div>
                                        </div>
                                        <div className="space-y-3">
                                            {coreOrder.commentsHistory.map((c) => (
                                                <div key={c.id} className="p-3 bg-rose-50/30 border border-rose-100/50 rounded-xl relative overflow-hidden group">
                                                    <div className="absolute top-0 right-0 p-2 opacity-10 mt-1 mr-1">
                                                        <MessageSquare className="w-8 h-8 text-rose-900" />
                                                    </div>
                                                    <div className="flex justify-between items-start mb-1.5 relative z-10">
                                                         <span className="text-[10px] font-black text-rose-700 bg-rose-100/50 px-2 py-0.5 rounded uppercase tracking-tighter">
                                                             {c.author?.name || 'System Auto'}
                                                         </span>
                                                         <span className="text-[9px] font-mono text-slate-400 font-bold uppercase">
                                                             {new Date(c.createdAt).toLocaleDateString('en-GB')} {new Date(c.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                         </span>
                                                     </div>
                                                     <p className="text-[11px] text-slate-700 font-medium leading-relaxed relative z-10 whitespace-pre-wrap">
                                                         {c.comment}
                                                     </p>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                ) : null}
                                {coreOrder?.comments && !coreOrder.commentsHistory?.some((h) => h.comment === coreOrder.comments) && (
                                    <div className="p-4 bg-amber-50 rounded-xl border border-amber-100 flex items-start gap-3 mb-6">
                                        <Info className="w-4 h-4 text-amber-500 mt-0.5" />
                                        <div>
                                            <h4 className="text-[10px] font-black text-amber-700 uppercase tracking-widest mb-1">Active Comment</h4>
                                            <p className="text-[11px] text-slate-700 leading-snug">{coreOrder.comments}</p>
                                        </div>
                                    </div>
                                )}

                                {/* Status Timeline */}
                                <div>
                                    <div className="flex items-center gap-2 mb-4">
                                        <div className="w-7 h-7 rounded-lg bg-emerald-600 flex items-center justify-center text-white">
                                            <GitBranch className="w-3.5 h-3.5" />
                                        </div>
                                        <div>
                                            <h3 className="text-sm font-black text-slate-800 uppercase tracking-tight">Status History</h3>
                                            <p className="text-[9px] text-slate-400 uppercase font-bold tracking-widest">Portal-synced status changelog</p>
                                        </div>
                                    </div>

                                    {coreOrder?.statusHistory && coreOrder.statusHistory.length > 0 ? (
                                        <div className="relative">
                                            {/* Timeline line */}
                                            <div className="absolute left-[11px] top-2 bottom-2 w-0.5 bg-slate-200" />
                                            <div className="space-y-3">
                                                {coreOrder.statusHistory.map((h, idx) => {
                                                    const isCurrent = idx === 0;
                                                    const isCompleted = h.status.includes('COMPLETED');
                                                    const isReturn = h.status.includes('RETURN');
                                                    const dotColor = isCompleted ? 'bg-emerald-500' : isReturn ? 'bg-rose-500' : 'bg-amber-400';
                                                    const labelColor = isCompleted ? 'text-emerald-700 bg-emerald-50 border-emerald-200' : isReturn ? 'text-rose-700 bg-rose-50 border-rose-200' : 'text-amber-700 bg-amber-50 border-amber-200';
                                                    return (
                                                        <div key={h.id} className="flex items-start gap-4 pl-1">
                                                            <div className={`mt-1.5 w-[22px] h-[22px] rounded-full border-2 border-white shadow-sm flex items-center justify-center flex-shrink-0 ${dotColor} ${isCurrent ? 'ring-2 ring-offset-1 ring-emerald-300' : ''}`}>
                                                                <div className="w-1.5 h-1.5 rounded-full bg-white" />
                                                            </div>
                                                            <div className="flex-1 pb-3">
                                                                <div className="flex items-center gap-2 flex-wrap">
                                                                    <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded border ${labelColor}`}>{h.status}</span>
                                                                    {isCurrent && <span className="text-[8px] bg-slate-900 text-white px-1.5 py-0.5 rounded font-black uppercase">CURRENT</span>}
                                                                </div>
                                                                <p className="text-[10px] text-slate-400 font-mono mt-1">
                                                                    {new Date(h.statusDate).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                                                                    {' — '}
                                                                    {new Date(h.statusDate).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                                </p>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="flex flex-col items-center justify-center py-10 bg-slate-50 rounded-xl border border-dashed border-slate-200">
                                            <Clock className="w-6 h-6 text-slate-300 mb-2" />
                                            <p className="text-xs text-slate-400 font-medium italic">No status history recorded yet.</p>
                                        </div>
                                    )}
                                </div>

                                {/* Team & Assignment Info */}
                                {(coreOrder?.team || coreOrder?.contractor || coreOrder?.directTeam) && (
                                    <div className="bg-blue-50/50 border border-blue-100 rounded-xl p-4 space-y-3">
                                        <h4 className="text-[10px] font-black text-blue-600 uppercase tracking-widest flex items-center gap-1.5">
                                            <User className="w-3 h-3" /> Assignment Details
                                        </h4>
                                        <div className="grid grid-cols-2 gap-3">
                                            {coreOrder?.contractor?.name && (
                                                <div>
                                                    <span className="text-[9px] text-slate-400 uppercase font-black block">Contractor</span>
                                                    <span className="text-xs font-bold text-slate-800">{coreOrder.contractor.name}</span>
                                                </div>
                                            )}
                                            {coreOrder?.team && (
                                                <div>
                                                    <span className="text-[9px] text-slate-400 uppercase font-black block">Team</span>
                                                    <span className="text-xs font-bold text-slate-800">{coreOrder.team.name}{coreOrder.team.sltCode ? ` (${coreOrder.team.sltCode})` : ''}</span>
                                                </div>
                                            )}
                                            {coreOrder?.scheduledDate && (
                                                <div>
                                                    <span className="text-[9px] text-slate-400 uppercase font-black block">Scheduled</span>
                                                    <span className="text-xs font-bold text-blue-700">{new Date(coreOrder.scheduledDate).toLocaleDateString()} {coreOrder.scheduledTime && `@ ${coreOrder.scheduledTime}`}</span>
                                                </div>
                                            )}
                                            {coreOrder && shownCompletedDate(coreOrder) && (
                                                <div>
                                                    <span className="text-[9px] text-slate-400 uppercase font-black block">Completed</span>
                                                    <span className="text-xs font-bold text-emerald-700">{new Date(shownCompletedDate(coreOrder)!).toLocaleDateString()}</span>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}

                                {/* Restore Requests */}
                                {coreOrder?.restoreRequests && coreOrder.restoreRequests.length > 0 && (
                                    <div>
                                        <div className="flex items-center gap-2 mb-3">
                                            <RotateCcw className="w-3.5 h-3.5 text-rose-500" />
                                            <h4 className="text-[10px] font-black text-rose-500 uppercase tracking-widest">Restore Requests</h4>
                                        </div>
                                        <div className="space-y-2">
                                            {coreOrder.restoreRequests.map((r) => (
                                                <div key={r.id} className="flex items-start gap-3 p-3 bg-white border border-rose-100 rounded-lg">
                                                    <span className={`text-[8px] font-black uppercase px-1.5 py-0.5 rounded flex-shrink-0 mt-0.5 ${r.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-700' : r.status === 'REJECTED' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700'}`}>{r.status}</span>
                                                    <div className="flex-1 min-w-0">
                                                        <p className="text-[11px] text-slate-700 font-medium leading-snug">{r.reason}</p>
                                                        <p className="text-[9px] text-slate-400 font-mono mt-0.5">{new Date(r.createdAt).toLocaleDateString()}</p>
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}

                            </div>
                        </TabsContent>

                    </ScrollArea>
                </Tabs>

                <div className="p-5 border-t flex justify-end items-center bg-slate-50 dark:bg-slate-900/20 shrink-0">
                    <div className="flex gap-2">
                        <Button onClick={onClose} variant="secondary" size="sm" className="h-8 text-xs font-bold">DISMISS</Button>
                        <Button onClick={printReport} variant="default" size="sm" className="h-8 text-xs font-bold bg-blue-600 hover:bg-blue-700">PRINT REPORT</Button>
                    </div>
                </div>
            </DialogContent>
        </Dialog >
    );
}

function DetailItem({ icon, label, value, isMono = false, isBold = false }: { icon?: React.ReactNode, label: string, value: string | null | undefined, isMono?: boolean, isBold?: boolean }) {
    return (
        <div className="space-y-1">
            <div className="flex items-center gap-1.5 opacity-60">
                {icon}
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest">{label}</label>
            </div>
            <p className={`text-[13px] text-slate-900 leading-tight ${isMono ? 'font-mono' : ''} ${isBold ? 'font-extrabold' : 'font-semibold'}`}>
                {value || '-'}
            </p>
        </div>
    );
}

function AuditGridCategory({ title, items, filter, isFullWidth = false }: { title: string, items: AuditItem[], filter: string[], isFullWidth?: boolean }) {
    const categoryItems = items.filter(item =>
        filter.some(f => item.name?.toLowerCase().includes(f))
    );

    if (categoryItems.length === 0) return null;

    return (
        <div className={cn("space-y-3", isFullWidth && "md:col-span-2")}>
            <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-b border-indigo-50 pb-2">{title}</h4>
            <div className="space-y-1.5">
                {categoryItems.map((item, idx) => {
                    const isMissing = item.status === 'MISSING';
                    return (
                        <div key={idx} className="flex items-center justify-between p-2.5 bg-white border border-slate-200 rounded-lg shadow-sm hover:border-indigo-200 transition-all group">
                            <div className="flex flex-col">
                                <span className="text-[10px] font-bold text-slate-700 truncate max-w-[150px]">{item.name}</span>
                                {!isMissing && item.uuid && <span className="text-[8px] font-mono text-indigo-400 italic">ID: {item.uuid}</span>}
                            </div>
                            <Badge
                                variant={isMissing ? 'destructive' : 'default'}
                                className={cn(
                                    "text-[8px] font-black uppercase px-1.5 py-0 rounded",
                                    !isMissing && "bg-emerald-500 hover:bg-emerald-600"
                                )}
                            >
                                {isMissing ? 'MISSING' : 'OK'}
                            </Badge>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

