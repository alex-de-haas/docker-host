"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { StorageMaintenancePolicy as Policy, StorageMaintenanceTrigger as Trigger } from "@hosty-sdk/app/providers";
import { Button } from "@/components/ui/button";
import { useShellActions, useShellState } from "../shell-context";
import { fetchCore } from "../core-transport.js";
import { CoreRequestError, isAuthRequiredRedirectError, redirectToCoreLoginIfAuthRequired } from "../core-api";
import { InlineError } from "../ui";
import { formatStorageBytes } from "./storage-data";

type Row = { appId: string; installationId: string; groupId: string; appLabel: string; groupLabel: string;
  triggers: Trigger[]; policy: Policy | null; recommendedPolicy?: Policy | null; revision: string;
  lastRun?: { at: string; state: string; reason?: string; removedFiles?: number; removedBytes?: number } | null };
type Listing = { version: 1; policies: Row[]; canManage: boolean };
type Preview = { state: "eligible" | "no_candidates" | "blocked" | "protected" | "disabled";
  eligibleFiles: number | null; eligibleBytes: number | null; reason?: string | null; measuredAt?: string | null;
  protectedFiles?: number | null; busyFiles?: number | null; wantedFiles?: number | null };
type Field = [keyof Policy, string, number, number, Trigger?];
const fields: Field[] = [
  ["intervalMinutes", "Check every (minutes)", 60, 10080], ["maxFiles", "Maximum files per run", 1, 4096],
  ["maxBytes", "Maximum bytes per run", 1, 8589934592], ["minAgeHours", "Minimum age (hours)", 1, 8760, "age"],
  ["highBytes", "Start above group size (bytes)", 1, 2 ** 50, "size"], ["lowBytes", "Reduce group to (bytes)", 0, 2 ** 50, "size"],
  ["pressureLowBytes", "Start below free space (bytes)", 0, 2 ** 50, "pressure"], ["pressureHighBytes", "Recover free space to (bytes)", 1, 2 ** 50, "pressure"],
  ["keepGenerations", "Generations to retain", 1, 512, "generations"],
];
const defaultDraft: Policy = { intervalMinutes: 1440, maxFiles: 128, maxBytes: 67108864 };
const words = (text: string) => text.replaceAll("_", " ").replaceAll("-", " ");
const rowKey = (row: Row) => JSON.stringify([row.appId, row.installationId, row.groupId]);

async function policyResponse<T>(response: Response, coreOrigin: string, signal: AbortSignal) {
  signal.throwIfAborted();
  redirectToCoreLoginIfAuthRequired(response, coreOrigin);
  const body = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok) {
    const error = body?.error ?? body;
    throw new CoreRequestError(error?.message ?? error?.code ?? `Core returned ${response.status}.`,
      error?.code ?? null, response.status, body);
  }
  if (!body) throw new Error("Core did not return the policy response.");
  return body as T;
}

