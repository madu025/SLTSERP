"use client";

import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Sidebar from '@/components/Sidebar';
import Header from '@/components/Header';
import RoleGuard from '@/components/RoleGuard';
import ExportCsvButton from '@/components/ExportCsvButton';
import { Check, Loader2, Package, Search, TriangleAlert } from 'lucide-react';

interface Registration {
    status: string; type: string; registrationNumber: string | null; brNumber: string | null; contactNumber: string | null; email: string | null; address: string | null;
    agreementSigned: boolean; agreementDate: string | null; agreementYears: number | null; registrationFeePaid: boolean;
    armApprovedAt: string | null; ospApprovedAt: string | null; documentStatus: string; registeredAt: string;
    teams: Array<{ name: string; sltCode: string | null; status: string; members: number }>;
}
type Item = { code: string; name: string; unit: string; type: string; quantity: number };
type Assumed = { code: string; name: string; unit: string; quantity: number; soNum: string; on: string };
type ContractorRow = { contractorId: string; name: string; rtom: string; registration: Registration; items: Item[]; assumedOpening?: Assumed[] };
interface StockResponse { areas: Array<{ rtom: string; name: string }>; rtom: string; contractors: ContractorRow[] }

const day = (d: string | null) => (d ? new Date(d).toLocaleDateString('en-GB') : null);
const qty = (n: number) => n.toLocaleString('en-GB', { maximumFractionDigits: 2 });

/** The registration of a contractor, in the order it happens. Each step is done or still waiting. */
function steps(r: Registration) {
    return [
        { key: 'agreement', label: 'Agreement signed', done: r.agreementSigned, note: r.agreementSigned ? [day(r.agreementDate), r.agreementYears ? `${r.agreementYears} yr` : null].filter(Boolean).join(', ') || null : null },
        { key: 'fee', label: 'Registration fee paid', done: r.registrationFeePaid, note: null },
        { key: 'arm', label: 'Area Manager approved', done: !!r.armApprovedAt, note: day(r.armApprovedAt) },
        { key: 'osp', label: 'OSP Manager approved', done: !!r.ospApprovedAt, note: day(r.ospApprovedAt) },
        { key: 'docs', label: 'Documents approved', done: r.documentStatus === 'APPROVED', note: r.documentStatus === 'REJECTED' ? 'rejected' : null },
    ];
}
const readyCount = (r: Registration) => steps(r).filter((s) => s.done).length;
const isReady = (c: ContractorRow) => c.registration.status === 'ACTIVE' && readyCount(c.registration) === 5;
const STATUS_TEXT: Record<string, string> = { ACTIVE: 'Active', INACTIVE: 'Inactive', ARM_PENDING: 'Waiting for Area Manager', OSP_PENDING: 'Waiting for OSP Manager' };
const STATUS_TONE: Record<string, string> = {
    ACTIVE: 'border-teal-700 bg-teal-50 text-teal-900', INACTIVE: 'border-slate-500 bg-slate-100 text-slate-900',
    ARM_PENDING: 'border-amber-600 bg-amber-50 text-amber-950', OSP_PENDING: 'border-amber-600 bg-amber-50 text-amber-950',
};

type View = 'all' | 'ready' | 'not-ready' | 'assumed';
const VIEWS: { id: View; label: string }[] = [
    { id: 'all', label: 'All' }, { id: 'ready', label: 'Fully registered' }, { id: 'not-ready', label: 'Registration not complete' }, { id: 'assumed', label: 'Opening balance to check' },
];

/** Five joined segments, one per registration step, in order. Teal = done, grey = waiting (quiet: most contractors are still waiting). */
function ReadinessStrip({ r, size = 'sm' }: { r: Registration; size?: 'sm' | 'lg' }) {
    const s = steps(r);
    const h = size === 'lg' ? 'h-2.5' : 'h-1.5';
    return (
        <div className="flex gap-0.5" role="img" aria-label={`Registration ${readyCount(r)} of 5 steps done: ${s.filter((x) => !x.done).map((x) => x.label).join(', ') || 'nothing waiting'}${s.some((x) => !x.done) ? ' waiting' : ''}`}>
            {s.map((x, i) => (
                <span key={x.key} className={`${h} flex-1 ${i === 0 ? 'rounded-l-full' : ''} ${i === s.length - 1 ? 'rounded-r-full' : ''} ${x.done ? 'bg-teal-700' : 'bg-slate-300'}`} />
            ))}
        </div>
    );
}

