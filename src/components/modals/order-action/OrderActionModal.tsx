"use client";

import React, { useMemo, useState } from "react";
import { format } from "date-fns";
import { CalendarIcon, X, CheckCircle2, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

import { useOrderAction } from "./useOrderAction";
import { OrderSheetMode } from "./OrderSheetMode";
import { ReturnReasonSection } from "./ReturnReasonSection";
import { OrderActionData, Contractor, InventoryItem, OrderCompletionData } from "@/types/service-order/order-action.types";

interface OrderActionModalProps {
    isOpen: boolean;
    onClose: () => void;
    title?: string;
    actionType?: 'complete' | 'return';
    isComplete?: boolean;
    isReturn?: boolean;
    showExtendedFields?: boolean;
    orderData?: OrderActionData;
    contractors?: Contractor[];
    items?: InventoryItem[];
    /** May return a promise: the drawer then stays open while saving, closes only when the caller closes it, and goes back to the form (values kept) if the save fails. */
    onConfirm: (data: OrderCompletionData) => void | Promise<unknown>;
    requiresIPTV?: boolean;
    materialSource?: string;
    itemSortOrder?: string[];
    categoryOrder?: string[];
}

export default function OrderActionModal({
    isOpen,
    onClose,
    onConfirm,
    title = "Select Date",
    isReturn = false,
    isComplete = false,
    orderData,
    contractors = [],
    items = [],
    showExtendedFields = false,
    materialSource = 'SLT',
    itemSortOrder = [],
    categoryOrder = []
}: OrderActionModalProps) {
    const [showSuccess, setShowSuccess] = useState(false);
    const [completedData, setCompletedData] = useState<OrderCompletionData | null>(null);
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);

    const handleHookConfirm = (data: OrderCompletionData) => {
        setCompletedData(data);
        setSaveError(null);
        setShowSuccess(true);
    };

    const effectiveMaterialSource = orderData?.materialSource || materialSource || 'SLT';

    // Filter & Sort Items Logic based on Admin Settings Category Order
    const filteredItems = useMemo(() => {
        if (!items) return [];
        const activeType = (effectiveMaterialSource === 'SLTS' || effectiveMaterialSource === 'COMPANY') ? 'SLTS' : 'SLT';
        // Filter items matching active SOD material source type (or items without specific type restriction)
        const matchedSourceItems = items.filter(i => !i.type || i.type === activeType || i.type === 'ALL');
        const result = matchedSourceItems.length > 0 ? [...matchedSourceItems] : [...items];
        
        if (categoryOrder && categoryOrder.length > 0) {
            result.sort((a, b) => {
                const catA = a.commonName || a.name;
                const catB = b.commonName || b.name;
                const indexA = categoryOrder.indexOf(catA);
                const indexB = categoryOrder.indexOf(catB);
                if (indexA !== -1 && indexB !== -1) return indexA - indexB;
                if (indexA !== -1) return -1;
                if (indexB !== -1) return 1;
                return 0;
            });
        } else if (itemSortOrder && itemSortOrder.length > 0) {
            result.sort((a, b) => {
                const indexA = itemSortOrder.indexOf(a.id);
                const indexB = itemSortOrder.indexOf(b.id);
                if (indexA === -1 && indexB === -1) return 0;
                if (indexA === -1) return 1;
                if (indexB === -1) return -1;
                return indexA - indexB;
            });
        }
        return result;
    }, [items, itemSortOrder, categoryOrder, effectiveMaterialSource]);

    const { state, controls } = useOrderAction(isOpen, orderData, filteredItems, effectiveMaterialSource, handleHookConfirm);

    // Reset local success state on reopen
    React.useEffect(() => {
        if (isOpen) {
            setShowSuccess(false);
            setCompletedData(null);
            setSaving(false);
        }
    }, [isOpen]);

    const useExtendedView = showExtendedFields || (isComplete && !isReturn);
    const iptvCount = orderData?.iptv ? parseInt(orderData.iptv) : 0;
    const requiresIPTV = useExtendedView && iptvCount > 0;

    const quickItems = useMemo(() => {
        if (!items) return [];
        const candidates = items.filter(i => i.isOspFtth);
        const groups: Record<string, InventoryItem[]> = {};
        candidates.forEach(i => {
            const key = (i.commonName || i.name || "").trim();
            if (!key) return;
            if (!groups[key]) groups[key] = [];
            groups[key].push(i);
        });

        return Object.entries(groups).map(([label, groupItems]) => {
            const activeSource = (effectiveMaterialSource === 'SLTS' || effectiveMaterialSource === 'COMPANY') ? 'SLTS' : 'SLT';
            const best = groupItems.find(i => i.type === activeSource) || groupItems[0];
            return { label, item: best };
        });
    }, [items, effectiveMaterialSource]);

    const drawerWidth = useExtendedView ? "sm:max-w-4xl md:max-w-5xl" : "sm:max-w-md";
    const todayStr = useMemo(() => format(new Date(), "yyyy-MM-dd"), []);
    const yesterdayStr = useMemo(() => {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        return format(d, "yyyy-MM-dd");
    }, []);

    const handleConfirmFinal = async () => {
        if (completedData) {
            if (saving) return;
            const result = onConfirm(completedData);
            if (!(result instanceof Promise)) return;
            setSaving(true);
            setSaveError(null);
            try {
                await result;
            } catch (e) {
                // Stay on this step with the reason in view; Back to edit returns to the form with every value still entered.
                setSaveError(e instanceof Error && e.message ? e.message : 'The order could not be saved.');
            } finally {
                setSaving(false);
            }
        } else {
            controls.confirm();
        }
    };

    if (showSuccess) {
        return (
            <Dialog open={isOpen} onOpenChange={onClose}>
                <DialogContent
                    showCloseButton={false}
                    className={cn(
                        "fixed !inset-y-0 !right-0 !top-0 !left-auto !translate-x-0 !translate-y-0 !h-full flex flex-col justify-center items-center !p-8 !gap-6 overflow-hidden bg-white dark:bg-slate-950 border-l border-slate-200 dark:border-slate-800 shadow-2xl z-50 duration-300 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right !rounded-none text-foreground w-full transition-all",
                        drawerWidth
                    )}
                >
                    <div className="flex flex-col items-center justify-center text-center max-w-sm space-y-6 animate-in fade-in zoom-in-95 duration-300">
                        <div className="w-16 h-16 rounded-full bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center text-emerald-600 dark:text-emerald-400 ring-8 ring-emerald-50 dark:ring-emerald-950">
                            <CheckCircle2 className="w-10 h-10 animate-bounce" />
                        </div>
                        <div className="space-y-2">
                            <h2 className="text-xl font-extrabold text-slate-900 dark:text-white tracking-tight">Review and save</h2>
                            <p className="text-xs font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 py-1 px-3 rounded-full inline-block font-mono border border-emerald-200 dark:border-emerald-800">
                                SO-NUM: {orderData?.soNum || 'N/A'}
                            </p>
                            <p className="text-sm text-slate-700 dark:text-slate-300 font-semibold">Nothing is saved yet. Press &quot;Save order&quot; to record the completion, deduct the materials from the contractor&apos;s stock and notify the managers.</p>
                        </div>
                        {completedData && (() => {
                            const usage = completedData.materialUsage || [];
                            const dropWire = usage.filter(m => m.usageType === 'USED_F1' || m.usageType === 'USED_G1').reduce((t, m) => t + Number(m.quantity || 0), 0);
                            const used = usage.filter(m => m.usageType !== 'WASTAGE' && m.usageType !== 'USED_F1' && m.usageType !== 'USED_G1').length;
                            const wastage = usage.filter(m => m.usageType === 'WASTAGE').length;
                            const contractor = contractors.find(c => c.id === completedData.contractorId)?.name || completedData.directTeam || '–';
                            const stbs = (completedData.iptvSerialNumbers || []).length;
                            const poles = (completedData.erectedPoles || []).map(p => p.poleNumber).filter(Boolean);
                            const rows: Array<[string, string]> = [
                                ['Completion date', completedData.date ? format(new Date(completedData.date), 'dd MMM yyyy') : '–'],
                                ['Contractor', contractor],
                                ['ONT serial', completedData.ontSerialNumber || '–'],
                                ['STB serials', String(stbs)],
                                ['Material lines', `${used} used, ${wastage} wastage`],
                                ['Drop wire', `${dropWire} m`],
                                ['Pole numbers', poles.length ? poles.join(', ') : '–'],
                                ['Taken back', String((completedData.collectedCpes || []).length)],
                            ];
                            return (
                                <dl className="w-full divide-y divide-slate-200 rounded-md border border-slate-200 text-left text-sm dark:divide-slate-800 dark:border-slate-800">
                                    {rows.map(([k, v]) => (
                                        <div key={k} className="flex justify-between gap-3 px-3 py-1.5">
                                            <dt className="text-slate-600 dark:text-slate-400">{k}</dt>
                                            <dd className="font-semibold text-slate-900 dark:text-slate-100 text-right">{v}</dd>
                                        </div>
                                    ))}
                                </dl>
                            );
                        })()}
                        {saveError && (
                            <p role="alert" className="w-full rounded-md border border-red-300 bg-red-50 px-3 py-2 text-left text-sm font-semibold text-red-800 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300">
                                Not saved: {saveError}
                            </p>
                        )}
                        <div className="flex w-full gap-3 mt-4">
                            <Button 
                                variant="outline" 
                                className="flex-1 h-10 text-xs font-bold"
                                onClick={() => setShowSuccess(false)}
                                disabled={saving}
                            >
                                Back to edit
                            </Button>
                            <Button 
                                className="flex-1 h-10 text-xs font-bold bg-slate-900 hover:bg-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 text-white"
                                onClick={handleConfirmFinal}
                                disabled={saving}
                            >
                                {saving ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Saving...</> : 'Save order'}
                            </Button>
                        </div>
                    </div>
                </DialogContent>
            </Dialog>
        );
    }

    return (
        <Dialog open={isOpen} onOpenChange={onClose}>
            <DialogContent
                showCloseButton={false}
                className={cn(
                    "fixed !inset-y-0 !right-0 !top-0 !left-auto !translate-x-0 !translate-y-0 !h-full flex flex-col !p-0 !gap-0 overflow-hidden bg-white dark:bg-slate-950 border-l border-slate-200 dark:border-slate-800 shadow-xl z-50 duration-300 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right !rounded-none text-foreground w-full transition-all",
                    drawerWidth
                )}
            >
                {/* Header with Title and Order Badges */}
                <div className="relative px-4 py-3 flex-shrink-0 bg-white dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800">
                    <div className="absolute top-2 right-2 z-10 flex items-center gap-3">
                        <button 
                            type="button"
                            onClick={onClose} 
                            className="p-2 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                    
                    <div className="flex flex-col gap-0.5 mr-12">
                        <DialogTitle className="text-base font-semibold text-slate-900 dark:text-white">
                            {orderData?.sltsStatus === 'COMPLETED' ? 'Update completed order' : title}
                        </DialogTitle>
                        <p className="text-sm text-slate-700 dark:text-slate-300">
                            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">{orderData?.soNum || 'Service order'}</span>
                            {orderData?.sltsStatus && <span className="ml-2">{orderData.sltsStatus.replace(/_/g, ' ').toLowerCase()}</span>}
                        </p>
                    </div>
                </div>

                {/* Render Sheet Mode for Extended View or Return Form */}
                {useExtendedView ? (
                    <OrderSheetMode 
                        orderData={orderData}
                        state={state}
                        controls={controls}
                        contractors={contractors}
                        filteredItems={filteredItems}
                        quickItems={quickItems}
                        requiresIPTV={requiresIPTV}
                        materialSource={materialSource}
                        onClose={onClose}
                    />
                ) : (
                    <div className="p-6 space-y-6 flex-1 overflow-y-auto">
                        <div className="space-y-2">
                            <Label className="text-xs font-bold text-slate-500 uppercase tracking-wider block">Date</Label>
                            <div className="flex gap-2">
                                <Button
                                    type="button"
                                    variant={state.date && format(state.date, "yyyy-MM-dd") === todayStr ? "default" : "outline"}
                                    onClick={() => controls.setDate(new Date())}
                                    className="h-9 text-xs flex-1 font-semibold"
                                >
                                    Today
                                </Button>
                                <Button
                                    type="button"
                                    variant={state.date && format(state.date, "yyyy-MM-dd") === yesterdayStr ? "default" : "outline"}
                                    onClick={() => {
                                        const d = new Date();
                                        d.setDate(d.getDate() - 1);
                                        controls.setDate(d);
                                    }}
                                    className="h-9 text-xs flex-1 font-semibold"
                                >
                                    Yesterday
                                </Button>
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <Button variant="outline" className="h-9 text-xs flex-1 font-semibold justify-start text-left">
                                            <CalendarIcon className="mr-2 h-3.5 w-3.5 text-blue-500" />
                                            {state.date ? format(state.date, "MMM dd, yyyy") : "Pick Date..."}
                                        </Button>
                                    </PopoverTrigger>
                                    <PopoverContent className="w-auto p-0 z-50">
                                        <Calendar mode="single" selected={state.date} onSelect={controls.setDate} />
                                    </PopoverContent>
                                </Popover>
                            </div>
                        </div>
                        {isReturn && (
                            <ReturnReasonSection 
                                reason={state.reason} onReasonChange={controls.setReason}
                                customReason={state.customReason} onCustomReasonChange={controls.setCustomReason}
                            />
                        )}
                        <div className="space-y-1.5">
                            <Label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Comments</Label>
                            <Textarea 
                                value={state.comment} 
                                onChange={e => controls.setComment(e.target.value)} 
                                rows={3} 
                                placeholder="Add notes..."
                                className="text-xs bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800" 
                            />
                        </div>

                        <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2">
                            <Button variant="outline" onClick={onClose} className="h-9 text-xs font-bold">
                                Cancel
                            </Button>
                            <Button onClick={controls.confirm} className="h-9 text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white">
                                Confirm
                            </Button>
                        </div>
                    </div>
                )}
            </DialogContent>
        </Dialog>
    );
}
