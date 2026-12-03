"use client";

import React, { useMemo, useRef, useState } from "react";
import { format } from "date-fns";
import { 
    CalendarIcon, Trash2, CheckCircle2, Import, RefreshCw
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Contractor, InventoryItem, MaterialUsageRow, OrderActionData } from "@/types/service-order/order-action.types";
import { OrderAssignmentSection } from "./OrderAssignmentSection";
import PortalCompareTable, { type PortalCompareLine } from "./PortalCompareTable";
import PoleTagInput from "./PoleTagInput";
import { isPoleConcreted, withPoleConcrete, type PoleManufacturer } from "@/lib/pole-tag";
import { MATERIAL_CATEGORY_ORDER } from "@/config/inventory-categories";
import { toast } from "sonner";
import { useQuery } from "@tanstack/react-query";
import { SODMaterialMatrixGrid, matrixSummary, type StockByCode, type SltByCode } from "./SODMaterialMatrixGrid";
import { CpeSerialAssist } from "@/components/cpe/useCpeSerialCheck";

interface MaterialContextResponse {
    contractorStock: Array<{ code: string; quantity: number; usableQuantity: number; unit?: string }>;
    sltReported: Array<{ code?: string | null; quantity: number }>;
    sltReceivedAt: string | null;
    assumedOpening?: boolean;
}

export interface CollectedCpe {
    deviceType: string;
    serialNumber: string;
    condition: string;
    model?: string | null;
    pstnNumber?: string | null;
    serialUnreadable?: boolean;
}

export interface ErectedPole {
    poleType: string;
    poleNumber: string;
}

interface OrderSheetModeProps {
    orderData?: OrderActionData;
    state: {
        date: Date | undefined;
        comment: string;
        materialStatus: string;
        ontSerialNumber: string;
        iptvSerials: string[];
        ontType: 'NEW' | 'EXISTING';
        stbType?: 'NEW' | 'EXISTING';
        phoneType?: 'NEW' | 'EXISTING';
        phoneSerialNumber?: string;
        extendedMaterialRows: MaterialUsageRow[];
        assignmentType: 'CONTRACTOR' | 'DIRECT_TEAM';
        selectedContractorId: string;
        selectedTeamId: string;
        directTeamName: string;
        dpDetails: string;
        erectedPoles: ErectedPole[];
        collectedCpes: CollectedCpe[];
        activeTab: string;
        materialViewMode?: 'MATRIX' | 'TABLE';
        matrixValues?: Record<string, string>;
        matrixPoleNumber?: string;
    };
    controls: {
        setDate: (d: Date | undefined) => void;
        setComment: (c: string) => void;
        setMaterialStatus: (s: string) => void;
        setOntSerialNumber: (s: string) => void;
        setIptvSerial: (index: number, val: string) => void;
        addIptvSerial: () => void;
        removeIptvSerial: (index: number) => void;
        setOntType: (t: 'NEW' | 'EXISTING') => void;
        setStbType?: (t: 'NEW' | 'EXISTING') => void;
        setPhoneType?: (t: 'NEW' | 'EXISTING') => void;
        setPhoneSerialNumber?: (s: string) => void;
        updateExtendedRow: (index: number, field: keyof MaterialUsageRow, val: string) => void;
        removeExtendedRow: (index: number) => void;
        addExtendedRow: () => void;
        quickAddMaterial: (item: InventoryItem) => void;
        setAssignmentType: (t: 'CONTRACTOR' | 'DIRECT_TEAM') => void;
        setSelectedContractorId: (id: string) => void;
        setSelectedTeamId: (id: string) => void;
        setDirectTeamName: (name: string) => void;
        setDpDetails: (dp: string) => void;
        addCollectedCpeWithType: (type: 'ONT' | 'STB' | 'PHONE') => void;
        updateCollectedCpeRow: (index: number, field: keyof CollectedCpe, val: string | boolean) => void;
        removeCollectedCpeRow: (index: number) => void;
        addErectedPoleRow: () => void;
        updateErectedPoleRow: (index: number, field: 'poleType' | 'poleNumber', val: string) => void;
        removeErectedPoleRow: (index: number) => void;
        handlePortalImport: () => void;
        handleMaterialSync?: () => void;
        portalLines?: PortalCompareLine[];
        poleManufacturers?: PoleManufacturer[];
        setMatrixExisting?: (key: string, existing: boolean) => void;
        isMatrixExisting?: (key: string) => boolean;
        setRowExisting?: (index: number, existing: boolean) => void;
        enteredMaterial?: Array<{ code: string; name: string; quantity: number; usageType: string }>;
        materialSyncing?: boolean;
        deviationReason?: string;
        setDeviationReason?: (value: string) => void;
        applyPreset: (presetName: string) => void;
        setMaterialViewMode?: (mode: 'MATRIX' | 'TABLE') => void;
        updateMatrixValue?: (key: string, value: string) => void;
        updateMatrixPoleNumber?: (poleNum: string) => void;
        resetMatrix?: () => void;
        confirm: () => void;
    };
    contractors: Contractor[];
    filteredItems: InventoryItem[];
    quickItems?: Array<{ label: string; item: InventoryItem }>;
    requiresIPTV: boolean;
    materialSource?: string;
    onClose: () => void;
}

function parsePoleType(typeStr: string) {
    if (!typeStr) {
        return { sizeType: 'PLC-5_6-CE', isSltProvided: false, isConcretePoured: false };
    }
    const parts = typeStr.split('|');
    if (parts.length === 1) {
        if (typeStr === 'SLTPL') {
            return { sizeType: 'PLC-5_6-CE', isSltProvided: true, isConcretePoured: false };
        }
        return { sizeType: typeStr, isSltProvided: false, isConcretePoured: false };
    }
    const sizeType = parts[0] || 'PLC-5_6-CE';
    const isSltProvided = parts[1] === 'SLT';
    const isConcretePoured = parts[2] === 'CONCRETE';
    return { sizeType, isSltProvided, isConcretePoured };
}

