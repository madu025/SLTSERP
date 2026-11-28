"use client";

import { Info } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

interface Contractor {
    id: string;
    name: string;
    teams?: Array<{ id: string; name: string; sltCode?: string }>;
}

interface OrderAssignmentSectionProps {
    assignmentType: 'CONTRACTOR' | 'DIRECT_TEAM';
    onAssignmentTypeChange: (type: 'CONTRACTOR' | 'DIRECT_TEAM') => void;
    selectedContractorId: string;
    onContractorChange: (id: string) => void;
    selectedTeamId: string;
    onTeamChange: (id: string) => void;
    directTeamName: string;
    onDirectTeamNameChange: (name: string) => void;
    contractors: Contractor[];
}

export function OrderAssignmentSection({
    assignmentType,
    onAssignmentTypeChange,
    selectedContractorId,
    onContractorChange,
    selectedTeamId,
    onTeamChange,
    directTeamName,
    onDirectTeamNameChange,
    contractors
}: OrderAssignmentSectionProps) {
    const selectedContractor = contractors.find(c => c.id === selectedContractorId);
    const availableTeams = selectedContractor?.teams || [];

    return (
        <div className="space-y-1.5">
            <div className="inline-flex rounded border border-slate-300 dark:border-slate-700 text-xs" role="group" aria-label="Who did the work">
                <button
                    type="button"
                    onClick={() => onAssignmentTypeChange('CONTRACTOR')}
                    aria-pressed={assignmentType === 'CONTRACTOR'}
                    className={cn(
                        "px-2.5 py-1 font-semibold rounded-l",
                        assignmentType === 'CONTRACTOR'
                            ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                            : "bg-white text-slate-800 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-200"
                    )}
                >
                    Contractor
                </button>
                <button
                    type="button"
                    onClick={() => onAssignmentTypeChange('DIRECT_TEAM')}
                    aria-pressed={assignmentType === 'DIRECT_TEAM'}
                    className={cn(
                        "px-2.5 py-1 font-semibold rounded-r border-l border-slate-300 dark:border-slate-700",
                        assignmentType === 'DIRECT_TEAM'
                            ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                            : "bg-white text-slate-800 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-200"
                    )}
                >
                    Direct team
                </button>
            </div>

            {assignmentType === 'CONTRACTOR' ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div className="space-y-1 min-w-0">
                        <Label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Contractor</Label>
                        <Select value={selectedContractorId} onValueChange={onContractorChange}>
                            <SelectTrigger className="w-full h-8 border-slate-300 dark:border-slate-700 text-sm bg-white dark:bg-slate-900">
                                <SelectValue placeholder="Select Contractor" />
                            </SelectTrigger>
                            <SelectContent className="max-h-[200px]">
                                {contractors.map(c => (
                                    <SelectItem key={c.id} value={c.id} className="text-sm">{c.name}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>

                    <div className="space-y-1 min-w-0">
                        <Label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Team</Label>
                        <Select value={selectedTeamId} onValueChange={onTeamChange} disabled={!selectedContractorId}>
                            <SelectTrigger className="w-full h-8 border-slate-300 dark:border-slate-700 text-sm bg-white dark:bg-slate-900">
                                <SelectValue placeholder={availableTeams.length > 0 ? "Select Team" : "No Teams found"} />
                            </SelectTrigger>
                            <SelectContent className="max-h-[200px]">
                                {availableTeams.map(t => (
                                    <SelectItem key={t.id} value={t.id} className="text-xs">
                                        {t.name} {t.sltCode ? `(${t.sltCode})` : ""}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        {selectedTeamId && availableTeams.find(t => t.id === selectedTeamId) && !availableTeams.find(t => t.id === selectedTeamId)?.sltCode && (
                            <div className="flex items-center gap-1 text-xs text-red-700 dark:text-red-400 mt-0.5 leading-none">
                                <Info className="w-2.5 h-2.5" />
                                <span>Team lacks SLT Verification Code</span>
                            </div>
                        )}
                    </div>
                </div>
            ) : (
                <div className="space-y-1 min-w-0">
                    <Label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Direct team name</Label>
                    <Input
                        placeholder="e.g. SLT Maintenance Team A"
                        value={directTeamName}
                        onChange={(e) => onDirectTeamNameChange(e.target.value)}
                        className="h-8 text-sm bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700"
                    />
                </div>
            )}
        </div>
    );
}
