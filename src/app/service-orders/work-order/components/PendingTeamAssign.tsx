"use client";

import React from "react";
import { Check, ChevronDown } from "lucide-react";
import { ServiceOrder } from "@/types/service-order";
import { Contractor } from "@/types/service-order/order-action.types";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** A portal task name is not a team: an equipment serial (digits only), the portal's empty "-- Select Team --", or a work type. */
const GENERIC_TASK_NAMES = [
    "CONSTRUCT_OSP", "RECONSTRUCT_OSP", "MODIFY-LOCATION", "MODIFY_LOCATION",
    "SERVICE_MODIFY", "SERVICE-MODIFY", "MAINTAIN_OSP", "MAINTAIN-OSP",
    "FAULT_REPAIR", "CONSTRUCT", "RECONSTRUCT", "OSP", "REPAIR",
    "INSTALL", "NEW_CONNECTION", "UPGRADE", "CHANGE_LOCATION", "LOCATION_CHANGE",
];

function isGenericTaskName(name?: string | null): boolean {
    if (!name) return true;
    const u = name.trim().toUpperCase();
    if (/^\d{6,}$/.test(u) || u.startsWith("--")) return true;
    if (u.includes("/")) return false;
    return GENERIC_TASK_NAMES.some((p) => u === p || u.startsWith(p));
}

function extractSltCode(teamObj?: { sltCode?: string | null; name?: string | null } | null, directTeam?: string | null): string | null {
    if (teamObj?.sltCode) return teamObj.sltCode;
    if (teamObj?.name) {
        const parts = teamObj.name.split("-");
        if (parts.length > 1 && parts[0].trim().toUpperCase().includes("_T")) return parts[0].trim();
    }
    if (directTeam && !isGenericTaskName(directTeam)) {
        const raw = directTeam.split("/")[0].trim();
        const parts = raw.split("-");
        if (parts.length > 1 && parts[0].trim().toUpperCase().includes("_T")) return parts[0].trim();
        return raw;
    }
    return null;
}

interface Props {
    order: ServiceOrder;
    contractors: Contractor[];
    rowIndex: number;
    /** Same values the sheet saves: "" clears, "CUSTOM:name", or "contractorId|teamId". */
    onAssign: (value: string) => void;
    status: React.ReactNode;
}