export default function ContractorStockPage() {
    const [rtom, setRtom] = useState('ALL');
    const [search, setSearch] = useState('');
    const [view, setView] = useState<View>('all');
    const [picked, setPicked] = useState<string | null>(null);
    const [itemFilter, setItemFilter] = useState('');
    const detailRef = useRef<HTMLElement>(null);
    const { data, isLoading, error } = useQuery<StockResponse>({
        queryKey: ['area-contractor-stock', rtom],
        queryFn: async () => {
            const res = await fetch(`/api/service-orders/contractor-stock?rtom=${encodeURIComponent(rtom)}`);
            if (!res.ok) throw new Error('Could not load the contractors of your area. Reload the page; if it keeps failing, check the network connection.');
            const body = await res.json();
            return (body.data ?? body) as StockResponse;
        },
    });

    const all = useMemo(() => data?.contractors ?? [], [data]);
    const counts = useMemo(() => ({
        all: all.length, ready: all.filter(isReady).length, 'not-ready': all.filter((c) => !isReady(c)).length, assumed: all.filter((c) => (c.assumedOpening ?? []).length > 0).length,
    }), [all]);
    const shown = useMemo(() => {
        const q = search.trim().toLowerCase();
        return all.filter((c) => {
            if (view === 'ready' && !isReady(c)) return false;
            if (view === 'not-ready' && isReady(c)) return false;
            if (view === 'assumed' && !(c.assumedOpening ?? []).length) return false;
            return !q || c.name.toLowerCase().includes(q) || c.items.some((i) => `${i.code} ${i.name}`.toLowerCase().includes(q));
        });
    }, [all, search, view]);
    const current = shown.find((c) => c.contractorId === picked) ?? shown[0] ?? null;

    const choose = (id: string) => {
        setPicked(id);
        setItemFilter('');
        // on a narrow screen the detail is below the list: bring it into view
        if (typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches) {
            requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }));
        }
    };

    const exportRows = () => [
        ['Contractor', 'RTOM', 'Status', 'Registration number', 'Contact', 'Item code', 'Item', 'Unit', 'In hand'],
        ...shown.flatMap((c) => (c.items.length ? c.items : [null]).map((i) => [c.name, c.rtom, c.registration.status, c.registration.registrationNumber ?? '', c.registration.contactNumber ?? '', i?.code ?? '', i?.name ?? '(no material in hand)', i?.unit ?? '', i?.quantity ?? ''])),
        [],
        ['Assumed opening balances (taken as already held when an order was completed)'],
        ['Contractor', 'RTOM', 'Item code', 'Item', 'Unit', 'Quantity', 'SO number', 'Date'],
        ...shown.flatMap((c) => (c.assumedOpening ?? []).map((a) => [c.name, c.rtom, a.code, a.name, a.unit, a.quantity, a.soNum, day(a.on) ?? ''])),
    ];

    const areaName = rtom === 'ALL' ? ((data?.areas.length ?? 0) > 1 ? 'your RTOMs' : data?.areas[0]?.rtom ?? 'your area') : rtom;
    const field = 'block w-full rounded-md border border-slate-400 bg-white px-2.5 py-2 text-sm text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-teal-700';

    return (
        <RoleGuard>
            <div className="flex h-screen overflow-hidden bg-slate-50">
                <Sidebar />
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                    <Header />
                    <main className="flex-1 overflow-y-auto p-4 md:p-6">
                        <div className="mx-auto max-w-7xl space-y-4">
                            <header className="flex flex-wrap items-end justify-between gap-4">
                                <div className="max-w-2xl">
                                    <h1 className="flex items-center gap-2 text-2xl font-extrabold tracking-tight text-slate-900"><Package className="h-6 w-6 text-teal-700" aria-hidden />Contractors & stock</h1>
                                    <p className="mt-1 text-sm text-slate-700">
                                        {data
                                            ? `${counts.all} contractor${counts.all === 1 ? '' : 's'} in ${areaName}: ${counts.ready} fully registered${counts.assumed ? `, ${counts.assumed} with an opening balance to check against a count` : ''}. View only.`
                                            : 'How each contractor of your RTOMs is registered and the material it holds in hand. View only.'}
                                    </p>
                                </div>
                                <div className="flex flex-wrap items-end gap-2">
                                    {(data?.areas.length ?? 0) > 1 && (
                                        <label className="text-sm font-semibold text-slate-900">RTOM
                                            <select value={rtom} onChange={(e) => { setRtom(e.target.value); setPicked(null); }} className={`mt-1 ${field}`}>
                                                <option value="ALL">All my RTOMs</option>
                                                {data!.areas.map((a) => <option key={a.rtom} value={a.rtom}>{a.rtom}{a.name ? ` - ${a.name}` : ''}</option>)}
                                            </select>
                                        </label>
                                    )}
                                    <label className="text-sm font-semibold text-slate-900">Find
                                        <span className="relative mt-1 block">
                                            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-600" aria-hidden />
                                            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Contractor or item" className={`${field} w-56 pl-8`} />
                                        </span>
                                    </label>
                                    <ExportCsvButton filename="contractors-of-my-area.csv" disabled={!data} getRows={exportRows} />
                                </div>
                            </header>

                            {data && (
                                <div role="group" aria-label="Show contractors" className="flex flex-wrap gap-2">
                                    {VIEWS.map((v) => (
                                        <button key={v.id} type="button" aria-pressed={view === v.id} onClick={() => setView(v.id)}
                                            className={`rounded-full border px-3 py-1.5 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${view === v.id ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-400 bg-white text-slate-900 hover:bg-slate-100'}`}>
                                            {v.label} <span className={`tabular-nums ${view === v.id ? 'text-slate-200' : 'text-slate-600'}`}>{counts[v.id]}</span>
                                        </button>
                                    ))}
                                </div>
                            )}

                            {isLoading && <div className="flex h-48 items-center justify-center text-slate-800"><Loader2 className="mr-2 h-6 w-6 animate-spin text-teal-700" />Loading the contractors of your area...</div>}
                            {error && <p role="alert" className="rounded-md border border-red-700 bg-red-50 p-3 text-sm font-semibold text-red-900">{(error as Error).message}</p>}
                            {data && all.length === 0 && (
                                <p className="rounded-md border border-slate-300 bg-white p-6 text-sm text-slate-900">No contractor is registered in {areaName} yet. Contractors appear here once they are registered under Contractors.</p>
                            )}
                            {data && all.length > 0 && shown.length === 0 && (
                                <p className="rounded-md border border-slate-300 bg-white p-6 text-sm text-slate-900">No contractor matches. Clear the search or choose All.</p>
                            )}

                            {current && (
                                <div className="grid items-start gap-4 lg:grid-cols-[minmax(17rem,22rem)_1fr]">
                                    {/* the roster: one line per contractor, its registration strip and what it holds */}
                                    <nav aria-label="Contractors" className="max-h-[45vh] overflow-y-auto rounded-lg border border-slate-300 bg-white lg:sticky lg:top-0 lg:max-h-[calc(100vh-12rem)]">
                                        <ul className="divide-y divide-slate-200">
                                            {shown.map((c) => {
                                                const on = c.contractorId === current.contractorId;
                                                const assumed = (c.assumedOpening ?? []).length;
                                                return (
                                                    <li key={c.contractorId}>
                                                        <button type="button" onClick={() => choose(c.contractorId)} aria-current={on ? 'true' : undefined}
                                                            className={`block w-full border-l-4 px-3 py-2.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-700 ${on ? 'border-l-teal-700 bg-teal-50' : 'border-l-transparent hover:bg-slate-50'}`}>
                                                            <span className="flex items-baseline justify-between gap-2">
                                                                <span className="truncate font-semibold text-slate-900">{c.name}</span>
                                                                <span className="shrink-0 text-xs font-semibold text-slate-700">{c.rtom}</span>
                                                            </span>
                                                            <span className="mt-1.5 block"><ReadinessStrip r={c.registration} /></span>
                                                            <span className="mt-1.5 flex items-center justify-between gap-2 text-xs text-slate-700">
                                                                <span>{c.items.length ? `${c.items.length} item${c.items.length === 1 ? '' : 's'} in hand` : 'Nothing in hand'}</span>
                                                                {assumed > 0 && <span className="inline-flex items-center gap-1 font-semibold text-red-800"><TriangleAlert className="h-3.5 w-3.5" aria-hidden />{assumed} to check</span>}
                                                            </span>
                                                        </button>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    </nav>

                                    <ContractorDetail key={current.contractorId} c={current} itemFilter={itemFilter} setItemFilter={setItemFilter} sectionRef={detailRef} />
                                </div>
                            )}
                        </div>
                    </main>
                </div>
            </div>
        </RoleGuard>
    );
}

function ContractorDetail({ c, itemFilter, setItemFilter, sectionRef }: { c: ContractorRow; itemFilter: string; setItemFilter: (v: string) => void; sectionRef: React.RefObject<HTMLElement | null> }) {
    const r = c.registration;
    const s = steps(r);
    const assumed = c.assumedOpening ?? [];
    const q = itemFilter.trim().toLowerCase();
    const items = q ? c.items.filter((i) => `${i.code} ${i.name}`.toLowerCase().includes(q)) : c.items;
    const th = 'px-3 py-2 text-left text-xs font-bold text-slate-800';
    const td = 'px-3 py-2 text-sm text-slate-900';
    const facts: [string, string | null][] = [
        ['Registration no.', r.registrationNumber], ['BR number', r.brNumber], ['Contact', [r.contactNumber, r.email].filter(Boolean).join(', ') || null],
        ['Registered on', day(r.registeredAt)], ['Type', r.type], ['Address', r.address],
    ];

    return (
        <section ref={sectionRef} aria-labelledby="contractor-name" className="scroll-mt-4 space-y-4">
            <div className="rounded-lg border border-slate-300 bg-white p-4 md:p-5">
                <div className="flex flex-wrap items-center gap-2">
                    <h2 id="contractor-name" className="text-xl font-extrabold text-slate-900">{c.name}</h2>
                    <span className={`rounded-full border px-2 py-0.5 text-xs font-bold ${STATUS_TONE[r.status] ?? 'border-slate-500 bg-slate-100 text-slate-900'}`}>{STATUS_TEXT[r.status] ?? r.status.replace(/_/g, ' ')}</span>
                    <span className="text-sm font-semibold text-slate-700">{c.rtom}</span>
                </div>

                {/* registration, step by step: the strip and what each step says */}
                <div className="mt-4">
                    <p className="text-sm font-semibold text-slate-900">Registration: {readyCount(r)} of 5 steps done</p>
                    <div className="mt-2"><ReadinessStrip r={r} size="lg" /></div>
                    <ol className="mt-2 grid gap-x-3 gap-y-1.5 sm:grid-cols-5">
                        {s.map((x) => (
                            <li key={x.key} className="text-xs">
                                <span className={`flex items-center gap-1 font-semibold ${x.done ? 'text-teal-900' : 'text-slate-800'}`}>
                                    {x.done ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <span className="h-2 w-2 shrink-0 rounded-full border-2 border-slate-500" aria-hidden />}
                                    {x.label}
                                </span>
                                <span className="block pl-[1.125rem] text-slate-700">{x.done ? x.note ?? 'Done' : x.note ? `Waiting (${x.note})` : 'Waiting'}</span>
                            </li>
                        ))}
                    </ol>
                </div>

                <dl className="mt-4 grid gap-x-6 gap-y-2 border-t border-slate-200 pt-4 text-sm sm:grid-cols-2 xl:grid-cols-3">
                    {facts.map(([k, v]) => (
                        <div key={k} className={k === 'Address' ? 'sm:col-span-2 xl:col-span-3' : ''}>
                            <dt className="text-xs font-semibold text-slate-700">{k}</dt>
                            <dd className="text-slate-900">{v ?? '-'}</dd>
                        </div>
                    ))}
                    <div className="sm:col-span-2 xl:col-span-3">
                        <dt className="text-xs font-semibold text-slate-700">Teams ({r.teams.length})</dt>
                        <dd className="mt-1 flex flex-wrap gap-1.5">
                            {r.teams.length === 0 ? <span className="text-slate-900">No team yet</span> : r.teams.map((t) => (
                                <span key={`${t.sltCode ?? ''}-${t.name}`} className={`rounded border px-2 py-0.5 text-xs font-semibold ${t.status === 'ACTIVE' ? 'border-slate-400 bg-white text-slate-900' : 'border-slate-300 bg-slate-100 text-slate-700'}`}>
                                    {t.sltCode ?? t.name} <span className="font-normal text-slate-700">{t.members} member{t.members === 1 ? '' : 's'}</span>
                                </span>
                            ))}
                        </dd>
                    </div>
                </dl>
            </div>

            {assumed.length > 0 && (
                <div className="rounded-lg border-2 border-red-700 bg-white p-4 md:p-5">
                    <h3 className="flex items-center gap-2 text-base font-extrabold text-red-900"><TriangleAlert className="h-5 w-5" aria-hidden />Assumed opening balances ({assumed.length})</h3>
                    <p className="mt-1 max-w-prose text-sm text-slate-800">An order was completed with more material than this contractor had on record, so the difference was taken as material the contractor already held. Count it with the contractor and correct the stock if it is wrong.</p>
                    <div className="mt-3 overflow-x-auto">
                        <table className="min-w-full">
                            <thead className="border-b border-slate-300 bg-white"><tr><th className={th}>Item</th><th className={th}>SO number</th><th className={th}>Date</th><th className={`${th} text-right`}>Quantity</th></tr></thead>
                            <tbody className="divide-y divide-slate-200">
                                {assumed.map((a, k) => (
                                    <tr key={`${a.soNum}-${a.code}-${k}`}>
                                        <td className={td}><span className="font-semibold">{a.name}</span> <span className="text-xs text-slate-700">{a.code}</span></td>
                                        <td className={`${td} font-mono text-xs`}>{a.soNum}</td>
                                        <td className={td}>{day(a.on) ?? '-'}</td>
                                        <td className={`${td} text-right font-semibold tabular-nums`}>{qty(a.quantity)} <span className="font-normal text-slate-700">{a.unit}</span></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            <div className="rounded-lg border border-slate-300 bg-white">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
                    <h3 className="text-base font-extrabold text-slate-900">Material in hand <span className="font-semibold text-slate-700">({c.items.length} item{c.items.length === 1 ? '' : 's'})</span></h3>
                    {c.items.length > 8 && (
                        <input value={itemFilter} onChange={(e) => setItemFilter(e.target.value)} placeholder="Filter items" aria-label="Filter the material of this contractor"
                            className="w-44 rounded-md border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700" />
                    )}
                </div>
                {c.items.length === 0 ? (
                    <p className="px-4 py-6 text-sm text-slate-900">This contractor holds no material. Material appears here after an issue note (MIN) from the store.</p>
                ) : (
                    // a long list (30 to 50 items) is laid out in two or three columns and scrolls in its own box
                    <div className={c.items.length > 16 ? 'max-h-[70vh] overflow-y-auto' : ''}>
                        {items.length === 0 ? (
                            <p className="px-4 py-6 text-center text-sm text-slate-900">No item matches the filter.</p>
                        ) : (
                            <ul className={`grid gap-x-6 px-4 py-1 ${items.length > 8 ? 'md:grid-cols-2' : ''} ${items.length > 24 ? '2xl:grid-cols-3' : ''}`}>
                                {items.map((i) => (
                                    <li key={i.code} className="flex items-baseline justify-between gap-3 border-b border-slate-200 py-2">
                                        <span className="min-w-0">
                                            <span className="block truncate text-sm font-medium text-slate-900" title={i.name}>{i.name}</span>
                                            <span className="block text-xs text-slate-700">{i.code}</span>
                                        </span>
                                        <span className="shrink-0 whitespace-nowrap text-right"><span className="text-base font-bold tabular-nums text-slate-900">{qty(i.quantity)}</span> <span className="text-xs text-slate-700">{i.unit}</span></span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                )}
            </div>
        </section>
    );
}
