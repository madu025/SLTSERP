"use client";

import React, { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CircleDashed, Clock, PackageCheck, PackageX, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { AFTER_INSTALL_STATUSES, materialState, type MaterialState } from "@/lib/portal-material";
import { isPortalMaterialEligible } from "@/lib/portal-material-deviation";

const API = "/api/service-orders/portal-materials";

async function send(method: "POST" | "PATCH", body: unknown) {
    const res = await fetch(API, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error?.message || json.error || json.message || "Request failed");
    return json.data;
}

export const passPortalMaterial = (orderIds: string[], verified: boolean): Promise<{ updated: number }> => send("PATCH", { orderIds, verified });

const LOOK: Record<MaterialState, { icon: typeof Clock; colour: string; text: string }> = {
    NOT_SYNCED: { icon: CircleDashed, colour: "text-slate-600 dark:text-slate-300", text: "Material not synced from the portal" },
    PROBLEM: { icon: PackageX, colour: "text-red-700 dark:text-red-300", text: "No material on the portal, or the last read failed" },
    PARTIAL: { icon: Clock, colour: "text-amber-700 dark:text-amber-300", text: "Material synced; the order was not completed yet" },
    FINAL: { icon: PackageCheck, colour: "text-emerald-700 dark:text-emerald-300", text: "Material synced after completion" },
    CHANGED: { icon: AlertTriangle, colour: "text-red-700 dark:text-red-300", text: "Material changed after it was passed" },
    VERIFIED: { icon: CheckCircle2, colour: "text-blue-700 dark:text-blue-300", text: "Material passed" },
};

interface Props {
    order: { id: string; completedDate?: string | Date | null; statusDate?: string | Date | null; sltsStatus?: string | null; portalCompletedAt?: string | Date | null; portalMaterial?: Parameters<typeof materialState>[0] };
    onOpen: () => void;
}

/** State icon, Material sync button and manual pass checkbox of an order that is past install close. */
export function PortalMaterialCell({ order, onOpen }: Props) {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const afterInstall = (AFTER_INSTALL_STATUSES as readonly string[]).includes(order.sltsStatus ?? "") || !!order.portalCompletedAt;
    if (!afterInstall || !isPortalMaterialEligible(order)) return null;

    const state = materialState(order.portalMaterial);
    const { icon: Icon, colour, text } = LOOK[state];
    const items = order.portalMaterial?.items;
    const canPass = Array.isArray(items) && items.length > 0;

    const run = async (action: () => Promise<unknown>, done: string) => {
        setBusy(true);
        try {
            await action();
            toast.success(done);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Request failed");
        } finally {
            setBusy(false);
            queryClient.invalidateQueries({ queryKey: ["service-orders"] });
        }
    };

    return (
        <span className="inline-flex items-center gap-0.5 shrink-0">
            <button type="button" onClick={onOpen} title={`${text}. Open the order to see the list.`} aria-label={text} className={colour}>
                <Icon className="w-3.5 h-3.5" />
            </button>
            <button type="button" disabled={busy} aria-label="Material sync" className="text-slate-700 dark:text-slate-200 disabled:opacity-60"
                title={busy ? "Reading the portal (up to a minute)" : "Material sync: press after the material is added in i-Shamp"}
                onClick={() => run(() => send("POST", { orderId: order.id }), "Material synced from the portal")}>
                <RefreshCw className={`w-3 h-3 ${busy ? "animate-spin" : ""}`} />
            </button>
            {canPass && (
                <input type="checkbox" checked={state === "VERIFIED"} disabled={busy} aria-label="Material passed" title="Tick when the material is checked"
                    onChange={(e) => run(() => passPortalMaterial([order.id], e.target.checked), e.target.checked ? "Material passed" : "Pass removed")} />
            )}
        </span>
    );
}