/** Who does the work: the contractor team, chosen from the order's contractors (or a typed team name). */
export function PendingTeamAssign({ order, contractors, rowIndex, onAssign, status }: Props) {
    const selectedContractor = contractors.find((c) => c.id === order.contractorId);
    const selectedTeam = selectedContractor?.teams?.find((t) => t.id === order.teamId) || (order.team ? { id: order.team.id, name: order.team.name } : null);
    const contractorName = selectedContractor?.name || order.contractor?.name;
    const teamName = selectedTeam?.name || order.team?.name;

    let label: string | null = null;
    let synced = false;
    const code = extractSltCode(selectedTeam || order.team, order.directTeam);
    if (code) {
        label = code;
        if (order.directTeam && !isGenericTaskName(order.directTeam)) synced = true;
    } else if (contractorName) {
        label = teamName ? `${contractorName} - ${teamName}` : contractorName;
    } else if (teamName) {
        label = teamName;
    } else if (order.directTeam && !isGenericTaskName(order.directTeam)) {
        label = order.directTeam.split("/")[0].trim();
        synced = true;
    }
    const tooltip = contractorName ? (teamName ? `${contractorName} (${teamName})` : contractorName) : (label ?? "No team yet");

    return (
        <div className="relative min-w-0" data-row-index={rowIndex} data-field="contractorId">
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <button
                        type="button"
                        title={tooltip}
                        className={`flex w-full min-w-0 items-center justify-between gap-1 rounded-md border px-2 py-1.5 text-left text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700 ${
                            label
                                ? synced
                                    ? "border-indigo-200 bg-indigo-50 text-indigo-900 hover:bg-indigo-100 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-200"
                                    : "border-blue-200 bg-blue-50 text-blue-900 hover:bg-blue-100 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-200"
                                : "border-dashed border-slate-400 bg-transparent text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                        }`}
                    >
                        <span className="truncate">{label ?? "Assign a team"}</span>
                        <ChevronDown className="h-3 w-3 shrink-0 opacity-60" aria-hidden />
                    </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="max-h-80 w-60 overflow-y-auto p-1" align="start">
                    <DropdownMenuLabel className="px-2 py-1 text-xs text-muted-foreground">Assign a contractor team</DropdownMenuLabel>
                    <DropdownMenuSeparator className="my-1" />
                    <DropdownMenuItem onClick={() => onAssign("")} className="h-auto min-h-0 px-2 py-1 text-xs">
                        <span className="italic text-muted-foreground">Clear the team</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onClick={() => {
                            const customName = prompt("Enter the team name:");
                            if (customName !== null && customName.trim()) onAssign(`CUSTOM:${customName.trim()}`);
                        }}
                        className="h-auto min-h-0 px-2 py-1 text-xs font-bold text-indigo-700 dark:text-indigo-300"
                    >
                        + Type a team name
                    </DropdownMenuItem>
                    {contractors.map((c) => {
                        const contractorPicked = order.contractorId === c.id;
                        if (c.teams && c.teams.length > 0) {
                            const teamPicked = c.teams.some((t) => t.id === order.teamId);
                            return (
                                <DropdownMenuSub key={c.id}>
                                    <DropdownMenuSubTrigger
                                        onClick={() => onAssign(`${c.id}|${c.teams?.[0]?.id || ""}`)}
                                        className={`flex h-auto min-h-0 items-center justify-between px-2 py-1 text-xs ${contractorPicked || teamPicked ? "bg-blue-50 font-bold text-blue-900 dark:bg-blue-950/50 dark:text-blue-200" : ""}`}
                                    >
                                        <span className="flex items-center gap-1.5 truncate">
                                            {(contractorPicked || teamPicked) && <Check className="h-3.5 w-3.5 shrink-0 text-blue-700" aria-hidden />}
                                            <span className="truncate">{c.name}</span>
                                        </span>
                                    </DropdownMenuSubTrigger>
                                    <DropdownMenuSubContent className="max-h-60 overflow-y-auto p-1">
                                        {c.teams.map((t) => {
                                            const picked = order.teamId === t.id;
                                            const teamCode = t.sltCode || (t.name.includes("-") ? t.name.split("-")[0].trim() : t.name);
                                            return (
                                                <DropdownMenuItem
                                                    key={t.id}
                                                    onClick={() => onAssign(`${c.id}|${t.id}`)}
                                                    className={`flex h-auto min-h-0 items-center justify-between gap-2 px-2 py-1.5 text-xs ${picked ? "bg-blue-100 font-bold text-blue-900 dark:bg-blue-900/60 dark:text-blue-100" : ""}`}
                                                >
                                                    <span className="flex items-center gap-1.5 truncate">
                                                        {picked && <Check className="h-3.5 w-3.5 shrink-0 text-blue-700" aria-hidden />}
                                                        <span className="font-mono font-bold text-amber-800 dark:text-amber-300">{teamCode}</span>
                                                        <span className="truncate text-muted-foreground">({t.name})</span>
                                                    </span>
                                                </DropdownMenuItem>
                                            );
                                        })}
                                    </DropdownMenuSubContent>
                                </DropdownMenuSub>
                            );
                        }
                        return (
                            <DropdownMenuItem
                                key={c.id}
                                onClick={() => onAssign(`${c.id}|`)}
                                className={`flex h-auto min-h-0 items-center justify-between px-2 py-1 text-xs ${contractorPicked ? "bg-blue-100 font-bold text-blue-900 dark:bg-blue-900/60 dark:text-blue-100" : ""}`}
                            >
                                <span className="flex items-center gap-1.5 truncate">
                                    {contractorPicked && <Check className="h-3.5 w-3.5 shrink-0 text-blue-700" aria-hidden />}
                                    <span>{c.name}</span>
                                </span>
                                <span className="ml-2 shrink-0 text-[11px] text-muted-foreground">no teams</span>
                            </DropdownMenuItem>
                        );
                    })}
                </DropdownMenuContent>
            </DropdownMenu>
            {status}
        </div>
    );
}
