/** A pole tag is the maker's prefix, the number and LL, e.g. SLT-NES-3263-LL. The prefix follows the contractor who made the pole. */
export interface PoleManufacturer { name: string; prefix: string }

export const POLE_PREFIX_PATTERN = /^[A-Z0-9]+(-[A-Z0-9]+)*$/;

export function composePoleTag(prefix: string, number: string): string {
    return prefix ? `${prefix}-${number}-LL` : number;
}

export function parsePoleTag(tag: string): { prefix: string; number: string } {
    const m = tag.match(/^(.+)-(\d*)-LL$/);
    return m ? { prefix: m[1], number: m[2] } : { prefix: '', number: tag };
}

/** A tag that can be saved: a known maker's prefix and a number. */
export function isCompletePoleTag(tag: string, makers: PoleManufacturer[]): boolean {
    const { prefix, number } = parsePoleTag(tag);
    return !!number && makers.some((m) => m.prefix === prefix);
}

/** A pole's type text carries who provided it and whether it was concreted after burying: TYPE|SLT or CONTRACTOR|CONCRETE or NO_CONCRETE. */
export const isPoleConcreted = (poleType: string): boolean => poleType.split('|')[2] === 'CONCRETE';

export function withPoleConcrete(poleType: string, concreted: boolean): string {
    const [type, provider] = poleType.split('|');
    return `${type}|${provider || 'CONTRACTOR'}|${concreted ? 'CONCRETE' : 'NO_CONCRETE'}`;
}
