import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { AppError } from '@/lib/error';
import { POLE_PREFIX_PATTERN, type PoleManufacturer } from '@/lib/pole-tag';

const KEY = 'POLE_MANUFACTURERS';

export const PoleManufacturersSchema = z.object({
    makers: z.array(z.object({
        name: z.string().trim().min(1, 'Manufacturer name is required').max(100),
        prefix: z.string().trim().toUpperCase().regex(POLE_PREFIX_PATTERN, 'Prefix: letters and numbers joined by -, e.g. SLT-NES').max(20),
    })).max(100),
});

export class PoleManufacturerService {
    static async list(): Promise<PoleManufacturer[]> {
        const row = await prisma.systemSetting.findUnique({ where: { key: KEY } });
        return (row?.value as { makers?: PoleManufacturer[] } | null | undefined)?.makers ?? [];
    }

    static async save(makers: PoleManufacturer[]): Promise<PoleManufacturer[]> {
        if (new Set(makers.map((m) => m.prefix)).size !== makers.length) throw AppError.badRequest('Two manufacturers have the same prefix.');
        const value = { makers } as unknown as Prisma.InputJsonValue;
        await prisma.systemSetting.upsert({ where: { key: KEY }, update: { value }, create: { key: KEY, value } });
        return makers;
    }
}
