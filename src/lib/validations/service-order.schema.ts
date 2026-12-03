import { z } from 'zod';
import { databaseUuidSchema } from './uuid.schema';
import { SOD_WORKFLOW_STATUS_VALUES } from '@/lib/constants/sod-constants';

export const serviceOrderPatchSchema = z.object({
    id: z.string().min(1, "ID is required"),
    // PENDING and DISAPPEARED are in the Status dropdown of Pending SOD: a person sets DISAPPEARED (the sync no longer does) and PENDING restores
    sltsStatus: z.enum(['PENDING', 'INPROGRESS', 'ASSIGNED', 'COMPLETED', 'RETURN', 'PROV_CLOSED', 'INSTALL_CLOSED', 'DISAPPEARED']).optional(),
    completedDate: z.string().optional().nullable(),
    contractorId: z.string().optional().nullable(),
    comments: z.string().optional().nullable(),
    // A manual return: why, and the date it happened (without these the schema dropped them and the Return Reason column stayed empty)
    returnReason: z.string().optional().nullable(),
    statusDate: z.string().optional().nullable(),
    wiredOnly: z.boolean().optional(),
    ontSerialNumber: z.string().optional().nullable(),
    // NEW device, or EXISTING (the customer keeps the device on an upgrade): decides the CPE serial rule (docs/plans/cpe-serial-locator.md)
    ontType: z.enum(['NEW', 'EXISTING']).optional().nullable(),
    stbType: z.enum(['NEW', 'EXISTING']).optional().nullable(),
    iptvSerialNumbers: z.array(z.string()).optional().nullable(),
    dpDetails: z.string().optional().nullable(),
    dp: z.string().optional().nullable(),
    erectedPoles: z.array(z.object({
        poleType: z.string().min(1, "Pole type is required"),
        poleNumber: z.string().min(1, "Pole number is required")
    })).optional().nullable(),
    voiceNumber: z.string().optional().nullable(),
    scheduledDate: z.string().optional().nullable(),
    scheduledTime: z.string().optional().nullable(),
    techContact: z.string().optional().nullable(),
    teamId: z.string().optional().nullable(),
    directTeamName: z.string().optional().nullable(),
    directTeam: z.string().optional().nullable(),
    dropWireDistance: z.union([z.string(), z.number()]).optional().nullable(),
    sltsPatStatus: z.string().optional().nullable(),
    opmcPatStatus: z.string().optional().nullable(),
    hoPatStatus: z.string().optional().nullable(),
    materialUsage: z.array(z.object({
        itemId: z.string(),
        // The staff Complete Order form sends a number, the contractor app a string: accept both.
        quantity: z.union([z.string(), z.number()]).transform((v) => String(v)),
        usageType: z.string(),
        unit: z.string().optional(),
        wastagePercent: z.string().optional(),
        exceedsLimit: z.boolean().optional(),
        comment: z.string().optional(),
        serialNumber: z.string().optional()
    })).optional(),
    materialDeviationReason: z.string().max(500).optional(),
    // Material marked Existing: recorded with the save, never deducted or invoiced
    existingMaterial: z.array(z.object({
        itemId: databaseUuidSchema,
        quantity: z.union([z.string(), z.number()]).transform((v) => String(v)),
        usageType: z.enum(['EXISTING', 'EXISTING_F1', 'EXISTING_G1'])
    })).max(100).optional(),
    collectedCpes: z.array(z.object({
        deviceType: z.string(),
        serialNumber: z.string().default(''),
        condition: z.string().default("FAULTY"),
        model: z.string().max(80).optional().nullable(),
        pstnNumber: z.string().max(20).optional().nullable(),
        serialUnreadable: z.boolean().optional(),
    })).optional()
});

export const serviceOrderUpdateSchema = z.object({
    id: z.string().min(1, "ID is required"),
    contractorId: z.string().optional().nullable(),
    teamId: z.string().optional().nullable(),
    directTeamName: z.string().optional().nullable(),
    directTeam: z.string().optional().nullable(),
    completionMode: z.string().optional().nullable(),
    scheduledDate: z.string().optional().nullable(),
    scheduledTime: z.string().optional().nullable(),
    techContact: z.string().optional().nullable(),
    comments: z.string().optional().nullable()
});
export const serviceOrderCreateSchema = z.object({
    rtom: z.string().min(1, "RTOM is required"),
    rtomId: z.string().min(1, "RTOM ID is required"),
    soNum: z.string().optional().nullable(),
    voiceNumber: z.string().optional().nullable(),
    customerName: z.string().optional().nullable(),
    techContact: z.string().optional().nullable(),
    status: z.enum([...SOD_WORKFLOW_STATUS_VALUES] as [string, ...string[]]).default('INPROGRESS'),
    orderType: z.string().optional().nullable(),
    serviceType: z.string().optional().nullable(),
    package: z.string().optional().nullable(),
    dp: z.string().optional().nullable(),
    sales: z.string().optional().nullable(),
    address: z.string().optional().nullable(),
    contractorId: z.string().min(1).optional().nullable(),
});
export const bridgeSyncSchema = z.object({
    soNum: z.string().min(1, "Service Order Number is required"),
    allTabs: z.record(z.string(), z.any()).optional(),
    teamDetails: z.record(z.string(), z.any()).optional(),
    materialDetails: z.array(z.object({
        TYPE: z.string().optional(),
        CODE: z.string().optional(),
        NAME: z.string().optional(),
        QTY: z.string().optional(),
        qty: z.union([z.string(), z.number()]).optional(),
        SERIAL: z.string().optional(),
        RAW: z.record(z.string(), z.any()).optional()
    })).optional(),
    forensicAudit: z.array(z.record(z.string(), z.any())).optional(),
    url: z.string().optional(),
    currentUser: z.string().optional(),
    activeTab: z.string().optional()
});

export const bulkImportSchema = z.object({
    rows: z.array(z.record(z.string(), z.any())).min(1, "At least one row is required"),
    rtom: z.string().min(1, "RTOM is required"),
    opmcId: z.string().min(1, "OPMC ID is required"),
    dryRun: z.boolean().optional().default(false)
});