function PolicyEditor({ row, canManage, loading, reload, onSaved }: {
  row: Row; canManage: boolean; loading: boolean; reload: () => void; onSaved: (updated: Row) => void;
}) {
  const { coreOrigin, sendCsrfJson } = useShellActions();
  const [draft, setDraft] = useState<Partial<Policy> | null>(null);
  const [review, setReview] = useState<{ revision: string; result: Preview } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const values = (canManage ? draft : null) ?? row.policy ?? row.recommendedPolicy ?? defaultDraft;
  const availableFields = fields.filter(([, , , , trigger]) => !trigger || row.triggers.includes(trigger));
  const preview = review?.revision === row.revision ? review.result : null;
  const canSave = preview !== null && ["eligible", "no_candidates", "protected", "blocked"].includes(preview.state);

  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const action = ((event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value ?? "preview";
    if (request.current || loading || (action !== "preview" && !canManage)
      || (action === "save" && !canSave) || (action === "disable" && !row.policy)) return;
    const current = new AbortController();
    request.current = current;
    const signal = current.signal;
    setBusy(true);
    setReview(null);
    setError("");
    try {
      const url = coreOrigin + "/api/storage/apps/" + encodeURIComponent(row.appId) + "/policies/" + encodeURIComponent(row.groupId);
      const policy = action === "disable" ? null : canManage
        ? Object.fromEntries(availableFields.flatMap(([key]) => values[key] == null ? [] : [[key, values[key]]]))
        : row.policy;
      const response = await sendCsrfJson(url + (action === "preview" ? "/preview" : ""), {
        installationId: row.installationId, revision: row.revision, policy,
      }, action === "preview" ? "POST" : "PUT", signal);
      if (action === "preview") {
        setReview({ revision: row.revision, result: await policyResponse<Preview>(response, coreOrigin, signal) });
      } else {
        const updated = await policyResponse<Row>(response, coreOrigin, signal);
        if (rowKey(updated) !== rowKey(row) || !updated.revision) throw new Error("Core returned a policy for a different installation or group.");
        onSaved(updated);
        setDraft(null);
      }
    } catch (cause) {
      if (signal.aborted || isAuthRequiredRedirectError(cause)) return;
      if (cause instanceof CoreRequestError && (cause.code === "storage_policy_revision_changed" || cause.code === "storage_installation_changed")) {
        reload();
        setError("This policy changed. Preview your draft again before saving.");
      } else {
        setError(cause instanceof Error ? cause.message : "Could not update this policy.");
      }
    } finally {
      if (request.current === current && !signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return <form onSubmit={submit} className="space-y-3 border-t py-3">
    <h4 className="text-sm font-medium">{row.appLabel} · {row.groupLabel}</h4>
    <p className="text-xs">{row.policy ? "Automatic cleanup enabled" : "Automatic cleanup off"}</p>
    {row.lastRun && <p className="text-xs">Last run · {new Date(row.lastRun.at).toLocaleString()} · {words(row.lastRun.state)}{row.lastRun.reason && " · " + words(row.lastRun.reason)}{row.lastRun.removedBytes != null && " · " + formatStorageBytes(row.lastRun.removedBytes) + " removed"}</p>}
    <fieldset disabled={busy || loading || !canManage} className="grid gap-3 sm:grid-cols-2">
      {availableFields.map(([key, label, min, max, trigger]) =>
        <label key={key} className="grid gap-1 text-xs">{label}
          <input className="rounded border bg-background p-2 tabular-nums" type="number" step="1" required={!trigger} min={min} max={max}
            value={values[key] ?? ""} placeholder={trigger ? "Off" : undefined} onChange={event => {
              const value = event.target.value;
              setDraft({ ...values, [key]: value === "" ? undefined : Number(value) });
              setReview(null);
              setError("");
            }} />
        </label>)}
    </fieldset>
    {preview && <div role="status" className="space-y-1 text-sm">
      <p>{words(preview.state)}{preview.eligibleFiles != null && " · " + preview.eligibleFiles.toLocaleString() + " eligible files"}{preview.eligibleBytes != null && " · " + formatStorageBytes(preview.eligibleBytes)}{preview.reason && " · " + words(preview.reason)}</p>
      <p className="text-xs text-muted-foreground">
        {([[preview.protectedFiles, "protected"], [preview.busyFiles, "busy"], [preview.wantedFiles, "wanted"]] as const)
          .filter(([count]) => count != null).map(([count, label]) => `${count!.toLocaleString()} ${label}`).join(" · ")}
        {preview.measuredAt && <span className="ml-2">Reviewed <time dateTime={preview.measuredAt}>{new Date(preview.measuredAt).toLocaleString()}</time></span>}
      </p>
    </div>}
    {error && <div role="alert"><InlineError message={error} /></div>}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" type="submit" value="preview" disabled={busy || loading}>Preview policy</Button>
      {canManage && <Button size="sm" type="submit" value="save" disabled={busy || loading || !canSave}>Save policy</Button>}
      {canManage && row.policy && <Button variant="outline" size="sm" type="submit" value="disable" formNoValidate disabled={busy || loading}>Disable policy</Button>}
    </div>
  </form>;
}

export function StoragePolicies(scope: { appId?: string; installationId?: string | null }) {
  const { coreOrigin } = useShellActions();
  const { activeUser } = useShellState();
  return <ScopedStoragePolicies key={JSON.stringify([coreOrigin, activeUser?.id, scope.appId, scope.installationId])} {...scope} />;
}

function ScopedStoragePolicies({ appId, installationId }: { appId?: string; installationId?: string | null }) {
  const { coreOrigin } = useShellActions();
  const [open, setOpen] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [view, setView] = useState<{ generation: number; listing: Listing } | null>(null);
  const [failure, setFailure] = useState<{ generation: number; message: string } | null>(null);
  const listing = view?.listing;
  const loading = open && view?.generation !== generation;
  const error = failure?.generation === generation ? failure.message : null;
  const reload = () => setGeneration(value => value + 1);

  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    async function read() {
      try {
        const response = await fetchCore(coreOrigin + "/api/storage/policies", { signal: request.signal, credentials: "include" });
        const data = await policyResponse<Listing>(response, coreOrigin, request.signal);
        if (data.version !== 1 || !Array.isArray(data.policies)) throw new Error("Core did not return the supported storage policy listing.");
        setView({ generation, listing: data });
      } catch (cause) {
        if (!request.signal.aborted && !isAuthRequiredRedirectError(cause))
          setFailure({ generation, message: cause instanceof Error ? cause.message : "Could not load cleanup policies." });
      }
    }
    void read();
    return () => request.abort();
  }, [open, coreOrigin, generation]);

  function save(updated: Row) {
    setView(current => current ? { ...current, listing: { ...current.listing,
      policies: current.listing.policies.map(row => rowKey(row) === rowKey(updated) ? updated : row) } } : current);
  }

  const rows = listing?.policies.filter(row => !appId || row.appId === appId && row.installationId === installationId);
  return <details className="rounded-md border p-3" onToggle={event => {
    const expanded = event.currentTarget.open;
    if (expanded === open) return;
    setOpen(expanded);
    if (expanded) reload();
  }}>
    <summary className="cursor-pointer text-sm font-medium">Automatic cleanup policies</summary>
    {error && <div className="space-y-2">
      <div role="alert"><InlineError message={error} /></div>
      <Button type="button" variant="outline" size="sm" onClick={reload}>Retry loading policies</Button>
    </div>}
    {loading && !error && <p role="status" className="py-2 text-sm">Loading policies…</p>}
    {!loading && rows?.length === 0 && <p className="py-2 text-sm">No installed storage group in this scope offers automatic cleanup.</p>}
    {rows?.map(row => <PolicyEditor key={rowKey(row)} row={row} canManage={!!listing?.canManage}
      loading={loading} reload={reload} onSaved={save} />)}
  </details>;
}
