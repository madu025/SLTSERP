export interface SltRejection {
    SO_NUM: string;
    LEA?: string;
    VOICENUMBER: string | null;
    S_TYPE: string;
    ORDER_TYPE: string;
    CON_WORO_TASK_NAME?: string;
    PKG?: string;
    CON_NAME?: string;
    PAT_USER: string | null;
    CON_STATUS_DATE: string;
    RTOM?: string;
}

export interface MaterialUsageInput {
    itemId: string;
    quantity: string;
    usageType: string;
    unit?: string;
    wastagePercent?: string;
    exceedsLimit?: boolean;
    comment?: string;
    serialNumber?: string;
}

export interface CollectedCpeInput {
    deviceType: string;
    serialNumber: string;
    condition: string;
    /** Collected CPE Handing Over Form: the model, the PSTN number when it differs, and a serial that cannot be read (printed NOT CLEAR) */
    model?: string | null;
    pstnNumber?: string | null;
    serialUnreadable?: boolean;
}

export interface ServiceOrderUpdateData {
    materialDeviationReason?: string;
    existingMaterial?: Array<{ itemId: string; quantity: string; usageType: string }>;
    sltsStatus?: string;
    status?: string;
    statusDate?: string | Date | null;
    receivedDate?: string | Date | null;
    completedDate?: string | Date | null;
    contractorId?: string | null;
    comments?: string | null;
    ontSerialNumber?: string | null;
    /** NEW = a new device; EXISTING = the customer keeps the device already installed (upgrade) - decides the CPE serial rule */
    ontType?: 'NEW' | 'EXISTING' | null;
    stbType?: 'NEW' | 'EXISTING' | null;
    iptvSerialNumbers?: string[] | null;
    dpDetails?: string | null;
    dp?: string | null;
    erectedPoles?: Array<{ poleType: string; poleNumber: string; }> | null;
    voiceNumber?: string | null;
    teamId?: string | null;
    directTeamName?: string | null;
    dropWireDistance?: string | number | null;
    sltsPatStatus?: string | null;
    opmcPatStatus?: string | null;
    hoPatStatus?: string | null;
    materialUsage?: MaterialUsageInput[];
    collectedCpes?: CollectedCpeInput[];
    returnReason?: string | null;
    wiredOnly?: boolean;
    scheduledDate?: string | null;
    scheduledTime?: string | null;
    techContact?: string | null;
    materialSource?: string | null;
}

export interface GetServiceOrdersParams {
    rtomId: string;
    filter?: string;
    search?: string;
    statusFilter?: string;
    patFilter?: string;
    matFilter?: string;
    /** Only orders marked Offline (completed outside the portal). Works with every list page. */
    offlineOnly?: boolean;
    missingOnly?: boolean;
    /** Finished orders: 'waiting' (still to be checked), 'nocontractor', 'ready' (passed for invoicing). */
    check?: string;
    columnFilters?: Record<string, string>;
    /** Column sort, applied to all matching orders before paging. */
    sortKey?: string;
    sortDir?: 'asc' | 'desc';
    page?: number;
    limit?: number;
    cursor?: string;
    month?: number;
    year?: number;
    isInvoicable?: boolean;
    accessibleOpmcs?: string[]; // Array of accessible OPMC IDs for user segregation
}