function serializePoleType(sizeType: string, isSltProvided: boolean, isConcretePoured: boolean) {
    return `${sizeType}|${isSltProvided ? 'SLT' : 'CONTRACTOR'}|${isConcretePoured ? 'CONCRETE' : 'NO_CONCRETE'}`;
}

export function OrderSheetMode({
    orderData,
    state,
    controls,
    contractors,
    filteredItems,
    materialSource = 'SLT',
    onClose
}: OrderSheetModeProps) {
    const gridContainerRef = useRef<HTMLDivElement>(null);

    // Contractor in-hand stock and SLT-reported material (with the date it arrived) for this order.
    const { data: materialContext, isSuccess: materialContextLoaded } = useQuery<MaterialContextResponse>({
        queryKey: ["sod-material-context", orderData?.id, state.selectedContractorId || null],
        enabled: !!orderData?.id,
        staleTime: 30 * 1000,
        queryFn: async () => {
            const qs = new URLSearchParams({ serviceOrderId: orderData!.id });
            if (state.selectedContractorId) qs.set("contractorId", state.selectedContractorId);
            const res = await fetch(`/api/service-orders/material-context?${qs.toString()}`, { cache: "no-store" });
            if (!res.ok) throw new Error("Could not load material context");
            const json = await res.json();
            return (json?.data ?? json) as MaterialContextResponse;
        },
    });
    const stockByCode = useMemo<StockByCode>(() => {
        const map: StockByCode = {};
        for (const s of materialContext?.contractorStock ?? []) {
            map[s.code.toUpperCase()] = { quantity: s.quantity, usable: s.usableQuantity, unit: s.unit };
        }
        return map;
    }, [materialContext]);
    const sltByCode = useMemo<SltByCode>(() => {
        const map: SltByCode = {};
        for (const r of materialContext?.sltReported ?? []) {
            if (!r.code) continue;
            const key = r.code.toUpperCase();
            map[key] = { quantity: (map[key]?.quantity ?? 0) + r.quantity };
        }
        return map;
    }, [materialContext]);
    const [todayStr] = useState(() => format(new Date(), "yyyy-MM-dd"));
    const [yesterdayStr] = useState(() => {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        return format(d, "yyyy-MM-dd");
    });

    // Grid cell keydown navigation handler
    const handleGridKeyDown = (e: React.KeyboardEvent<HTMLElement>, row: number, col: number) => {
        // Ctrl + Enter to submit order directly
        if (e.ctrlKey && e.key === 'Enter') {
            e.preventDefault();
            controls.confirm();
            return;
        }

        const isArrowUp = e.key === 'ArrowUp';
        const isArrowDown = e.key === 'ArrowDown';
        const isEnter = e.key === 'Enter';

        if (isArrowUp || isArrowDown || isEnter) {
            const targetRow = isArrowUp ? row - 1 : row + 1;
            const selector = `[data-sheet-row="${targetRow}"][data-sheet-col="${col}"], [data-sheet-row="${targetRow}"] input, [data-sheet-row="${targetRow}"] select`;
            const nextEl = gridContainerRef.current?.querySelector<HTMLElement>(selector);

            if (nextEl) {
                e.preventDefault();
                nextEl.focus();
                if (nextEl instanceof HTMLInputElement) {
                    nextEl.select();
                }
            }
        }
    };

    // Fast multi-line serial number paste handler
    const handleIptvPaste = (e: React.ClipboardEvent<HTMLInputElement>, startIdx: number) => {
        const pastedText = e.clipboardData.getData('text');
        if (!pastedText) return;

        const serials = pastedText
            .split(/[\r\n\t,]+/)
            .map(s => s.trim())
            .filter(Boolean);

        if (serials.length > 1) {
            e.preventDefault();
            serials.forEach((serial, i) => {
                const targetIdx = startIdx + i;
                if (targetIdx >= state.iptvSerials.length) {
                    controls.addIptvSerial();
                }
                controls.setIptvSerial(targetIdx, serial);
            });
            toast.success(`Pasted ${serials.length} STB serial numbers!`);
        }
    };

    const matrixMode = (state.materialViewMode ?? 'MATRIX') === 'MATRIX';
    const matrix = matrixSummary(state.matrixValues ?? {}, state.matrixPoleNumber ?? "");
    const qty = (v?: string) => parseFloat(v || '0') || 0;
    const tableDropWire = state.extendedMaterialRows.reduce((s, r) => s + qty(r.f1Qty) + qty(r.g1Qty), 0);
    const tableItems = state.extendedMaterialRows.filter((r) => r.itemId && (qty(r.usedQty) + qty(r.f1Qty) + qty(r.g1Qty) + qty(r.wastageQty) > 0)).length;
    const serialCount = (state.ontSerialNumber.trim() ? 1 : 0) + state.iptvSerials.filter((s) => s.trim()).length + (state.phoneSerialNumber?.trim() ? 1 : 0);
    const itemCount = matrixMode ? matrix.usedItems : tableItems;
    const dropWire = matrixMode ? matrix.totalDw : tableDropWire;
    const needsContractor = state.assignmentType === 'CONTRACTOR' && !state.selectedContractorId;
    const stbRows = state.iptvSerials.length > 0 ? state.iptvSerials : [""];
    const inputCls = "h-8 min-w-0 flex-1 text-sm font-mono uppercase bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700";

    return (
        <div ref={gridContainerRef} className="flex flex-col flex-1 min-h-0 bg-white dark:bg-slate-950 font-sans text-sm">
            {/* flex-1 + min-h-0 (not h-full): the drawer header sits above this block, so h-full pushed the footer with the Complete button off screen */}
            <div className="flex-1 overflow-y-auto">

                <Section title="When and who">
                    <div className="grid gap-3 md:grid-cols-[auto_minmax(0,1fr)_200px]">
                        <div className="space-y-1">
                            <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">Completion date</span>
                            <div className="flex gap-1">
                                {([["Today", todayStr, 0], ["Yesterday", yesterdayStr, 1]] as const).map(([label, day, back], i) => (
                                    <button key={label} type="button"
                                        onClick={() => { const d = new Date(); d.setDate(d.getDate() - back); controls.setDate(d); }}
                                        aria-pressed={!!state.date && format(state.date, "yyyy-MM-dd") === day}
                                        className={cn("h-8 rounded border px-2.5 text-sm font-semibold",
                                            state.date && format(state.date, "yyyy-MM-dd") === day
                                                ? "border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-900"
                                                : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200")}
                                        data-sheet-row={1} data-sheet-col={i + 1} onKeyDown={(e) => handleGridKeyDown(e, 1, i + 1)}>
                                        {label}
                                    </button>
                                ))}
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <button type="button" className="inline-flex h-8 items-center gap-1 rounded border border-slate-300 bg-white px-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
                                            <CalendarIcon className="h-3.5 w-3.5" />
                                            {state.date ? format(state.date, "dd MMM") : "Pick a date"}
                                        </button>
                                    </PopoverTrigger>
                                    <PopoverContent className="w-auto p-0 z-50">
                                        <Calendar mode="single" selected={state.date} onSelect={controls.setDate} />
                                    </PopoverContent>
                                </Popover>
                            </div>
                        </div>
                        <OrderAssignmentSection
                            assignmentType={state.assignmentType}
                            onAssignmentTypeChange={controls.setAssignmentType}
                            selectedContractorId={state.selectedContractorId}
                            onContractorChange={controls.setSelectedContractorId}
                            selectedTeamId={state.selectedTeamId}
                            onTeamChange={controls.setSelectedTeamId}
                            directTeamName={state.directTeamName}
                            onDirectTeamNameChange={controls.setDirectTeamName}
                            contractors={contractors}
                        />
                        <div className="space-y-1">
                            <label htmlFor="sod-dp" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">Distribution point (DP)</label>
                            <Input id="sod-dp" value={state.dpDetails} onChange={(e) => controls.setDpDetails(e.target.value)} placeholder="e.g. DP-NCH-0501"
                                className="h-8 text-sm font-mono bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700"
                                data-sheet-row={1} data-sheet-col={3} onKeyDown={(e) => handleGridKeyDown(e, 1, 3)} />
                        </div>
                    </div>
                </Section>

                <Section title="Devices">
                    <div className="space-y-2.5">
                        <DeviceRow label="ONT">
                            <div className="flex flex-wrap items-center gap-1">
                                <Input value={state.ontSerialNumber} onChange={(e) => controls.setOntSerialNumber(e.target.value.toUpperCase())}
                                    placeholder="Scan or type the ONT serial" aria-label="ONT (Router) Serial Number" className={inputCls}
                                    data-sheet-row={2} data-sheet-col={1} onKeyDown={(e) => handleGridKeyDown(e, 2, 1)} />
                                <CpeSerialAssist serial={state.ontSerialNumber} onScanned={controls.setOntSerialNumber} serviceOrderId={orderData?.id} cpeType="ONT" contractorId={state.selectedContractorId || null} reuse={state.ontType === 'EXISTING'} />
                            </div>
                            <Segmented label="ONT" value={state.ontType} onChange={(v) => controls.setOntType(v)} options={[['NEW', 'New'], ['EXISTING', 'Existing / Re-use']]} />
                        </DeviceRow>

                        {stbRows.map((serial, idx) => (
                            <DeviceRow key={idx} label={stbRows.length > 1 ? `STB ${idx + 1}` : 'STB'}>
                                <div className="flex flex-wrap items-center gap-1">
                                    <Input value={serial} onChange={(e) => controls.setIptvSerial(idx, e.target.value.toUpperCase())} onPaste={(e) => handleIptvPaste(e, idx)}
                                        placeholder={idx === 0 ? "Scan or type the STB serial (paste several at once)" : `STB serial ${idx + 1}`} aria-label={`STB serial ${idx + 1}`} className={inputCls}
                                        data-sheet-row={3 + idx} data-sheet-col={1} onKeyDown={(e) => handleGridKeyDown(e, 3 + idx, 1)} />
                                    <CpeSerialAssist serial={serial} onScanned={(v) => controls.setIptvSerial(idx, v)} serviceOrderId={orderData?.id} cpeType="STB" contractorId={state.selectedContractorId || null} reuse={(state.stbType || 'NEW') === 'EXISTING'} />
                                    {state.iptvSerials.length > 1 && (
                                        <button type="button" onClick={() => controls.removeIptvSerial(idx)} aria-label={`Remove STB ${idx + 1}`} className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-600 hover:bg-red-50 hover:text-red-700">
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    )}
                                </div>
                                {idx === 0 ? (
                                    <Segmented label="STB" value={state.stbType || 'NEW'} onChange={(v) => controls.setStbType?.(v)} options={[['NEW', 'New'], ['EXISTING', 'Existing / Re-use']]} />
                                ) : <span />}
                            </DeviceRow>
                        ))}
                        <div className="sm:pl-[76px]">
                            <button type="button" onClick={controls.addIptvSerial} className="text-sm font-semibold text-blue-700 hover:underline dark:text-blue-400">+ Add another STB</button>
                        </div>

                        {controls.setPhoneType && (
                            <DeviceRow label="Phone">
                                <Input value={state.phoneSerialNumber || ''} onChange={(e) => controls.setPhoneSerialNumber?.(e.target.value.toUpperCase())}
                                    placeholder="Phone serial (optional)" aria-label="Phone serial" className={inputCls} />
                                <Segmented label="Phone" value={state.phoneType || 'NEW'} onChange={(v) => controls.setPhoneType?.(v)} options={[['NEW', 'New'], ['EXISTING', 'Re-use']]} />
                            </DeviceRow>
                        )}

                        {/* Old devices collected from the customer: they go on the Collected CPE Handing Over Form */}
                        <div className="rounded border border-slate-200 dark:border-slate-700">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-900">
                                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">Taken back from the customer</span>
                                <div className="flex gap-1">
                                    {(['ONT', 'STB', 'PHONE'] as const).map((t) => (
                                        <button key={t} type="button" onClick={() => controls.addCollectedCpeWithType(t)}
                                            className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
                                            + {t === 'PHONE' ? 'Phone' : t}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            {state.collectedCpes.length === 0 ? (
                                <p className="px-2.5 py-2 text-sm text-slate-700 dark:text-slate-300">None. Add the old device if one was replaced or taken back on an upgrade.</p>
                            ) : (
                                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                                    {state.collectedCpes.map((cpe, idx) => (
                                        <div key={idx} className="grid gap-1.5 px-2.5 py-2 sm:grid-cols-[110px_minmax(0,1fr)_110px_32px] sm:items-start">
                                            <select value={cpe.deviceType} onChange={(e) => controls.updateCollectedCpeRow(idx, 'deviceType', e.target.value)} aria-label="Device type"
                                                className="h-8 rounded border border-slate-300 bg-white px-1.5 text-sm dark:border-slate-700 dark:bg-slate-900">
                                                <option value="ONT">ONT (Router)</option>
                                                <option value="STB">STB (Set-Top)</option>
                                                <option value="PHONE">Phone (Landline)</option>
                                            </select>
                                            <div className="space-y-1">
                                                <Input placeholder={cpe.serialUnreadable ? "NOT CLEAR (serial cannot be read)" : "Old device serial"} value={cpe.serialUnreadable ? "" : cpe.serialNumber}
                                                    disabled={!!cpe.serialUnreadable} onChange={(e) => controls.updateCollectedCpeRow(idx, 'serialNumber', e.target.value.toUpperCase())}
                                                    aria-label="Old device serial" className="h-8 text-sm font-mono uppercase bg-white dark:bg-slate-900" />
                                                {/* Collected CPE Handing Over Form: model, a serial that cannot be read (NOT CLEAR), and the PSTN number if it differs */}
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <Input placeholder="Model (e.g. TP LINK)" value={cpe.model ?? ""} onChange={(e) => controls.updateCollectedCpeRow(idx, 'model', e.target.value.toUpperCase())} aria-label="Model" className="h-7 w-32 text-xs bg-white dark:bg-slate-900" />
                                                    <Input placeholder="PSTN no. (if different)" value={cpe.pstnNumber ?? ""} onChange={(e) => controls.updateCollectedCpeRow(idx, 'pstnNumber', e.target.value)} aria-label="PSTN number" className="h-7 w-36 text-xs bg-white dark:bg-slate-900" />
                                                    <label className="flex items-center gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200">
                                                        <input type="checkbox" checked={!!cpe.serialUnreadable} onChange={(e) => controls.updateCollectedCpeRow(idx, 'serialUnreadable', e.target.checked)} />
                                                        Serial not readable
                                                    </label>
                                                </div>
                                            </div>
                                            <select value={cpe.condition} onChange={(e) => controls.updateCollectedCpeRow(idx, 'condition', e.target.value)} aria-label="Condition"
                                                className="h-8 rounded border border-slate-300 bg-white px-1.5 text-sm dark:border-slate-700 dark:bg-slate-900">
                                                <option value="FAULTY">Faulty</option>
                                                <option value="WORKING">Working</option>
                                            </select>
                                            <button type="button" onClick={() => controls.removeCollectedCpeRow(idx)} aria-label="Remove this device" className="inline-flex h-8 w-8 items-center justify-center rounded text-slate-600 hover:bg-red-50 hover:text-red-700">
                                                <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                </Section>

                <Section title="Material used" aside={
                    <div className="flex flex-wrap items-center gap-1.5">
                        <Segmented label="Material view" value={matrixMode ? 'MATRIX' : 'TABLE'} onChange={(v) => controls.setMaterialViewMode?.(v)}
                            options={[['MATRIX', 'Standard list'], ['TABLE', 'Custom rows']]} />
                        <button type="button" onClick={controls.handleMaterialSync} disabled={controls.materialSyncing}
                            title="Read the material entered in i-Shamp now: fills F1 and the other items. G1 and wastage are typed by hand."
                            className="inline-flex h-7 items-center gap-1 rounded border border-emerald-700 bg-emerald-700 px-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-60">
                            <RefreshCw className={`h-3 w-3 ${controls.materialSyncing ? 'animate-spin' : ''}`} />
                            {controls.materialSyncing ? 'Reading i-Shamp...' : 'Material sync'}
                        </button>
                        <button type="button" onClick={controls.handlePortalImport} title="Fill the quantities from what the SLT portal reported"
                            className="inline-flex h-7 items-center gap-1 rounded border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
                            <Import className="h-3 w-3" />Fill from portal
                        </button>
                        {!matrixMode && (
                            <>
                                <button type="button" onClick={controls.addErectedPoleRow} className="h-7 rounded border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">+ Pole</button>
                                <button type="button" onClick={controls.addExtendedRow} className="h-7 rounded border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">+ Material row</button>
                            </>
                        )}
                    </div>
                }>
                    <div className="space-y-2">
                        <PortalCompareTable lines={controls.portalLines ?? []} saved={controls.enteredMaterial ?? []} />
                        <label className="block text-xs font-semibold text-slate-800 dark:text-slate-200">
                            Reason for difference from i-Shamp (required only when your quantities differ)
                            <input type="text" maxLength={500} value={controls.deviationReason ?? ""} onChange={(e) => controls.setDeviationReason?.(e.target.value)}
                                className="mt-1 h-8 w-full rounded border border-slate-300 bg-white px-2 text-sm font-normal text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" />
                        </label>
                        {matrixMode ? (
                            <SODMaterialMatrixGrid
                                isExisting={controls.isMatrixExisting}
                                onToggleExisting={controls.setMatrixExisting}
                                matrixValues={state.matrixValues ?? {}}
                                poleNumber={state.erectedPoles?.length && state.erectedPoles.every((p) => p.poleNumber) ? state.erectedPoles[0].poleNumber : ""}
                                poleEntry={
                                    <div className="space-y-1.5">
                                        {(state.erectedPoles ?? []).map((pole, i) => (
                                            <div key={i} className="flex items-center gap-1.5">
                                                <span className="w-20 text-xs font-semibold text-slate-800 dark:text-slate-200">Pole {i + 1}</span>
                                                <PoleTagInput value={pole.poleNumber} makers={controls.poleManufacturers ?? []}
                                                    onChange={(tag) => controls.updateErectedPoleRow(i, 'poleNumber', tag)} />
                                                <label className="flex items-center gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200">
                                                    <input type="checkbox" className="h-4 w-4 accent-blue-700" checked={isPoleConcreted(pole.poleType)}
                                                        onChange={(e) => controls.updateErectedPoleRow(i, 'poleType', withPoleConcrete(pole.poleType, e.target.checked))} />
                                                    Concreted
                                                </label>
                                                {i > 0 && <button type="button" onClick={() => controls.removeErectedPoleRow(i)} aria-label="Remove this pole" className="rounded px-1.5 text-slate-600 hover:text-red-700">✕</button>}
                                            </div>
                                        ))}
                                        <div className="flex items-center gap-2">
                                            <button type="button" onClick={controls.addErectedPoleRow} className="h-7 rounded border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">+ Pole</button>
                                            <span className="text-xs text-slate-800 dark:text-slate-200">{(state.erectedPoles ?? []).filter((p) => isPoleConcreted(p.poleType)).length} of {(state.erectedPoles ?? []).length} pole(s) concreted</span>
                                        </div>
                                    </div>
                                }
                                onUpdateMatrixValue={(key: string, val: string) => controls.updateMatrixValue?.(key, val)}
                                onReset={controls.resetMatrix}
                                materialSource={materialSource}
                                dropWireDistance={orderData?.dropWireDistance}
                                stockByCode={stockByCode}
                                contractorSelected={!!state.selectedContractorId}
                                sltByCode={sltByCode}
                                sltReceivedAt={materialContext?.sltReceivedAt ?? null}
                                sltLoaded={materialContextLoaded}
                                assumedOpening={materialContext?.assumedOpening ?? false}
                            />
                        ) : (
                            /* Custom rows: any item from the list, with drop wire F1 / G1, wastage and serial */
                            <>
                                {/* Erected Poles Grid - Inside Material Usage Section */}
                                {state.erectedPoles && state.erectedPoles.length > 0 && (
                                    <div className="bg-slate-50 dark:bg-slate-900/50 p-1.5 rounded border border-slate-200 dark:border-slate-800 space-y-1">
                                        <div className="flex items-center justify-between">
                                            <label className="text-[9px] font-extrabold text-emerald-700 dark:text-emerald-400 uppercase">
                                                Erected Poles Record
                                            </label>
                                            <Button 
                                                type="button" 
                                                variant="outline" 
                                                size="sm" 
                                                className="h-5 text-[9px] font-bold text-emerald-700 border-emerald-300 hover:bg-emerald-50 px-1.5"
                                                onClick={controls.addErectedPoleRow}
                                            >
                                                + Add Pole
                                            </Button>
                                        </div>

                                        <div className="space-y-1">
                                            {state.erectedPoles.map((pole, pIdx) => {
                                                const { sizeType, isSltProvided, isConcretePoured } = parsePoleType(pole.poleType);
                                                return (
                                                    <div key={pIdx} className="flex flex-col sm:flex-row gap-1 items-start sm:items-center bg-white dark:bg-slate-900 p-1 rounded border border-slate-200 dark:border-slate-800 w-full">
                                                        <div className="w-full sm:w-[130px]">
                                                            <Select
                                                                value={sizeType}
                                                                onValueChange={(val) => controls.updateErectedPoleRow(pIdx, 'poleType', serializePoleType(val, isSltProvided, isConcretePoured))}
                                                            >
                                                                <SelectTrigger className="h-6 text-[10px] bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800">
                                                                    <SelectValue placeholder="Select Pole" />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    <SelectItem value="PLC-5_6-CE" className="text-xs">5.6m Concrete</SelectItem>
                                                                    <SelectItem value="PLC-6_7-CE" className="text-xs">6.7m Concrete</SelectItem>
                                                                    <SelectItem value="PLC-8" className="text-xs">8.0m Concrete</SelectItem>
                                                                    <SelectItem value="PLC-GI" className="text-xs">GI Pole</SelectItem>
                                                                </SelectContent>
                                                            </Select>
                                                        </div>
                                                        <div className="w-full sm:flex-1">
                                                            <PoleTagInput value={pole.poleNumber} makers={controls.poleManufacturers ?? []}
                                                                onChange={(tag) => controls.updateErectedPoleRow(pIdx, 'poleNumber', tag)} />
                                                        </div>
                                                        <div className="flex items-center gap-2 pl-1 sm:pl-0">
                                                            <label className="flex items-center gap-1 cursor-pointer select-none">
                                                                <Checkbox
                                                                    checked={isSltProvided}
                                                                    onCheckedChange={(checked) => controls.updateErectedPoleRow(pIdx, 'poleType', serializePoleType(sizeType, !!checked, isConcretePoured))}
                                                                    className="w-3 h-3"
                                                                />
                                                                <span className="text-[9px] font-bold uppercase text-slate-500">SLT</span>
                                                            </label>
                                                            <label className="flex items-center gap-1 cursor-pointer select-none">
                                                                <Checkbox
                                                                    checked={isConcretePoured}
                                                                    onCheckedChange={(checked) => controls.updateErectedPoleRow(pIdx, 'poleType', serializePoleType(sizeType, isSltProvided, !!checked))}
                                                                    className="w-3 h-3"
                                                                />
                                                                <span className="text-[9px] font-bold uppercase text-slate-500">Concrete</span>
                                                            </label>
                                                        </div>
                                                        <Button
                                                            type="button"
                                                            variant="ghost"
                                                            size="icon"
                                                            onClick={() => controls.removeErectedPoleRow(pIdx)}
                                                            className="h-6 w-6 text-slate-400 hover:text-red-500 rounded"
                                                        >
                                                            <Trash2 className="w-3 h-3" />
                                                        </Button>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )}

                    <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                            <thead>
                                <tr className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700 text-[9px] uppercase font-bold tracking-wider">
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700 w-8 text-center">#</th>
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700">Material Item</th>
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700 w-16 text-right">Used Qty</th>
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700 w-24 text-right bg-blue-50/50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300">Drop Wire F1 (m)</th>
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700 w-24 text-right bg-amber-50/50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300">Drop Wire G1 (m)</th>
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700 w-20 text-right">Wastage Qty</th>
                                    <th className="p-1.5 border-r border-slate-200 dark:border-slate-700">Serial Number</th>
                                    <th className="p-1.5 w-16 text-center">Existing</th>
                                    <th className="p-1.5 w-8 text-center">Del</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 font-mono text-xs">
                                {state.extendedMaterialRows.map((row, rIdx) => {
                                    const baseRowIndex = 10 + rIdx;
                                    const selectedItem = filteredItems.find(i => i.id === row.itemId);
                                    const itemCodeLower = (selectedItem?.code || '').toLowerCase();
                                    const itemNameLower = (selectedItem?.name || '').toLowerCase();
                                    const itemCommonLower = (selectedItem?.commonName || '').toLowerCase();

                                    const isDW = Boolean(selectedItem && (
                                        selectedItem.code === 'OSPFTA003' || 
                                        selectedItem.code === 'OSP-HC-CBL-DW' || 
                                        (
                                            (itemNameLower.includes('drop wire') || itemNameLower.includes('drop cable') || itemCommonLower.includes('drop wire')) &&
                                            !itemNameLower.includes('retainer') &&
                                            !itemNameLower.includes('clamp') &&
                                            !itemCodeLower.includes('retner')
                                        )
                                    ));

                                    const isRowPopulated = Boolean(
                                        (row.usedQty && parseFloat(row.usedQty) > 0) ||
                                        (row.f1Qty && parseFloat(row.f1Qty) > 0) ||
                                        (row.g1Qty && parseFloat(row.g1Qty) > 0) ||
                                        (row.wastageQty && parseFloat(row.wastageQty) > 0) ||
                                        (row.serialNumber && row.serialNumber.trim() !== '')
                                    );

                                    return (
                                        <tr 
                                            key={rIdx} 
                                            className={cn(
                                                "transition-colors duration-150",
                                                isRowPopulated 
                                                    ? "bg-emerald-50/80 dark:bg-emerald-950/40 border-l-4 border-l-emerald-500" 
                                                    : "hover:bg-blue-50/30 dark:hover:bg-blue-950/20"
                                            )}
                                        >
                                            <td className="p-1 text-center font-bold">
                                                <span className={cn(
                                                    "inline-flex items-center justify-center min-w-[22px] h-5 px-1 rounded text-[11px] font-bold font-mono transition-all",
                                                    isRowPopulated
                                                        ? "bg-emerald-600 text-white shadow-sm"
                                                        : "text-slate-400"
                                                )}>
                                                    {rIdx + 1}
                                                </span>
                                            </td>
                                            <td className="p-1 border-r border-slate-200 dark:border-slate-800">
                                                <select
                                                    value={row.itemId}
                                                    onChange={e => controls.updateExtendedRow(rIdx, 'itemId', e.target.value)}
                                                    className={cn(
                                                        "w-full h-7 px-1.5 border rounded font-sans text-xs focus:ring-1 focus:ring-blue-500 font-medium transition-colors",
                                                        isRowPopulated 
                                                            ? "bg-emerald-50/90 border-emerald-300 dark:bg-emerald-950/60 dark:border-emerald-800 font-semibold text-emerald-950 dark:text-emerald-100" 
                                                            : "bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800"
                                                    )}
                                                    data-sheet-row={baseRowIndex}
                                                    data-sheet-col={1}
                                                    onKeyDown={(e) => handleGridKeyDown(e, baseRowIndex, 1)}
                                                >
                                                    <option value="">Select Item...</option>
                                                    {(() => {
                                                        const grouped = filteredItems.reduce<Record<string, InventoryItem[]>>((acc, item) => {
                                                            const cat = item.category || 'OTHERS';
                                                            if (!acc[cat]) acc[cat] = [];
                                                            acc[cat].push(item);
                                                            return acc;
                                                        }, {});
                                                        const catOrder = MATERIAL_CATEGORY_ORDER;
                                                        const sortedCats = Object.keys(grouped).sort((a, b) => {
                                                            const ai = catOrder.indexOf(a);
                                                            const bi = catOrder.indexOf(b);
                                                            return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
                                                        });
                                                        return sortedCats.map(cat => (
                                                            <optgroup key={cat} label={`── ${cat} ──`}>
                                                                {grouped[cat].map(item => (
                                                                    <option key={item.id} value={item.id}>
                                                                        {item.code} - {item.name}
                                                                    </option>
                                                                ))}
                                                            </optgroup>
                                                        ));
                                                    })()}
                                                </select>
                                            </td>
                                            {/* Used Qty: Editable for normal items, Auto-Calculated/Disabled for Drop Wire */}
                                            <td className="p-1 border-r border-slate-200 dark:border-slate-800">
                                                <Input
                                                    type="number"
                                                    disabled={isDW}
                                                    value={isDW ? ((parseFloat(row.f1Qty || '0') + parseFloat(row.g1Qty || '0')) || '') : row.usedQty}
                                                    onChange={e => !isDW && controls.updateExtendedRow(rIdx, 'usedQty', e.target.value)}
                                                    placeholder={isDW ? "N/A" : "0"}
                                                    className={cn(
                                                        "h-7 text-xs text-right font-mono transition-colors",
                                                        isDW
                                                            ? "bg-slate-100 dark:bg-slate-950 text-slate-400 opacity-60 cursor-not-allowed font-bold"
                                                            : (isRowPopulated && row.usedQty && parseFloat(row.usedQty) > 0
                                                                ? "bg-emerald-100/80 border-emerald-400 dark:bg-emerald-900/60 dark:border-emerald-700 text-emerald-900 dark:text-emerald-100 font-bold shadow-xs"
                                                                : "bg-white dark:bg-slate-900")
                                                    )}
                                                    data-sheet-row={baseRowIndex}
                                                    data-sheet-col={2}
                                                    onKeyDown={(e) => handleGridKeyDown(e, baseRowIndex, 2)}
                                                />
                                            </td>
                                            {/* Drop Wire F1 (Auto Sync): ONLY enabled for Drop Wire items */}
                                            <td className="p-1 border-r border-slate-200 dark:border-slate-800 bg-blue-50/30 dark:bg-blue-950/20">
                                                {isDW ? (
                                                    <Input
                                                        type="number"
                                                        value={row.f1Qty}
                                                        onChange={e => controls.updateExtendedRow(rIdx, 'f1Qty', e.target.value)}
                                                        placeholder="0"
                                                        className={cn(
                                                            "h-7 text-xs text-right font-mono transition-colors",
                                                            row.f1Qty && parseFloat(row.f1Qty) > 0
                                                                ? "bg-blue-100/80 border-blue-400 dark:bg-blue-900/60 dark:border-blue-700 text-blue-900 dark:text-blue-100 font-bold shadow-xs"
                                                                : "bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 font-bold"
                                                        )}
                                                        data-sheet-row={baseRowIndex}
                                                        data-sheet-col={3}
                                                        onKeyDown={(e) => handleGridKeyDown(e, baseRowIndex, 3)}
                                                    />
                                                ) : (
                                                    <div className="h-7 flex items-center justify-center text-slate-300 text-[10px] font-mono select-none">-</div>
                                                )}
                                            </td>
                                            {/* Drop Wire G1 (Manual Contractor): ONLY enabled for Drop Wire items */}
                                            <td className="p-1 border-r border-slate-200 dark:border-slate-800 bg-amber-50/30 dark:bg-amber-950/20">
                                                {isDW ? (
                                                    <Input
                                                        type="number"
                                                        value={row.g1Qty}
                                                        onChange={e => controls.updateExtendedRow(rIdx, 'g1Qty', e.target.value)}
                                                        placeholder="0"
                                                        className={cn(
                                                            "h-7 text-xs text-right font-mono transition-colors",
                                                            row.g1Qty && parseFloat(row.g1Qty) > 0
                                                                ? "bg-amber-100/80 border-amber-400 dark:bg-amber-900/60 dark:border-amber-700 text-amber-900 dark:text-amber-100 font-bold shadow-xs"
                                                                : "bg-white dark:bg-slate-900 text-amber-600 dark:text-amber-400 font-bold"
                                                        )}
                                                        data-sheet-row={baseRowIndex}
                                                        data-sheet-col={4}
                                                        onKeyDown={(e) => handleGridKeyDown(e, baseRowIndex, 4)}
                                                    />
                                                ) : (
                                                    <div className="h-7 flex items-center justify-center text-slate-300 text-[10px] font-mono select-none">-</div>
                                                )}
                                            </td>
                                            {/* Wastage Qty */}
                                            <td className="p-1 border-r border-slate-200 dark:border-slate-800">
                                                <Input
                                                    type="number"
                                                    value={row.wastageQty}
                                                    onChange={e => controls.updateExtendedRow(rIdx, 'wastageQty', e.target.value)}
                                                    placeholder="0"
                                                    className={cn(
                                                        "h-7 text-xs text-right font-mono transition-colors",
                                                        isRowPopulated && row.wastageQty && parseFloat(row.wastageQty) > 0
                                                            ? "bg-amber-100/80 border-amber-400 text-amber-900 font-bold shadow-xs"
                                                            : "bg-white dark:bg-slate-900 text-amber-600"
                                                    )}
                                                    data-sheet-row={baseRowIndex}
                                                    data-sheet-col={5}
                                                    onKeyDown={(e) => handleGridKeyDown(e, baseRowIndex, 5)}
                                                />
                                            </td>
                                            {/* Serial Number */}
                                            <td className="p-1 border-r border-slate-200 dark:border-slate-800">
                                                <Input
                                                    value={row.serialNumber}
                                                    onChange={e => controls.updateExtendedRow(rIdx, 'serialNumber', e.target.value.toUpperCase())}
                                                    placeholder="Serial No..."
                                                    className={cn(
                                                        "h-7 text-xs font-mono uppercase transition-colors",
                                                        isRowPopulated && row.serialNumber && row.serialNumber.trim() !== ''
                                                            ? "bg-emerald-100/80 border-emerald-400 dark:bg-emerald-900/60 dark:border-emerald-700 text-emerald-900 dark:text-emerald-100 font-bold shadow-xs"
                                                            : "bg-white dark:bg-slate-900"
                                                    )}
                                                    data-sheet-row={baseRowIndex}
                                                    data-sheet-col={6}
                                                    onKeyDown={(e) => handleGridKeyDown(e, baseRowIndex, 6)}
                                                />
                                            </td>
                                            <td className="p-1 text-center">
                                                <input type="checkbox" aria-label="Existing material" className="h-4 w-4 accent-blue-700"
                                                    checked={!!(row.existing?.usedQty || row.existing?.f1Qty || row.existing?.g1Qty)}
                                                    onChange={(e) => controls.setRowExisting?.(rIdx, e.target.checked)} />
                                            </td>
                                            <td className="p-1 text-center">
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon"
                                                    onClick={() => controls.removeExtendedRow(rIdx)}
                                                    className="h-6 w-6 text-rose-500 hover:bg-rose-50 rounded"
                                                >
                                                    <Trash2 className="w-3.5 h-3.5" />
                                                </Button>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                            </>
                        )}
                    </div>
                </Section>
            </div>

            {/* Footer: what will be saved, the notes and the Complete button, always in view */}
            <div className="shrink-0 border-t border-slate-200 bg-white px-4 py-2.5 dark:border-slate-700 dark:bg-slate-950 z-20">
                <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-800 dark:text-slate-200" aria-live="polite">
                    <span>{serialCount} serial{serialCount === 1 ? '' : 's'}</span>
                    <span>{itemCount} material item{itemCount === 1 ? '' : 's'}</span>
                    <span>Drop wire {dropWire} m</span>
                    {state.collectedCpes.length > 0 && <span>{state.collectedCpes.length} taken back</span>}
                    {needsContractor && <span className="font-semibold text-red-700 dark:text-red-400">Choose the contractor who did the work</span>}
                    {matrixMode && matrix.poleNumberMissing && <span className="font-semibold text-red-700 dark:text-red-400">Enter the pole number</span>}
                </div>
                <div className="flex items-center gap-2">
                    <Textarea value={state.comment} onChange={(e) => controls.setComment(e.target.value)} placeholder="Notes (optional)" aria-label="Completion notes"
                        className="h-9 min-h-[36px] flex-1 py-1.5 text-sm bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700" />
                    <Button variant="outline" onClick={onClose} className="h-9 px-3 text-sm font-semibold">Cancel</Button>
                    <Button onClick={controls.confirm} className="h-9 bg-blue-700 px-5 text-sm font-semibold text-white hover:bg-blue-800">
                        <CheckCircle2 className="mr-1.5 h-4 w-4" />
                        {orderData?.sltsStatus === 'COMPLETED' ? 'Update order' : 'Complete order'}
                    </Button>
                </div>
            </div>
        </div>
    );
}

/** A plain section of the completion form: a heading in sentence case, optional controls on the right. */
function Section({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
    return (
        <section className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
                {aside}
            </div>
            {children}
        </section>
    );
}

/** One device line: the device name, its serial field and the new / existing choice. */
function DeviceRow({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="grid items-start gap-1.5 sm:grid-cols-[64px_minmax(0,1fr)_auto] sm:gap-3">
            <span className="pt-1.5 text-sm font-semibold text-slate-800 dark:text-slate-200">{label}</span>
            {children}
        </div>
    );
}

/** A small two-way switch; the chosen option is dark, the other plain. */
function Segmented<T extends string>({ label, value, onChange, options }: { label: string; value: T; onChange: (v: T) => void; options: ReadonlyArray<readonly [T, string]> }) {
    return (
        <div className="inline-flex h-8 shrink-0 rounded border border-slate-300 text-xs dark:border-slate-700" role="group" aria-label={label}>
            {options.map(([v, text], i) => (
                <button key={v} type="button" onClick={() => onChange(v)} aria-pressed={value === v}
                    className={cn("px-2.5 font-semibold", i > 0 && "border-l border-slate-300 dark:border-slate-700", i === 0 && "rounded-l", i === options.length - 1 && "rounded-r",
                        value === v ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900" : "bg-white text-slate-800 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-200")}>
                    {text}
                </button>
            ))}
        </div>
    );
}
