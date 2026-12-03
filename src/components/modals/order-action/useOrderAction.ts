"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import { OrderActionData, MaterialUsageRow, InventoryItem, OrderCompletionData } from "@/types/service-order/order-action.types";
import { formatMaterialUsage } from "./utils";
import { 
    SOD_STANDARD_MATRIX_CONFIG, 
    SODMatrixItemConfig,
    WASTAGE_KEY_SUFFIX,
    wastageKeyFor,
    matrixItemAllowsWastage
} from "@/config/sod-matrix-config";
import { portalLinesToMatrix } from "@/lib/portal-material";
import { compareMaterial } from '@/lib/portal-material-deviation';
import type { PortalCompareLine } from './PortalCompareTable';
import { isCompletePoleTag, withPoleConcrete, type PoleManufacturer } from '@/lib/pole-tag';

interface BridgeMaterialDetail {
    ITEM?: string;
    TYPE?: string;
    NAME?: string;
    CODE?: string;
    QTY?: number | string;
    SERIAL?: string;
}

export function useOrderAction(
    isOpen: boolean,
    orderData: OrderActionData | undefined,
    items: InventoryItem[],
    materialSource: string,
    onConfirm: (data: OrderCompletionData) => void
) {
    const [date, setDate] = useState<Date | undefined>(undefined);
    const [comment, setComment] = useState("");
    const [deviationReason, setDeviationReason] = useState("");
    const [poleManufacturers, setPoleManufacturers] = useState<PoleManufacturer[]>([]);
    useEffect(() => {
        fetch('/api/service-orders/pole-manufacturers')
            .then(res => res.ok ? res.json() : null)
            .then(json => setPoleManufacturers(json?.data ?? []))
            .catch(() => { /* the form says that no pole manufacturer is set up */ });
    }, []);
    // The order's i-Shamp lines, to compare what is typed with what the portal holds
    const [portalLines, setPortalLines] = useState<PortalCompareLine[]>([]);
    // The stored read of this order, kept to fill an empty form with it once
    const [storedPortal, setStoredPortal] = useState<{ orderId: string; items: PortalCompareLine[]; savedBefore: boolean } | null>(null);
    useEffect(() => {
        setPortalLines([]);
        setStoredPortal(null);
        if (!orderData?.id) return;
        let current = true;
        fetch(`/api/service-orders/portal-materials?orderId=${orderData.id}`)
            .then(res => res.ok ? res.json() : null)
            .then(json => {
                if (!current) return;
                setPortalLines(json?.data?.items ?? []);
                setStoredPortal({ orderId: orderData.id, items: json?.data?.items ?? [], savedBefore: !!json?.data?.lastSave || !!json?.data?.existing?.length });
                const kept: Array<{ itemId: string; quantity: number; usageType: string }> = json?.data?.existing ?? [];
                if (kept.length === 0) return;
                setExtendedMaterialRows(prev => kept.reduce((rows, k) => {
                    const field = k.usageType === 'EXISTING_F1' ? 'f1Qty' : k.usageType === 'EXISTING_G1' ? 'g1Qty' : 'usedQty';
                    const row = rows.find(r => r.itemId === k.itemId) ?? { itemId: k.itemId, usedQty: '', wastageQty: '', f1Qty: '', g1Qty: '', serialNumber: '' };
                    const next = { ...row, [field]: String(k.quantity), existing: { ...row.existing, [field]: true } };
                    return [...rows.filter(r => r.itemId !== k.itemId), next];
                }, prev));
                // the standard list shows its own copy of the quantities
                setMatrixValues(prev => kept.reduce((values, k) => {
                    const cfg = SOD_STANDARD_MATRIX_CONFIG.find(c => {
                        const type = c.usageType === 'USED_F1' ? 'EXISTING_F1' : c.usageType === 'USED_G1' ? 'EXISTING_G1' : c.usageType === 'USED' ? 'EXISTING' : '';
                        return type === k.usageType && (c.companyCode === (k as { code?: string }).code || c.sltCode === (k as { code?: string }).code);
                    });
                    return cfg ? { ...values, [cfg.key]: String(k.quantity) } : values;
                }, prev));
            })
            .catch(() => { /* no comparison without the stored list; the server still checks on save */ });
        return () => { current = false; };
    }, [orderData?.id]);
    const [reason, setReason] = useState("");
    const [customReason, setCustomReason] = useState("");
    const [ontType, setOntType] = useState<'NEW' | 'EXISTING'>('NEW');
    const [ontSerialNumber, setOntSerialNumber] = useState("");
    const [stbType, setStbType] = useState<'NEW' | 'EXISTING'>('NEW');
    const [stbTypes, setStbTypes] = useState<Array<'NEW' | 'EXISTING'>>([]);
    const [iptvSerials, setIptvSerials] = useState<string[]>([]);
    const [phoneType, setPhoneType] = useState<'NEW' | 'EXISTING'>('NEW');
    const [phoneSerialNumber, setPhoneSerialNumber] = useState("");
    const [dpDetails, setDpDetails] = useState("");
    const [erectedPoles, setErectedPoles] = useState<Array<{ poleType: string; poleNumber: string; }>>([]);
    const [materialStatus, setMaterialStatus] = useState<string>("PENDING");
    const [selectedContractorId, setSelectedContractorId] = useState("");
    const [selectedTeamId, setSelectedTeamId] = useState("");
    const [opmcPatStatus, setOpmcPatStatus] = useState<string>("PENDING");
    const [sltsPatStatus, setSltsPatStatus] = useState<string>("PENDING");
    const [hoPatStatus, setHoPatStatus] = useState<string>("PENDING");
    const [completionMode, setCompletionMode] = useState<'ONLINE' | 'OFFLINE'>('ONLINE');
    const [assignmentType, setAssignmentType] = useState<'CONTRACTOR' | 'DIRECT_TEAM'>('CONTRACTOR');
    const [directTeamName, setDirectTeamName] = useState("");
    const [extendedMaterialRows, setExtendedMaterialRows] = useState<MaterialUsageRow[]>([]);
    const [materialViewMode, setMaterialViewMode] = useState<'MATRIX' | 'TABLE'>('MATRIX');
    const [matrixValues, setMatrixValues] = useState<Record<string, string>>({});
    const [matrixPoleNumber, setMatrixPoleNumber] = useState<string>("");
    const [activeTab, setActiveTab] = useState<'details' | 'materials' | 'cpe' | 'finish'>('details');
    const [wiredOnly, setWiredOnly] = useState(false);
    const [stbShortage, setStbShortage] = useState(false);
    const [ontShortage, setOntShortage] = useState(false);
    const [delayReasons, setDelayReasons] = useState({
        ontShortage: false, stbShortage: false, nokia: false, system: false, opmc: false, cxDelay: false, sameDay: false, polePending: false
    });
    const [collectedCpes, setCollectedCpes] = useState<Array<{ deviceType: string; serialNumber: string; condition: string; model?: string | null; pstnNumber?: string | null; serialUnreadable?: boolean }>>([]);

    const [prevOrderId, setPrevOrderId] = useState<string | null>(null);
    // Track which orderId has already had portal auto-fetch performed
    const portalFetchedRef = useRef<string | null>(null);

    // Reset and Initial Sync - only runs when orderId changes, NOT dependent on items
    useEffect(() => {
        if (!isOpen) {
            setPrevOrderId(null);
            portalFetchedRef.current = null; // Reset portal fetch guard on modal close
            return;
        }
        if (!orderData || orderData.id === prevOrderId) return;

        setPrevOrderId(orderData.id);
        setDeviationReason("");
        
        // Basic fields
        setDate(orderData.completedDate ? new Date(orderData.completedDate) : undefined);
        setDpDetails(orderData.dpDetails || orderData.dp || "");
        setErectedPoles(orderData.erectedPoles || []);
        setOntSerialNumber(orderData.ontSerialNumber || "");
        setOpmcPatStatus(orderData.opmcPatStatus || "PENDING");
        setSltsPatStatus(orderData.sltsPatStatus || "PENDING");
        setHoPatStatus(orderData.hoPatStatus || "PENDING");
        
        // Assignment
        if (orderData.directTeam) {
            setAssignmentType('DIRECT_TEAM');
            setDirectTeamName(orderData.directTeam);
        } else {
            setAssignmentType('CONTRACTOR');
            setSelectedContractorId(orderData.contractorId || "");
            setSelectedTeamId(orderData.teamId || "");
        }

        // Complex state mapping for materials
        const rows: MaterialUsageRow[] = [];
        if (orderData.materialUsage) {
            orderData.materialUsage.forEach(m => {
                const targetItemId = m.itemId || (m as { item?: { id?: string } }).item?.id || "";
                if (!targetItemId) return;
                const qtyStr = String(m.quantity);
                const existing = rows.find(r => r.itemId === targetItemId);
                const isUsedType = ['USED', 'PORTAL_SYNC'].includes(m.usageType);
                if (existing) {
                    if (isUsedType) existing.usedQty = qtyStr;
                    else if (m.usageType === 'USED_F1') existing.f1Qty = qtyStr;
                    else if (m.usageType === 'USED_G1') existing.g1Qty = qtyStr;
                    else if (m.usageType === 'WASTAGE') { existing.wastageQty = qtyStr; existing.wastageReason = m.comment || ""; }
                    if (m.serialNumber && !existing.serialNumber) existing.serialNumber = m.serialNumber;
                } else {
                    rows.push({
                        itemId: targetItemId,
                        usedQty: isUsedType ? qtyStr : "",
                        f1Qty: m.usageType === 'USED_F1' ? qtyStr : "",
                        g1Qty: m.usageType === 'USED_G1' ? qtyStr : "",
                        wastageQty: m.usageType === 'WASTAGE' ? qtyStr : "",
                        wastageReason: m.usageType === 'WASTAGE' ? (m.comment || "") : "",
                        serialNumber: m.serialNumber || ""
                    });
                }
            });
        }

        // Group OSP_FTTH items by commonName (Category Group Name) for clean, non-duplicated representation
        const groupedMap = new Map<string, InventoryItem>();
        const effectiveSource = (orderData?.materialSource || materialSource) === 'SLT' ? 'SLT' : 'SLTS';
        items.forEach(item => {
            if (!item.isOspFtth) return;
            const groupName = item.commonName || item.name;
            if (!groupedMap.has(groupName)) {
                const groupItems = items.filter(i => (i.commonName || i.name) === groupName);
                const bestItem = groupItems.find(i => i.type === effectiveSource) || groupItems[0];
                groupedMap.set(groupName, bestItem);
            }
        });

        // AUTO-ADD 1 row per Category Group if missing
        groupedMap.forEach((bestItem, groupName) => {
            const hasExistingForGroup = rows.some(r => {
                const rowItem = items.find(i => i.id === r.itemId);
                return (rowItem?.commonName || rowItem?.name) === groupName;
            });

            if (!hasExistingForGroup) {
                const usedQty = "";
                let f1Qty = "";
                const lowerGroup = groupName.toLowerCase();
                if ((lowerGroup.includes("drop wire") || lowerGroup.includes("drop cable")) && orderData.dropWireDistance) {
                    f1Qty = String(orderData.dropWireDistance);
                }
                rows.push({
                    itemId: bestItem.id,
                    usedQty,
                    f1Qty,
                    g1Qty: "",
                    wastageQty: "",
                    wastageReason: "",
                    serialNumber: ""
                });
            }
        });
        
        // Sort rows strictly matching the configured items order (categoryOrder / itemSortOrder)
        rows.sort((a, b) => {
            const idxA = items.findIndex(i => i.id === a.itemId);
            const idxB = items.findIndex(i => i.id === b.itemId);
            if (idxA !== -1 && idxB !== -1) return idxA - idxB;
            if (idxA !== -1) return -1;
            if (idxB !== -1) return 1;
            return 0;
        });

        // Initialize 25-Column Google Sheet Matrix Values
        const initialMatrix: Record<string, string> = {};
        SOD_STANDARD_MATRIX_CONFIG.forEach(cfg => {
            if (orderData.materialUsage && orderData.materialUsage.length > 0) {
                const match = orderData.materialUsage.find(m => {
                    const mItem = (m as { item?: { code?: string; name?: string; commonName?: string } }).item;
                    const code = (mItem?.code || '').toUpperCase();
                    const name = (mItem?.name || '').toUpperCase();
                    const common = (mItem?.commonName || '').toUpperCase();
                    const cfgAliases = cfg.aliases || [];
                    const matchesCode = code === cfg.companyCode.toUpperCase() || code === cfg.sltCode.toUpperCase() ||
                                        cfgAliases.some((a: string) => code === a.toUpperCase() || name.includes(a.toUpperCase()) || common.includes(a.toUpperCase()));
                    return matchesCode && m.usageType === cfg.usageType;
                });
                if (match && match.quantity != null) {
                    initialMatrix[cfg.key] = String(match.quantity);
                }
                if (matrixItemAllowsWastage(cfg)) {
                    const wasted = orderData.materialUsage.find(m => {
                        const mItem = (m as { item?: { code?: string } }).item;
                        const code = (mItem?.code || '').toUpperCase();
                        return m.usageType === 'WASTAGE' && (code === cfg.companyCode.toUpperCase() || code === cfg.sltCode.toUpperCase());
                    });
                    if (wasted && wasted.quantity != null) initialMatrix[wastageKeyFor(cfg.key)] = String(wasted.quantity);
                }
            }
            // Fallback for F1 if dropWireDistance is present
            if (!initialMatrix[cfg.key] && cfg.key === 'F1' && orderData.dropWireDistance) {
                initialMatrix['F1'] = String(orderData.dropWireDistance);
            }
        });

        let initialPoleNum = "";
        if (orderData.erectedPoles && orderData.erectedPoles.length > 0) {
            initialPoleNum = orderData.erectedPoles[0]?.poleNumber || "";
            const poleType = orderData.erectedPoles[0]?.poleType || "";
            const matchingCfg = SOD_STANDARD_MATRIX_CONFIG.find(c => c.category === 'POLES' && poleType.includes(c.key));
            if (matchingCfg && !initialMatrix[matchingCfg.key]) {
                initialMatrix[matchingCfg.key] = "1";
            }
        }
        setMatrixValues(initialMatrix);
        setMatrixPoleNumber(initialPoleNum);

        setExtendedMaterialRows(rows);

        const iptvCount = orderData.iptv ? parseInt(orderData.iptv) : 0;
        const initialSerials = orderData.iptvSerials?.map(s => s.serialNumber);
        setIptvSerials(initialSerials && initialSerials.length > 0 ? initialSerials : (iptvCount > 0 ? Array(iptvCount).fill('') : ['']));

        setCollectedCpes(orderData.collectedCpes || []);

    }, [isOpen, orderData, prevOrderId]);

    // --- SEPARATE EFFECT: Auto-portal-sync fires ONLY when items are ready ---
    // This solves the race condition where items=[]) on first render
    // causing the portal fetch to complete but find no inventory matches.
    useEffect(() => {
        if (!isOpen || !orderData || !orderData.soNum || items.length === 0) return;
        if (orderData.materialUsage && orderData.materialUsage.length > 0) return;
        // Guard: only fetch once per orderId even if items re-renders
        if (portalFetchedRef.current === orderData.id) return;
        portalFetchedRef.current = orderData.id;

        fetch(`/api/service-orders/bridge-sync?soNum=${orderData.soNum}`)
            .then(r => r.json())
            .then(resJson => {
                const payload = resJson.data || resJson;
                const materialDetails = payload.materialDetails || [];
                if (payload.success && materialDetails.length > 0) {
                    const newRows: MaterialUsageRow[] = [];
                    const hasSpecificPoleSpec = materialDetails.some((m: BridgeMaterialDetail) => {
                        const str = String(m.ITEM || m.TYPE || m.NAME || "").toUpperCase();
                        return str.includes("PL-C") || str.includes("6.7") || str.includes("5.6") || str.includes("8.0") || str.includes("L18") || str.includes("L22") || str.includes("L26");
                    });

                    const filteredMaterials = materialDetails.filter((m: BridgeMaterialDetail) => {
                        const itemStr = String(m.ITEM || "").toUpperCase().trim();
                        const typeStr = String(m.TYPE || "").toUpperCase().trim();
                        const isGenericPoleHeader = itemStr === 'POLES' || itemStr === 'NUMBER OF POLES' || itemStr === 'GRID_MATERIAL' || typeStr === 'NUMBER OF POLES';
                        if (hasSpecificPoleSpec && isGenericPoleHeader) return false;
                        return true;
                    });

                    filteredMaterials.forEach((pm: BridgeMaterialDetail) => {
                        const itemKey = (pm.ITEM || "").toUpperCase().trim();
                        const typeKey = (pm.TYPE || "").toUpperCase().trim();
                        const codeKey = (pm.CODE || "").toUpperCase().trim();
                        const nameKey = (pm.NAME || "").toUpperCase().trim();
                        const qty = String(pm.QTY || "0");
                        const serial = pm.SERIAL || "";

                        const searchKeys = [itemKey, typeKey, codeKey, nameKey].filter(Boolean);
                        // 1. Exact match first
                        let matchedItem = items.find(i => {
                            const iCode = (i.code || "").toUpperCase();
                            const iName = (i.name || "").toUpperCase();
                            const iCommon = (i.commonName || "").toUpperCase();
                            const aliases = [...(i.scrapedAliases || []), ...(i.importAliases || []), ...(i.bomAliases || [])].map(a => a.toUpperCase());
                            return searchKeys.some(sk => iCode === sk || iName === sk || iCommon === sk || aliases.includes(sk));
                        });

                        // 2. Strict Pole spec matching (prevents PL-C-6.7 matching 5.6m pole)
                        if (!matchedItem && searchKeys.some(sk => sk.includes("POLE") || sk.includes("PL-C"))) {
                            matchedItem = items.find(i => {
                                const iCommon = (i.commonName || i.name || "").toLowerCase();
                                if (!iCommon.includes("pole")) return false;
                                if (searchKeys.some(sk => sk.includes("6.7") || sk.includes("L22"))) return iCommon.includes("6.7");
                                if (searchKeys.some(sk => sk.includes("5.6") || sk.includes("L18"))) return iCommon.includes("5.6");
                                if (searchKeys.some(sk => sk.includes("8") || sk.includes("L26"))) return iCommon.includes("8");
                                return true;
                            });
                        }

                        // 3. Substring fallback matching for non-pole items
                        if (!matchedItem) {
                            matchedItem = items.find(i => {
                                const iCode = (i.code || "").toUpperCase();
                                const iName = (i.name || "").toUpperCase();
                                return searchKeys.some(sk => sk.length > 4 && (iCode.includes(sk) || (iName.length > 4 && sk.includes(iName))));
                            });
                        }

                        if (matchedItem) {
                            const groupName = matchedItem.commonName || matchedItem.name;
                            const groupItems = items.filter(i => (i.commonName || i.name) === groupName);
                            const activeSource = (orderData?.materialSource || materialSource) === 'SLT' ? 'SLT' : 'SLTS';
                            const bestGroupItem = groupItems.find(i => i.type === activeSource) || matchedItem;
                            const lowerName = groupName.toLowerCase();
                            const isDropWire = lowerName.includes("drop wire") || lowerName.includes("drop cable");

                            let finalQty = qty;
                            if (lowerName.includes("pole") && materialDetails) {
                                const totalPolesObj = materialDetails.find((d: BridgeMaterialDetail) => (d.ITEM === 'POLES' || d.TYPE === 'NUMBER OF POLES'));
                                if (totalPolesObj && totalPolesObj.QTY) {
                                    finalQty = String(totalPolesObj.QTY);
                                }
                            }

                            newRows.push({
                                itemId: bestGroupItem.id,
                                usedQty: isDropWire ? "" : finalQty,
                                f1Qty: isDropWire ? finalQty : "",
                                g1Qty: "",
                                wastageQty: "",
                                serialNumber: serial
                            });
                        }
                    });

                    if (newRows.length > 0) {
                        setExtendedMaterialRows(prev => {
                            const combined = [...prev];
                            newRows.forEach(nr => {
                                const nrItem = items.find(i => i.id === nr.itemId);
                                const existingIdx = combined.findIndex(r => {
                                    if (r.itemId === nr.itemId) return true;
                                    const rItem = items.find(i => i.id === r.itemId);
                                    if (rItem && nrItem) {
                                        return (rItem.commonName || rItem.name) === (nrItem.commonName || nrItem.name);
                                    }
                                    return false;
                                });

                                if (existingIdx >= 0) {
                                    combined[existingIdx] = {
                                        ...combined[existingIdx],
                                        usedQty: nr.usedQty || combined[existingIdx].usedQty,
                                        f1Qty: nr.f1Qty || combined[existingIdx].f1Qty,
                                        serialNumber: nr.serialNumber || combined[existingIdx].serialNumber
                                    };
                                } else {
                                    combined.push(nr);
                                }
                            });
                            return combined;
                        });
                    }
                }
            }).catch(err => console.warn('[AUTO_PORTAL_SYNC_ERR]', err));

    }, [isOpen, orderData, items, materialSource]);

    const handlePortalImport = useCallback(async () => {
        if (!orderData?.soNum || !items.length) return;
        const loadingToast = toast.loading("Connecting to Monitoring System...");
        try {
            const res = await fetch(`/api/service-orders/bridge-sync?soNum=${orderData.soNum}`);
            const resJson = await res.json();
            const data = resJson.data || resJson;
            const materialDetails = data.materialDetails || [];
            
            if (data.success && materialDetails.length > 0) {
                const newRows: MaterialUsageRow[] = [];
                const hasSpecificPoleSpec = materialDetails.some((m: BridgeMaterialDetail) => {
                    const str = String(m.ITEM || m.TYPE || m.NAME || "").toUpperCase();
                    return str.includes("PL-C") || str.includes("6.7") || str.includes("5.6") || str.includes("8.0") || str.includes("L18") || str.includes("L22") || str.includes("L26");
                });

                const filteredMaterials = materialDetails.filter((m: BridgeMaterialDetail) => {
                    const itemStr = String(m.ITEM || "").toUpperCase().trim();
                    const typeStr = String(m.TYPE || "").toUpperCase().trim();
                    const isGenericPoleHeader = itemStr === 'POLES' || itemStr === 'NUMBER OF POLES' || itemStr === 'GRID_MATERIAL' || typeStr === 'NUMBER OF POLES';
                    if (hasSpecificPoleSpec && isGenericPoleHeader) return false;
                    return true;
                });

                filteredMaterials.forEach((pm: BridgeMaterialDetail) => {
                    const itemKey = (pm.ITEM || "").toUpperCase().trim();
                    const typeKey = (pm.TYPE || "").toUpperCase().trim();
                    const codeKey = (pm.CODE || "").toUpperCase().trim();
                    const nameKey = (pm.NAME || "").toUpperCase().trim();
                    const qty = String(pm.QTY || "0");
                    const serial = pm.SERIAL || "";

                    const searchKeys = [itemKey, typeKey, codeKey, nameKey].filter(Boolean);

                    // 1. Exact match first
                    let matchedItem = items.find(i => {
                        const iCode = (i.code || "").toUpperCase();
                        const iName = (i.name || "").toUpperCase();
                        const iCommon = (i.commonName || "").toUpperCase();
                        const aliases = [...(i.scrapedAliases || []), ...(i.importAliases || []), ...(i.bomAliases || [])].map(a => a.toUpperCase());
                        return searchKeys.some(sk => iCode === sk || iName === sk || iCommon === sk || aliases.includes(sk));
                    });

                    // 2. Strict Pole spec matching (prevents PL-C-6.7 matching 5.6m pole)
                    if (!matchedItem && searchKeys.some(sk => sk.includes("POLE") || sk.includes("PL-C"))) {
                        matchedItem = items.find(i => {
                            const iCommon = (i.commonName || i.name || "").toLowerCase();
                            if (!iCommon.includes("pole")) return false;
                            if (searchKeys.some(sk => sk.includes("6.7") || sk.includes("L22"))) return iCommon.includes("6.7");
                            if (searchKeys.some(sk => sk.includes("5.6") || sk.includes("L18"))) return iCommon.includes("5.6");
                            if (searchKeys.some(sk => sk.includes("8") || sk.includes("L26"))) return iCommon.includes("8");
                            return true;
                        });
                    }

                    // 3. Substring fallback matching for non-pole items
                    if (!matchedItem) {
                        matchedItem = items.find(i => {
                            const iCode = (i.code || "").toUpperCase();
                            const iName = (i.name || "").toUpperCase();
                            return searchKeys.some(sk => sk.length > 4 && (iCode.includes(sk) || (iName.length > 4 && sk.includes(iName))));
                        });
                    }

                    // If matched, find the target item for the active material source in that Common Group
                    if (matchedItem) {
                        const groupName = matchedItem.commonName || matchedItem.name;
                        const groupItems = items.filter(i => (i.commonName || i.name) === groupName);
                        const effectiveSource = (orderData?.materialSource || materialSource) === 'SLT' ? 'SLT' : 'SLTS';
                        const bestGroupItem = groupItems.find(i => i.type === effectiveSource) || matchedItem;

                        const lowerName = groupName.toLowerCase();
                        const isDropWire = lowerName.includes("drop wire") || lowerName.includes("drop cable");

                        // If portal sent total POLES quantity in raw details, use total POLES count for Pole item
                        let finalQty = qty;
                        if (lowerName.includes("pole") && data.materialDetails) {
                            const totalPolesObj = data.materialDetails.find((d: BridgeMaterialDetail) => (d.ITEM === 'POLES' || d.TYPE === 'NUMBER OF POLES'));
                            if (totalPolesObj && totalPolesObj.QTY) {
                                finalQty = String(totalPolesObj.QTY);
                            }
                        }

                        newRows.push({
                            itemId: bestGroupItem.id,
                            usedQty: isDropWire ? "" : finalQty,
                            f1Qty: isDropWire ? finalQty : "",
                            g1Qty: "",
                            wastageQty: "",
                            serialNumber: serial
                        });
                    }
                });

                if (newRows.length > 0) {
                    setExtendedMaterialRows(prev => {
                        const combined = [...prev];
                        newRows.forEach(nr => {
                            const nrItem = items.find(i => i.id === nr.itemId);
                            const existingIdx = combined.findIndex(r => {
                                if (r.itemId === nr.itemId) return true;
                                const rItem = items.find(i => i.id === r.itemId);
                                if (rItem && nrItem) {
                                    return (rItem.commonName || rItem.name) === (nrItem.commonName || nrItem.name);
                                }
                                return false;
                            });

                            if (existingIdx >= 0) {
                                combined[existingIdx] = {
                                    ...combined[existingIdx],
                                    usedQty: nr.usedQty || combined[existingIdx].usedQty,
                                    f1Qty: nr.f1Qty || combined[existingIdx].f1Qty,
                                    serialNumber: nr.serialNumber || combined[existingIdx].serialNumber
                                };
                            } else {
                                combined.push(nr);
                            }
                        });
                        return combined;
                    });
                    toast.success(`Synced ${newRows.length} material categories from SLT Portal!`);
                } else {
                    toast.info("No matching material categories found in Portal records");
                }
            } else {
                toast.error(data.message || "Could not retrieve portal sync data");
            }
        } catch (err) {
            console.error("Portal sync error:", err);
            toast.error("Bridge Connection Error");
        } finally {
            toast.dismiss(loadingToast);
        }
    }, [orderData, items]);

    const applyPreset = (type: 'STANDARD' | 'CLEAR' | string) => {
        if (type === 'CLEAR') {
            setExtendedMaterialRows([]);
            return;
        }
        if (type === 'STANDARD') {
            const presetRows: MaterialUsageRow[] = [];
            items.forEach(item => {
                if (item.isOspFtth) {
                    let usedQty = "";
                    let f1Qty = "";
                    const lowerName = (item.commonName || item.name || "").toLowerCase();
                    if (lowerName.includes("drop wire") || lowerName.includes("drop cable")) {
                        f1Qty = "50";
                    } else if (lowerName.includes("ont") || lowerName.includes("router")) {
                        usedQty = "1";
                    } else if (lowerName.includes("rosette") || lowerName.includes("atb")) {
                        usedQty = "1";
                    } else if (lowerName.includes("fast connector")) {
                        usedQty = "2";
                    }
                    presetRows.push({
                        itemId: item.id,
                        usedQty,
                        f1Qty,
                        g1Qty: "",
                        wastageQty: "",
                        wastageReason: "",
                        serialNumber: ""
                    });
                }
            });
            setExtendedMaterialRows(presetRows);
            toast.success("Applied Standard FTTH Material Preset!");
        }
    };

    const confirm = () => {
        // Validation logic
        if (!date) { toast.error("Please select a date"); return; }
        if (!selectedContractorId) { toast.error("Select the contractor who did the work"); return; }
        // A pole entered as used must carry its number (the SLT pole tag), like on the portal.
        const poleQty = (['PLC_5_6_CE', 'PLC_6_7_CE', 'PLC_8'] as const).reduce((sum, key) => sum + (Number(matrixValues[key]) || 0), 0);
        if (erectedPoles.some(p => !p.poleNumber.trim()) || erectedPoles.length < poleQty) { toast.error("Enter the pole number of the erected pole"); return; }
        if (erectedPoles.some(p => !isCompletePoleTag(p.poleNumber, poleManufacturers))) { toast.error("Each pole needs the pole manufacturer's prefix and a number"); return; }
        
        // Transform MaterialUsageRow[] to deduplicated material usage entries
        const rawUsage = formatMaterialUsage(extendedMaterialRows);
        const existingMaterial = rawUsage.filter(m => m.usageType.startsWith('EXISTING'))
            .map(m => ({ itemId: m.itemId, quantity: parseFloat(m.quantity), usageType: m.usageType }));
        const materialUsage = rawUsage.filter(m => !m.usageType.startsWith('EXISTING')).map(m => ({
            itemId: m.itemId,
            quantity: parseFloat(m.quantity),
            usageType: m.usageType,
            serialNumber: m.serialNumber,
            comment: m.comment
        }));

        // What differs from i-Shamp is shown and confirmed before it is saved; the server also asks for the reason
        const differences = compareMaterial(portalLines, materialUsage.map(m => ({
            code: items.find(i => i.id === m.itemId)?.code ?? '', quantity: m.quantity, usageType: m.usageType
        }))).differences;
        if (portalLines.length > 0 && differences.length > 0) {
            if (!deviationReason.trim()) { toast.error('The material differs from i-Shamp: enter the reason first'); return; }
            const list = differences.map(d => `${items.find(i => i.code === d.code)?.name ?? d.code}: i-Shamp ${d.portalQty}, you entered ${d.erpQty}`).join('\n');
            if (!window.confirm(`These differ from i-Shamp:\n\n${list}\n\nReason: ${deviationReason.trim()}\n\nSave with these changes?`)) return;
        }

        onConfirm({
            date: date.toISOString(),
            comment,
            materialDeviationReason: deviationReason.trim() || undefined,
            materialStatus,
            ontSerialNumber,
            ontType,
            stbType,
            iptvSerialNumbers: iptvSerials.filter(s => s.trim() !== ""),
            materialUsage,
            existingMaterial,
            assignmentType,
            contractorId: selectedContractorId,
            teamId: selectedTeamId,
            directTeam: directTeamName,
            dpDetails,
            erectedPoles: erectedPoles.filter(p => p.poleNumber.trim() !== ""),
            completionMode,
            // a device whose serial cannot be read is kept (printed NOT CLEAR on the Collected CPE Handing Over Form)
            collectedCpes: collectedCpes.filter(c => c.serialUnreadable || c.serialNumber.trim() !== "")
        });
    };

    const quickAddMaterial = (item: InventoryItem) => {
        const isDropWire = item.code === 'OSPFTA003';
        const field = isDropWire ? 'f1Qty' : 'usedQty';
        
        setExtendedMaterialRows(prev => {
            const existingIdx = prev.findIndex(r => r.itemId === item.id);
            if (existingIdx >= 0) {
                const currentVal = parseFloat(prev[existingIdx][field] || '0');
                const increment = isDropWire ? 10 : 1;
                const updated = [...prev];
                updated[existingIdx] = {
                    ...updated[existingIdx],
                    [field]: String(currentVal + increment)
                };
                return updated;
            } else {
                return [
                    ...prev,
                    {
                        itemId: item.id,
                        usedQty: isDropWire ? "" : "1",
                        f1Qty: isDropWire ? "10" : "",
                        g1Qty: "",
                        wastageQty: "",
                        wastageReason: "",
                        serialNumber: ""
                    }
                ];
            }
        });
        toast.success(`Added ${item.name}`);
    };

    const findItemForMatrixConfig = useCallback((cfg: SODMatrixItemConfig): InventoryItem | undefined => {
        const effectiveSource = (orderData?.materialSource || materialSource) === 'SLT' ? 'SLT' : 'SLTS';
        
        // 1. Check exact company code or SLT code
        // the company code first: for some rows the SLT code is another item (FAC connector G1, Hook "C")
        const byCode = (code: string) => items.find(i => (i.code || '').toUpperCase() === code.toUpperCase() && i.type === effectiveSource)
            || items.find(i => (i.code || '').toUpperCase() === code.toUpperCase());
        let matched = byCode(cfg.companyCode) || byCode(cfg.sltCode);

        // 2. Check aliases
        if (!matched) {
            const cfgAliases = cfg.aliases || [];
            matched = items.find(i => {
                const c = (i.code || '').toUpperCase();
                const n = (i.name || '').toUpperCase();
                const cn = (i.commonName || '').toUpperCase();
                const allAliases = [...(i.scrapedAliases || []), ...(i.importAliases || []), ...(i.bomAliases || [])].map(a => a.toUpperCase());
                const isMatch = cfgAliases.some((a: string) => {
                    const aU = a.toUpperCase();
                    return c === aU || n.includes(aU) || cn.includes(aU) || allAliases.includes(aU);
                });
                return isMatch && i.type === effectiveSource;
            }) || items.find(i => {
                const c = (i.code || '').toUpperCase();
                const n = (i.name || '').toUpperCase();
                const cn = (i.commonName || '').toUpperCase();
                const allAliases = [...(i.scrapedAliases || []), ...(i.importAliases || []), ...(i.bomAliases || [])].map(a => a.toUpperCase());
                return cfgAliases.some((a: string) => {
                    const aU = a.toUpperCase();
                    return c === aU || n.includes(aU) || cn.includes(aU) || allAliases.includes(aU);
                });
            });
        }

        return matched;
    }, [items, orderData?.materialSource, materialSource]);

    const updateMatrixValue = useCallback((key: string, value: string) => {
        setMatrixValues(prev => ({ ...prev, [key]: value }));

        const isWastageEntry = key.endsWith(WASTAGE_KEY_SUFFIX);
        const baseKey = isWastageEntry ? key.slice(0, -WASTAGE_KEY_SUFFIX.length) : key;
        const cfg = SOD_STANDARD_MATRIX_CONFIG.find(c => c.key === baseKey);
        if (!cfg) return;

        // If it's a pole item and quantity > 0, make sure erectedPoles is updated
        if (!isWastageEntry && cfg.category === 'POLES') {
            const qtyNum = parseFloat(value) || 0;
            if (qtyNum > 0) {
                setErectedPoles(prev => {
                    if (prev.length === 0) {
                        return [{ poleType: cfg.key, poleNumber: matrixPoleNumber || "" }];
                    } else {
                        return [{ ...prev[0], poleType: [cfg.key, ...prev[0].poleType.split('|').slice(1)].join('|') }, ...prev.slice(1)];
                    }
                });
            }
        }

        const targetItem = findItemForMatrixConfig(cfg);
        if (!targetItem) return;

        setExtendedMaterialRows(prev => {
            const updated = [...prev];
            const existingIdx = updated.findIndex(r => {
                if (r.itemId === targetItem.id) return true;
                const rItem = items.find(i => i.id === r.itemId);
                return rItem && targetItem && (rItem.commonName || rItem.name) === (targetItem.commonName || targetItem.name);
            });

            const fieldToUpdate: keyof MaterialUsageRow = isWastageEntry ? 'wastageQty' :
                cfg.usageType === 'USED_F1' ? 'f1Qty' :
                cfg.usageType === 'USED_G1' ? 'g1Qty' :
                cfg.usageType === 'WASTAGE' ? 'wastageQty' : 'usedQty';

            if (existingIdx >= 0) {
                updated[existingIdx] = {
                    ...updated[existingIdx],
                    itemId: targetItem.id,
                    [fieldToUpdate]: value
                };
            } else if (value.trim() !== "") {
                updated.push({
                    itemId: targetItem.id,
                    usedQty: fieldToUpdate === 'usedQty' ? value : "",
                    f1Qty: fieldToUpdate === 'f1Qty' ? value : "",
                    g1Qty: fieldToUpdate === 'g1Qty' ? value : "",
                    wastageQty: fieldToUpdate === 'wastageQty' ? value : "",
                    wastageReason: fieldToUpdate === 'wastageQty' ? "Site Wastage" : "",
                    serialNumber: ""
                });
            }
            return updated;
        });
    }, [findItemForMatrixConfig, items, matrixPoleNumber]);

    const matrixRow = useCallback((key: string) => {
        const cfg = SOD_STANDARD_MATRIX_CONFIG.find(c => c.key === key);
        const item = cfg && findItemForMatrixConfig(cfg);
        if (!cfg || !item) return null;
        const field = cfg.usageType === 'USED_F1' ? 'f1Qty' as const : cfg.usageType === 'USED_G1' ? 'g1Qty' as const : 'usedQty' as const;
        return { itemId: item.id, field };
    }, [findItemForMatrixConfig]);
    const setMatrixExisting = useCallback((key: string, existing: boolean) => {
        const target = matrixRow(key);
        if (!target) return;
        setExtendedMaterialRows(prev => prev.map(r => r.itemId === target.itemId ? { ...r, existing: { ...r.existing, [target.field]: existing } } : r));
    }, [matrixRow]);
    const isMatrixExisting = (key: string) => {
        const target = matrixRow(key);
        return !!target && !!extendedMaterialRows.find(r => r.itemId === target.itemId)?.existing?.[target.field];
    };

    const fillFromPortalLines = useCallback((lines: PortalCompareLine[]) => {
        const { values, existing: existingKeys, manual } = portalLinesToMatrix(lines, SOD_STANDARD_MATRIX_CONFIG);
        const keys = Object.keys(values);
        keys.forEach(key => { updateMatrixValue(key, String(values[key])); setMatrixExisting(key, existingKeys.includes(key)); });
        setMaterialViewMode('MATRIX');
        // pole numbers from the portal's POLES section
        const poles = lines.flatMap((l: PortalCompareLine) => {
            const cfg = SOD_STANDARD_MATRIX_CONFIG.find(c => c.category === 'POLES' && !!l.erp && c.companyCode === l.erp.code);
            return cfg && l.serial ? [{ poleType: cfg.key, poleNumber: l.serial.toUpperCase() }] : [];
        });
        if (poles.length > 0) {
            // PLC-CON lines of the portal say how many of the poles were concreted
            const concreted = lines.filter((l: PortalCompareLine) => /^PLC-CON/i.test(l.code)).reduce((n: number, l: PortalCompareLine) => n + l.quantity, 0);
            setErectedPoles(poles.map((p: { poleType: string; poleNumber: string }, i: number) => ({ ...p, poleType: withPoleConcrete(p.poleType, i < concreted) })));
            setMatrixPoleNumber(poles[0].poleNumber);
        }
        if (keys.length === 0 && manual.length === 0) toast.warning('i-Shamp has no material for this order yet.');
        else toast.success(`${keys.length} item(s) filled from i-Shamp. Enter G1 and wastage by hand.`);
        if (existingKeys.length > 0) toast.info(`${existingKeys.length} item(s) marked Existing: recorded only, not counted.`);
        if (manual.length > 0) toast.warning(`Enter by hand: ${manual.join(', ')}`, { duration: 15000 });
    }, [updateMatrixValue, setMatrixExisting]);

    // Material already read from i-Shamp (for example from the order's detail view) fills a form that has nothing saved
    const storedFilledRef = useRef<string | null>(null);
    useEffect(() => {
        if (!isOpen) { storedFilledRef.current = null; return; }
        if (!storedPortal || storedPortal.orderId !== orderData?.id || items.length === 0) return;
        if (storedFilledRef.current === storedPortal.orderId) return;
        storedFilledRef.current = storedPortal.orderId;
        if (storedPortal.savedBefore || orderData.materialUsage?.length || storedPortal.items.length === 0) return;
        fillFromPortalLines(storedPortal.items);
    }, [isOpen, orderData, items.length, storedPortal, fillFromPortalLines]);

    const [materialSyncing, setMaterialSyncing] = useState(false);
    // Reads the order's i-Shamp material now and fills F1 and the other listed items. G1 and wastage stay as typed.
    const handleMaterialSync = useCallback(async () => {
        if (!orderData?.id) return;
        setMaterialSyncing(true);
        try {
            const res = await fetch('/api/service-orders/portal-materials', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: orderData.id })
            });
            const json = await res.json();
            if (!res.ok) throw new Error(json.error?.message || json.error || json.message || 'Material sync failed');
            setPortalLines(json.data?.items ?? []);
            fillFromPortalLines(json.data?.items ?? []);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Material sync failed');
        } finally {
            setMaterialSyncing(false);
        }
    }, [orderData?.id, fillFromPortalLines]);

    const updateMatrixPoleNumber = useCallback((val: string) => {
        const upper = val.toUpperCase();
        setMatrixPoleNumber(upper);
        setErectedPoles(prev => {
            if (prev.length > 0) {
                return [{ ...prev[0], poleNumber: upper }, ...prev.slice(1)];
            } else if (upper.trim() !== "") {
                const activePoleKey = (['PLC_5_6_CE', 'PLC_6_7_CE', 'PLC_8'] as const).find(k => Number(matrixValues[k] || 0) > 0) || 'PLC-5_6-CE';
                return [{ poleType: activePoleKey, poleNumber: upper }];
            }
            return prev;
        });
    }, [matrixValues]);

    const resetMatrix = useCallback(() => {
        setMatrixValues({});
        setMatrixPoleNumber("");
        setErectedPoles([]);
        setExtendedMaterialRows(prev => prev.map(r => ({
            ...r,
            usedQty: "",
            f1Qty: "",
            g1Qty: "",
            wastageQty: "",
            serialNumber: "",
            existing: undefined
        })));
        toast.info("Cleared all material values");
    }, []);

    return {
        state: {
            date, comment, reason, customReason, ontType, ontSerialNumber, stbType, stbTypes, iptvSerials,
            phoneType, phoneSerialNumber, dpDetails, materialStatus, selectedContractorId, selectedTeamId,
            opmcPatStatus, sltsPatStatus, hoPatStatus, completionMode, assignmentType, directTeamName,
            extendedMaterialRows, activeTab, wiredOnly, stbShortage, ontShortage, delayReasons,
            collectedCpes, erectedPoles,
            materialViewMode, matrixValues, matrixPoleNumber
        },
        controls: {
            setDate, setComment, setReason, setCustomReason, setOntType, setOntSerialNumber, setStbType,
            setStbRowType: (idx: number, type: 'NEW' | 'EXISTING') => {
                const t = [...stbTypes]; t[idx] = type; setStbTypes(t);
            },
            setPhoneType, setPhoneSerialNumber,
            setIptvSerial: (idx: number, val: string) => {
                const s = [...iptvSerials]; s[idx] = val; setIptvSerials(s);
            },
            addIptvSerial: () => {
                setIptvSerials([...iptvSerials, ""]);
                setStbTypes([...stbTypes, 'NEW']);
            },
            removeIptvSerial: (idx: number) => {
                setIptvSerials(iptvSerials.filter((_, i) => i !== idx));
                setStbTypes(stbTypes.filter((_, i) => i !== idx));
            },

            setDpDetails, setMaterialStatus, setSelectedContractorId, setSelectedTeamId,
            setOpmcPatStatus, setSltsPatStatus, setHoPatStatus, setCompletionMode,
            setAssignmentType, setDirectTeamName, setActiveTab, setWiredOnly, setStbShortage, setOntShortage,
            setDelayReasons,
            addExtendedRow: () => setExtendedMaterialRows([...extendedMaterialRows, { itemId: '', usedQty: '', wastageQty: '', wastageReason: '', serialNumber: '' }]),
            quickAddMaterial,
            updateExtendedRow: (idx: number, field: keyof MaterialUsageRow, value: string) => {
                const r = [...extendedMaterialRows]; r[idx] = { ...r[idx], [field]: value }; setExtendedMaterialRows(r);
            },
            removeExtendedRow: (idx: number) => setExtendedMaterialRows(extendedMaterialRows.filter((_, i) => i !== idx)),
            addCollectedCpeRow: () => setCollectedCpes([...collectedCpes, { deviceType: 'ONT', serialNumber: '', condition: 'FAULTY' }]),
            addCollectedCpeWithType: (type: 'ONT' | 'STB' | 'PHONE') => setCollectedCpes([...collectedCpes, { deviceType: type, serialNumber: '', condition: 'FAULTY' }]),
            updateCollectedCpeRow: (idx: number, field: 'deviceType' | 'serialNumber' | 'condition' | 'model' | 'pstnNumber' | 'serialUnreadable', value: string | boolean) => {
                const c = [...collectedCpes];
                c[idx] = { ...c[idx], [field]: value };
                setCollectedCpes(c);
            },
            removeCollectedCpeRow: (idx: number) => setCollectedCpes(collectedCpes.filter((_, i) => i !== idx)),
            addErectedPoleRow: () => setErectedPoles([...erectedPoles, { poleType: 'PLC-5_6-CE', poleNumber: '' }]),
            updateErectedPoleRow: (idx: number, field: 'poleType' | 'poleNumber', value: string) => {
                const p = [...erectedPoles];
                p[idx] = { ...p[idx], [field]: value };
                setErectedPoles(p);
            },
            removeErectedPoleRow: (idx: number) => setErectedPoles(erectedPoles.filter((_, i) => i !== idx)),
            handlePortalImport,
            handleMaterialSync,
            materialSyncing,
            deviationReason,
            setDeviationReason,
            portalLines,
            poleManufacturers,
            enteredMaterial: formatMaterialUsage(extendedMaterialRows).map(m => ({
                code: items.find(i => i.id === m.itemId)?.code ?? '', name: items.find(i => i.id === m.itemId)?.name ?? '',
                quantity: Number(m.quantity), usageType: m.usageType
            })),
            applyPreset,
            setMaterialViewMode,
            updateMatrixValue,
            setMatrixExisting,
            isMatrixExisting,
            setRowExisting: (idx: number, existing: boolean) => setExtendedMaterialRows(extendedMaterialRows.map((r, i) => i === idx ? { ...r, existing: { usedQty: existing, f1Qty: existing, g1Qty: existing } } : r)),
            updateMatrixPoleNumber,
            resetMatrix,
            confirm
        }
    };
}
