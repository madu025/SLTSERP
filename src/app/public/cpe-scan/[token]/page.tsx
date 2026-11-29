"use client";

import { use, useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Flashlight, FlashlightOff, Loader2, ScanLine, Send, XCircle } from "lucide-react";
import { normalizeSerial, serialFormatProblem } from "@/lib/cpe-serial-rules";

/**
 * The phone side of "Scan with phone" (CPE serials). Opened from the QR code on the computer; the camera keeps reading and every new serial
 * goes to the computer. One serial (an order field) ends the scan; a batch (an SLT receipt) keeps going until the computer closes it.
 * Scans wait in a queue and are sent one after another, so a fast run of boxes loses none; a weak signal is tried again.
 */
type Info = { label: string; mode: "single" | "batch"; closed: boolean; items: string[]; expiresAt?: string; max?: number };
type Last = { text: string; tone: "ok" | "warn" | "bad"; note: string };

function feedback(ok: boolean) {
    try {
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new Ctx();
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = ok ? 1200 : 300;
        g.gain.value = 0.15;
        o.connect(g); g.connect(ctx.destination);
        o.start(); o.stop(ctx.currentTime + (ok ? 0.12 : 0.35));
        o.onended = () => ctx.close();
    } catch { /* no sound */ }
    try { navigator.vibrate?.(ok ? 80 : [120, 80, 120]); } catch { /* no vibration */ }
}

const minutesLeft = (expiresAt: string | undefined, now: number) => (expiresAt ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 60_000)) : null);

