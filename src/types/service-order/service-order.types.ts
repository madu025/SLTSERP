export interface ServiceOrder {
    id: string;
    rtom: string;
    opmcId?: string | null;
    lea: string | null;
    soNum: string;
    voiceNumber: string | null;
    orderType: string | null;
    serviceType: string | null;
    customerName: string | null;
    techContact: string | null;
    status: string;
    statusDate: string | null;
    address: string | null;
    dp: string | null;
    package: string | null;
    sales: string | null;
    woroTaskName: string | null;
    iptv: string | null;
    sltsStatus: string;
    scheduledDate: string | null;
    scheduledTime: string | null;
    comments: string | null;
    returnReason?: string | null;
    createdAt: string;
    contractorId?: string | null;
    teamId?: string | null;
    contractor?: { id?: string; name: string } | null;
    team?: { id?: string; name: string; sltCode?: string | null } | null;
    completedDate?: string | null;
    receivedDate?: string | null;
    updatedAt?: string | null;
    ontSerialNumber?: string | null;
    iptvSerialNumbers?: string | null;
    dpDetails?: string | null;
    patStatus?: string | null;
    opmcPatStatus?: string | null;
    opmcPatDate?: string | null;
    sltsPatStatus?: string | null;
    hoPatStatus?: string | null;
    hoPatDate?: string | null;
    isInvoicable: boolean;
    revenueAmount?: number | null;
    contractorAmount?: number | null;
    dropWireDistance?: number | null;
    materialUsage?: Array<{
        itemId: string;
        quantity: number;
        unitPrice?: number | null;
        costPrice?: number | null;
        usageType: string;
        serialNumber?: string | null;
        item?: { name: string; code: string; unit: string };
    }> | null;
    directTeam?: string | null;
    completionMode?: 'ONLINE' | 'OFFLINE' | 'PORTAL_ERROR';
    isOfflineWorkOrder?: boolean;
    /** Set when an open order is no longer on the SLT worklist (status unchanged). */
    portalMissingSince?: string | null;
    portalSearchStatus?: string | null;
    /** The new SO number that replaced this order (same connection), when there is one. */
    installClosedAt?: string | Date | null;
    portalCompletedAt?: string | Date | null;
    portalStatus?: string | null;
    portalStatusAt?: string | Date | null;
    replacedBy?: { soNum: string; sltsStatus: string } | null;
    /** The earlier SO number this order replaced. */
    replaces?: string | null;
    offlineReference?: string | null;
    isManualEntry?: boolean;
    sodApprovalStage?: string | null;
    contractorVerifiedAt?: string | Date | null;
    sodReturnNote?: string | null;
    photosCheckedAt?: string | null;
    materialLines?: number;
    invoiced?: boolean;
    isLegacyImport?: boolean;
    materialSource?: string | null;
    _count?: {
        commentsHistory: number;
    };
}

export interface ServiceOrderComment {
    id: string;
    comment: string;
    authorId?: string | null;
    serviceOrderId: string;
    createdAt: string | Date;
    updatedAt: string | Date;
    author?: { name: string | null };
}

export interface DetailedServiceOrder extends ServiceOrder {
    woroSeit?: string | null;
    ftthInstSeit?: string | null;
    team?: { name: string; sltCode?: string | null } | null;
    directTeam?: string | null;
    forensicAudit?: {
        auditData: AuditItem[];
        voiceTestStatus: string | null;
    } | null;
    statusHistory?: {
        id: string;
        status: string;
        statusDate: string | Date;
        createdAt: string | Date;
    }[];
    restoreRequests?: {
        id: string;
        reason: string;
        status: string;
        createdAt: string | Date;
    }[];
    commentsHistory?: ServiceOrderComment[];
    delayReasons?: {
        id: string;
        reason: string;
        createdAt: string | Date;
    }[];
}

export interface AuditItem {
    name: string;
    status: string;
    uuid?: string;
}
