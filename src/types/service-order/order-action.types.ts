export interface MaterialUsageRow {
    itemId: string;
    usedQty: string;
    wastageQty: string;
    f1Qty?: string;
    g1Qty?: string;
    wastageReason?: string;
    serialNumber?: string;
    /** Quantity fields marked Existing (already at the premises): recorded only, no stock or invoice effect. */
    existing?: Partial<Record<'usedQty' | 'f1Qty' | 'g1Qty', boolean>>;
}

export interface OrderActionData {
    id: string;
    soNum?: string;
    opmcId?: string | null;
    customerName?: string | null;
    package?: string | null;
    serviceType?: string | null;
    orderType?: string | null;
    iptv?: string | null;
    dp?: string | null;
    dpDetails?: string | null;
    erectedPoles?: Array<{ poleType: string; poleNumber: string; }> | null;
    voiceNumber?: string | null;
    contractorId?: string | null;
    comments?: string | null;
    teamId?: string | null;
    sltsStatus?: string | null;
    completedDate?: string | null;
    ontSerialNumber?: string | null;
    directTeam?: string | null;
    completionMode?: string | null;
    iptvSerials?: Array<{ serialNumber: string }> | null;
    opmcPatStatus?: string | null;
    sltsPatStatus?: string | null;
    hoPatStatus?: string | null;
    materialUsage?: Array<{
        itemId: string;
        quantity: number | string;
        usageType: string;
        serialNumber?: string | null;
        comment?: string | null;
    }> | null;
    collectedCpes?: Array<{
        deviceType: string;
        serialNumber: string;
        condition: string;
        model?: string | null;
        pstnNumber?: string | null;
        serialUnreadable?: boolean;
    }> | null;
    dropWireDistance?: number | null;
    materialSource?: string | null;
}

export interface Contractor {
    id: string;
    name: string;
    teams?: Array<{ id: string; name: string; sltCode?: string }>;
}

export interface InventoryItem {
    id: string;
    name: string;
    code: string;
    unit: string;
    category?: string;
    commonFor?: string[] | string;
    commonName?: string | null;
    isOspFtth?: boolean;
    type?: string;
    maxWastagePercentage?: number;
    isWastageAllowed?: boolean;
    hasSerial?: boolean;
    importAliases?: string[];
    scrapedAliases?: string[];
    bomAliases?: string[];
}

export interface OrderCompletionData {
    materialDeviationReason?: string;
    existingMaterial?: Array<{ itemId: string; quantity: number; usageType: string }>;
    id?: string;
    date?: string;
    completedDate?: string;  // ISO date string for completedDate field
    statusDate?: string;     // ISO date string for statusDate field (e.g., return date)
    sltsStatus?: string;
    returnReason?: string;
    /** The order comment text (the whole text, existing lines kept) */
    comments?: string;
    materialUsage?: Array<{
        itemId: string;
        quantity: number;
        usageType: string;
        serialNumber?: string;
        comment?: string;
    }>;
    contractorId?: string;
    teamId?: string;
    directTeam?: string;
    ontSerialNumber?: string;
    iptvSerialNumbers?: string[];
    dpDetails?: string;
    erectedPoles?: Array<{ poleType: string; poleNumber: string; }>;
    completionMode?: string;
    ontType?: 'NEW' | 'EXISTING';
    stbType?: 'NEW' | 'EXISTING';
    comment?: string;
    assignmentType?: string;
    materialStatus?: string;
    collectedCpes?: Array<{
        deviceType: string;
        serialNumber: string;
        condition: string;
        model?: string | null;
        pstnNumber?: string | null;
        serialUnreadable?: boolean;
    }>;
}