export default function PhoneScanPage({ params }: { params: Promise<{ token: string }> }) {
    const { token } = use(params);
    const [info, setInfo] = useState<Info | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [camError, setCamError] = useState<string | null>(null);
    const [sent, setSent] = useState<string[]>([]);
    const [last, setLast] = useState<Last | null>(null);
    const [typed, setTyped] = useState("");
    const [done, setDone] = useState<string | null>(null);
    const [waiting, setWaiting] = useState(0);
    const [torch, setTorch] = useState<{ available: boolean; on: boolean }>({ available: false, on: false });
    const [now, setNow] = useState(() => Date.now());
    const videoRef = useRef<HTMLVideoElement>(null);
    const controlsRef = useRef<{ stop: () => void; switchTorch?: (on: boolean) => Promise<void> } | null>(null);
    const sentRef = useRef<Set<string>>(new Set());
    const queue = useRef<string[]>([]);
    const running = useRef(false);
    const doneRef = useRef(false);
    const recent = useRef<{ text: string; at: number }>({ text: "", at: 0 });

    const finish = useCallback((message: string) => { doneRef.current = true; queue.current = []; setWaiting(0); setDone(message); }, []);

    useEffect(() => {
        fetch(`/api/public/cpe-scan/${encodeURIComponent(token)}`)
            .then(async (r) => {
                const b = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(b.error || "This scan link does not work");
                const d = b.data as Info;
                setInfo(d); setSent(d.items); d.items.forEach((s) => sentRef.current.add(s));
                if (d.closed) finish("This scan is finished on the computer");
            })
            .catch((e) => setError(e instanceof Error ? e.message : "This scan link does not work"));
    }, [token, finish]);

    // send the queue one serial at a time; a lost connection is tried again three times before the serial is shown as not sent
    const pump = useCallback(async () => {
        if (running.current) return;
        running.current = true;
        try {
            while (queue.current.length && !doneRef.current) {
                const serial = queue.current[0];
                let result: { ok: boolean; status?: number; body?: { error?: string; data?: { added?: string[]; refused?: { reason: string }[]; closed?: boolean; full?: boolean; total?: number } } } = { ok: false };
                for (let attempt = 0; attempt < 4; attempt++) {
                    try {
                        const r = await fetch(`/api/public/cpe-scan/${encodeURIComponent(token)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serials: [serial] }) });
                        result = { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
                        if (r.status !== 429 && r.status < 500) break;
                    } catch { result = { ok: false }; }
                    await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
                }
                queue.current.shift();
                setWaiting(queue.current.length);
                if (!result.ok) {
                    feedback(false);
                    setLast({ text: serial, tone: "bad", note: result.body?.error || (result.status ? "Not sent" : "No connection; scan it again") });
                    if (result.status === 404 || result.status === 409) finish(result.body?.error || "This scan is finished on the computer");
                    continue;
                }
                const d = result.body?.data ?? {};
                if (d.added?.length) {
                    sentRef.current.add(serial);
                    setSent((s) => [...s, serial]);
                    setLast({ text: serial, tone: "ok", note: "Sent to the computer" });
                    feedback(true);
                } else if (d.refused?.length) {
                    setLast({ text: serial, tone: "bad", note: d.refused[0].reason });
                    feedback(false);
                } else {
                    sentRef.current.add(serial);
                    setLast({ text: serial, tone: "warn", note: "Already sent" });
                }
                if (d.closed) finish("Done: the serial is on the computer");
                else if (d.full) finish(`The list is full (${d.total}). Save it on the computer and start a new scan.`);
            }
        } finally {
            running.current = false;
        }
    }, [token, finish]);

    const take = useCallback((raw: string) => {
        if (doneRef.current) return;
        const serial = normalizeSerial(raw);
        if (!serial) return;
        const at = Date.now();
        if (recent.current.text === serial && at - recent.current.at < 3000) return;
        recent.current = { text: serial, at };
        const problem = serialFormatProblem(serial);
        if (problem) { setLast({ text: serial.slice(0, 40), tone: "bad", note: `Not a serial: ${problem}` }); feedback(false); return; }
        if (sentRef.current.has(serial) || queue.current.includes(serial)) { setLast({ text: serial, tone: "warn", note: "Already sent" }); return; }
        queue.current.push(serial);
        setWaiting(queue.current.length);
        void pump();
    }, [pump]);

    // the computer may finish the scan (or it may expire): check now and then, and count the minutes down
    useEffect(() => {
        if (!info || done) return;
        const id = setInterval(async () => {
            setNow(Date.now());
            try {
                const r = await fetch(`/api/public/cpe-scan/${encodeURIComponent(token)}`);
                const b = await r.json().catch(() => ({}));
                if (r.status === 404) finish(b.error || "This scan link has expired");
                else if (r.ok && b.data?.closed) finish("This scan is finished on the computer");
            } catch { /* try again */ }
        }, 5000);
        return () => clearInterval(id);
    }, [info, done, token, finish]);

    // keep the screen on while scanning
    useEffect(() => {
        if (!info || done) return;
        let lock: { release: () => Promise<void> } | null = null;
        const ask = async () => {
            try { lock = await (navigator as unknown as { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock?.request("screen") ?? null; } catch { /* not offered */ }
        };
        void ask();
        const again = () => { if (document.visibilityState === "visible") void ask(); };
        document.addEventListener("visibilitychange", again);
        return () => { document.removeEventListener("visibilitychange", again); lock?.release().catch(() => undefined); };
    }, [info, done]);

    // the camera keeps reading until the scan is done
    useEffect(() => {
        if (!info || done) return;
        let stopped = false;
        (async () => {
            try {
                if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser cannot use the camera here (it needs HTTPS). Type the serial below.");
                const { BrowserMultiFormatReader } = await import("@zxing/browser");
                const reader = new BrowserMultiFormatReader();
                const c = await reader.decodeFromConstraints({ video: { facingMode: { ideal: "environment" } } }, videoRef.current!, (result) => {
                    if (result && !stopped) take(result.getText());
                });
                controlsRef.current = c;
                if (stopped) c.stop();
                else setTorch({ available: typeof c.switchTorch === "function", on: false });
            } catch (e) {
                setCamError(e instanceof Error && /Permission|NotAllowed/i.test(e.name + e.message) ? "Camera permission was refused. Allow the camera for this page, or type the serial below." : (e instanceof Error ? e.message : "Could not open the camera"));
            }
        })();
        return () => { stopped = true; controlsRef.current?.stop(); controlsRef.current = null; };
    }, [info, done, take]);

    const toggleTorch = async () => {
        const next = !torch.on;
        try { await controlsRef.current?.switchTorch?.(next); setTorch({ available: true, on: next }); } catch { setTorch({ available: false, on: false }); }
    };

    if (error) {
        return (
            <main className="flex min-h-screen items-center justify-center bg-slate-100 p-4">
                <div className="w-full max-w-sm rounded-lg border border-red-700 bg-white p-5 text-center">
                    <XCircle className="mx-auto h-10 w-10 text-red-700" />
                    <p className="mt-2 text-base font-bold text-slate-900">{error}</p>
                </div>
            </main>
        );
    }
    if (!info) return <main className="flex min-h-screen items-center justify-center bg-slate-100 text-slate-800"><Loader2 className="mr-2 h-5 w-5 animate-spin" />Opening...</main>;

    const left = minutesLeft(info.expiresAt, now);
    const tone = { ok: "border-emerald-700 bg-emerald-50 text-emerald-900", warn: "border-amber-600 bg-amber-50 text-amber-950", bad: "border-red-700 bg-red-50 text-red-900" };
    return (
        <main className="min-h-screen bg-slate-100 p-3 text-slate-900">
            <div className="mx-auto max-w-md space-y-3">
                <header className="rounded-lg bg-slate-900 p-3 text-white">
                    <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">SLTS Nexus · Scan with phone</p>
                        {!done && left !== null && <p className="text-xs font-semibold text-slate-200">{left} min left</p>}
                    </div>
                    <h1 className="text-lg font-bold text-white">{info.label}</h1>
                    <p className="text-sm text-slate-200">{info.mode === "batch" ? "Scan the serials one after another. Each one goes to the computer." : "Scan one serial. It goes to the computer."}</p>
                    {info.mode === "batch" && <p data-testid="phone-sent-count" className="mt-2 text-2xl font-extrabold text-emerald-400">{sent.length} sent{waiting ? <span className="ml-2 text-sm font-semibold text-amber-300">({waiting} sending...)</span> : null}</p>}
                </header>

                {done ? (
                    <div className="rounded-lg border border-emerald-700 bg-white p-5 text-center">
                        <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-700" />
                        <p className="mt-2 text-base font-bold text-slate-900">{sent.length ? `${sent.length} serial${sent.length === 1 ? "" : "s"} sent to the computer` : done}</p>
                        {sent.length > 0 && <p className="mt-1 text-sm text-slate-800">{done}</p>}
                        <p className="mt-1 text-sm text-slate-700">You can close this page.</p>
                    </div>
                ) : (
                    <div className="relative overflow-hidden rounded-lg bg-slate-950">
                        <video ref={videoRef} className="aspect-[3/4] w-full object-cover" muted playsInline />
                        <div className="pointer-events-none absolute inset-x-8 top-1/2 h-24 -translate-y-1/2 rounded-md border-2 border-emerald-400" />
                        {torch.available && (
                            <button type="button" onClick={toggleTorch} aria-pressed={torch.on} aria-label={torch.on ? "Turn the light off" : "Turn the light on"}
                                className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-md bg-slate-950/80 px-3 py-2 text-sm font-bold text-white">
                                {torch.on ? <FlashlightOff className="h-4 w-4" /> : <Flashlight className="h-4 w-4" />}{torch.on ? "Light off" : "Light"}
                            </button>
                        )}
                        <p className="absolute inset-x-0 bottom-0 bg-slate-950/80 p-2 text-center text-sm font-semibold text-white"><ScanLine className="mr-1 inline h-4 w-4" />Point at the barcode or QR code</p>
                    </div>
                )}

                {camError && !done && <p role="alert" className="rounded border border-amber-600 bg-amber-50 p-2 text-sm font-semibold text-amber-950">{camError}</p>}

                {last && (
                    <p role="status" aria-live="polite" className={`rounded border p-3 text-base font-semibold ${tone[last.tone]}`}>
                        <span className="block break-all font-mono text-lg">{last.text}</span>
                        <span className="text-sm">{last.note}</span>
                    </p>
                )}

                {!done && (
                    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); take(typed); setTyped(""); }}>
                        <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Or type the serial" autoComplete="off" spellCheck={false} aria-label="Type the serial"
                            className="min-w-0 flex-1 rounded-md border border-slate-400 bg-white px-3 py-2 font-mono text-base uppercase text-slate-900 placeholder:normal-case placeholder:text-slate-500" />
                        <button type="submit" className="inline-flex items-center rounded-md bg-blue-700 px-3 py-2 text-sm font-bold text-white hover:bg-blue-800"><Send className="mr-1 h-4 w-4" />Send</button>
                    </form>
                )}

                {sent.length > 0 && (
                    <section className="rounded-lg border border-slate-300 bg-white p-3">
                        <h2 className="text-sm font-bold text-slate-900">Sent to the computer ({sent.length})</h2>
                        <ol className="mt-1 max-h-64 space-y-0.5 overflow-y-auto text-sm">
                            {[...sent].reverse().map((s, i) => <li key={s} className="font-mono text-slate-800">{sent.length - i}. {s}</li>)}
                        </ol>
                    </section>
                )}
            </div>
        </main>
    );
}
