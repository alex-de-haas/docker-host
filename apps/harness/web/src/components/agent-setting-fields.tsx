"use client";

import { useId, type ReactNode } from "react";
import { ChevronDown, Loader2, LockKeyhole } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldTitle } from "@/components/ui/field";
import type { ModelCatalog } from "@/lib/assistant-api";

type SettingOption = { value: string; label: ReactNode; disabled?: boolean };
type SettingFieldProps = {
  label: string;
  triggerLabel?: string;
  readOnlyLabel?: string;
  value: string;
  displayValue: ReactNode;
  options?: SettingOption[];
  disabled?: boolean;
  preserveFocus?: boolean;
  loading?: boolean;
  description?: ReactNode;
  menuStatus?: ReactNode;
  onOpen?: () => void;
  onChange?: (value: string) => void;
};

export function AgentSettingField({ label, triggerLabel, readOnlyLabel, value, displayValue, options, disabled, preserveFocus, loading,
  description, menuStatus, onOpen, onChange }: SettingFieldProps) {
  const valueId = useId();
  // Radix returns focus to the trigger after a selection closes its menu.
  const focusableWhileDisabled = disabled && preserveFocus;
  return <Field className="min-w-0 gap-2">
    <FieldTitle>{label}</FieldTitle>
    {onChange ? <DropdownMenu onOpenChange={open => { if (open) onOpen?.(); }}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" aria-label={triggerLabel ?? label} aria-describedby={valueId}
          disabled={disabled && !focusableWhileDisabled} aria-disabled={focusableWhileDisabled || undefined}
          onPointerDown={event => { if (focusableWhileDisabled) event.preventDefault(); }}
          onKeyDown={event => {
            if (focusableWhileDisabled && ["Enter", " ", "ArrowDown"].includes(event.key)) event.preventDefault();
          }}
          className="h-9 w-full min-w-0 justify-between gap-2 px-3 aria-disabled:opacity-45">
          <span id={valueId} className="min-w-0 truncate">{displayValue}</span>
          {loading ? <Loader2 className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            : <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="max-h-72 min-w-[var(--radix-dropdown-menu-trigger-width)] max-w-[calc(100vw-2rem)] overflow-y-auto">
        <DropdownMenuRadioGroup value={value}>
          {options?.map(option => <DropdownMenuRadioItem key={option.value} value={option.value} disabled={disabled || option.disabled}
            onSelect={() => onChange(option.value)}>{option.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {menuStatus}
      </DropdownMenuContent>
    </DropdownMenu> : <div role="group" aria-label={readOnlyLabel ?? label}
      className="flex min-h-9 min-w-0 items-center justify-between gap-2 rounded-md border bg-background px-3 py-1 text-sm">
      <span className="wrap-anywhere">{displayValue}</span>
      <LockKeyhole className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    </div>}
    {description && <FieldDescription>{description}</FieldDescription>}
  </Field>;
}

type Selection = { model: string | null; reasoningEffort: string | null };
const defaultOption = "__default__";

export function modelSelectionLabels(catalog: ModelCatalog | null, selection: Selection) {
  const model = catalog?.models.find(candidate => candidate.id === (selection.model ?? catalog.defaultModel));
  const effort = model?.efforts.find(candidate => candidate.id === selection.reasoningEffort);
  const modelLabel = selection.model
    ? catalog && (!model || model.unavailableReason) ? `${model?.label ?? selection.model} (unavailable)` : model?.label ?? selection.model
    : model && !model.unavailableReason ? `${model.label} (default)` : "Agent default";
  const effortLabel = selection.reasoningEffort
    ? effort?.label ?? (catalog ? `${selection.reasoningEffort} (unavailable)` : selection.reasoningEffort)
    : "Default effort";
  return { modelLabel, effortLabel };
}

export function effortFallbackNotice(previous: string | null | undefined, current: string | null) {
  return previous && current === null ? `Reasoning effort ${previous} is unavailable for this model. Using the default effort.` : null;
}

type ModelEffortProps = {
  catalog: ModelCatalog | null;
  selection: Selection;
  disabled?: boolean;
  loading?: boolean;
  savingField?: "model" | "effort" | null;
  requireModel?: boolean;
  modelDescription?: ReactNode;
  onModelChange: (model: string | null) => void;
  onEffortChange: (effort: string | null) => void;
};

export function ModelEffortFields({ catalog, selection, disabled, loading, savingField, requireModel, modelDescription,
  onModelChange, onEffortChange }: ModelEffortProps) {
  const model = catalog?.models.find(candidate => candidate.id === (selection.model ?? (requireModel ? null : catalog.defaultModel)));
  const { modelLabel, effortLabel } = modelSelectionLabels(catalog, selection);
  const efforts = model?.efforts ?? [];
  const modelOptions: SettingOption[] = requireModel ? [] : [{ value: defaultOption, label: "Agent default" }];
  for (const candidate of catalog?.models ?? []) {
    modelOptions.push({
      value: candidate.id,
      label: candidate.unavailableReason ? `${candidate.label} — ${candidate.unavailableReason}` : candidate.label,
      disabled: !!candidate.unavailableReason,
    });
  }
  return <>
    <AgentSettingField label="Model" value={selection.model ?? defaultOption} displayValue={requireModel && !selection.model ? "Choose a model" : modelLabel}
      options={modelOptions} disabled={disabled || !catalog} preserveFocus={savingField === "model"} loading={loading} description={modelDescription}
      onChange={value => onModelChange(value === defaultOption ? null : value)} />
    <AgentSettingField label="Reasoning effort" value={selection.reasoningEffort ?? defaultOption} displayValue={effortLabel}
      options={[{ value: defaultOption, label: "Default effort" }, ...efforts.map(effort => ({ value: effort.id, label: effort.label }))]}
      disabled={disabled || !catalog || !!model?.unavailableReason || (!efforts.length && selection.reasoningEffort === null)}
      preserveFocus={savingField === "effort"}
      loading={loading} description={model && !model.unavailableReason && !efforts.length ? "This model does not offer reasoning levels." : undefined}
      onChange={value => onEffortChange(value === defaultOption ? null : value)} />
  </>;
}
