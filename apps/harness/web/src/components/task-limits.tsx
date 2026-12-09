"use client";
import { useEffect, useEffectEvent, useState } from "react";
import { subscribeWorkspaceEvents } from "@/lib/workspace-events";
import { call, ApiError } from "@/lib/api";
import { ActionButton, useActionToast } from "./action-feedback";
import { Input } from "./ui/input";

type Limits = { maxConcurrentExecutions: number; maxDelegationDepth: number; maxDescendants: number; maxRetriesPerTask: number; maxActiveSeconds: number | null; maxCost: null };
type Root = { revision: number; limitsRevision: number; limits: Limits; paused: boolean; modePaused?: boolean; stopRequested: boolean;
  descendantCount: number; reservations: Record<string, { held: boolean; activeMs: number; usageUnknown?: boolean }> };
type Policy = Root | { revision: number; values: Limits };
type Control = "pause" | "resume" | "stop";
const controlResults: Record<Control, string> = {
  pause: "Task root paused.",
  resume: "Task root pause lifted.",
  stop: "Stop requested for the root and its subtasks.",
};
const fields = [
  ["maxConcurrentExecutions", "Concurrent executions", 1], ["maxDelegationDepth", "Delegation depth", 0],
  ["maxDescendants", "Total subtasks", 0], ["maxRetriesPerTask", "Retries per task", 0], ["maxActiveSeconds", "Active execution seconds (optional)", 1],
] as const;
export function TaskLimits({ rootId }: { rootId?: string }) {
  const rootEndpoint = rootId ? `/task-orchestration/v1/roots/${encodeURIComponent(rootId)}` : null;
  const endpoint = rootEndpoint ? rootEndpoint + "/limits" : "/task-orchestration/v1/settings";
  const [values, setValues] = useState<Limits | null>(null), [revision, setRevision] = useState(0), [root, setRoot] = useState<Root | null>(null);
  const [error, setError] = useState(""), [dirty, setDirty] = useState(false);
  const [active, setActive] = useState<Control | "save" | "retry" | "refresh" | null>(null);
  const busy = active !== null;
  const [pending, setPending] = useState<{ path: string; method: string; input: object; action?: Control } | null>(null);
  const toast = useActionToast();
  const updateUsage = useEffectEvent((value: Root) => {
    setRoot(value);
    if (!dirty && !pending) { setValues(value.limits); setRevision(value.limitsRevision); }
  });
  const applyPolicy = (result: Policy, preserveDraft: boolean) => {
    if ("limits" in result) setRoot(current => current && current.revision > result.revision ? current : result);
    if (preserveDraft) return;
    setValues("limits" in result ? result.limits : result.values);
    setRevision("limits" in result ? result.limitsRevision : result.revision);
    setDirty(false);
  };
  const read = async (preserveDraft = false) => {
    applyPolicy(await (await call(endpoint)).json() as Policy, preserveDraft);
  };
  useEffect(() => { let live = true; void (async () => {
    try { const result = await (await call(endpoint)).json() as Root & { values?: Limits }; if (live) { setValues(result.values ?? result.limits); setRevision(result.limitsRevision ?? result.revision); setRoot(rootId ? result : null); } }
    catch (failure) { if (live) setError(failure instanceof Error ? failure.message : "Execution limits are unavailable."); }
  })(); return () => { live = false; }; }, [endpoint, rootId]);
  useEffect(() => {
    if (!rootId) return;
    let disposed = false, generation = 0;
    const stop = subscribeWorkspaceEvents("/api/tasks/v1/events", async () => {
      const own = ++generation;
      try {
        const value = await (await call(endpoint)).json() as Root;
        if (disposed || own !== generation) return;
        updateUsage(value);
      } catch { /* Explicit refresh retains the actionable error and unsaved form. */ }
    }, () => {});
    return () => { disposed = true; generation++; stop(); };
  }, [endpoint, rootId]);
  const refresh = async () => {
    if (busy) return;
    setActive("refresh"); setError("");
    try { await read(); toast("Task limits refreshed."); }
    catch (failure) {
      const message = failure instanceof Error ? failure.message : "Could not reload task limits.";
      if (!values) setError(message);
      toast(message, "error");
    } finally { setActive(null); }
  };
  const send = async (action?: Control) => {
    if (busy) return;
    setActive(pending ? "retry" : action ?? "save"); setError("");
    let request = pending;
    try {
      if (!request) {
        const current = action ? await (await call(endpoint)).json() as Root : null;
        request = action ? { path: rootEndpoint! + "/control", method: "POST", action, input: { requestId: crypto.randomUUID(), expectedRevision: current!.revision, action } }
          : { path: endpoint, method: "PUT", input: { requestId: crypto.randomUUID(), expectedRevision: revision, values } };
        setPending(request);
      }
      const response = await call(request.path, { method: request.method, body: JSON.stringify(request.input) });
      const preserveDraft = !!request.action && dirty;
      applyPolicy(await response.json() as Policy, preserveDraft);
      setPending(null);
      const message = request.action ? controlResults[request.action]
        : rootId ? "Root execution limits saved." : "Task execution defaults saved.";
      try { await read(preserveDraft); toast(message); }
      catch {
        const warning = message + (preserveDraft
          ? " Current execution status could not be reloaded. Your limit edits are preserved."
          : " Refresh to load current limits.");
        setError(warning); toast(warning, "error");
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && ![408, 429].includes(failure.status)) {
        setPending(null); setError(failure.message);
      }
      const message = failure instanceof Error ? failure.message : "Execution policy update could not be confirmed.";
      toast(message, "error");
    } finally { setActive(null); }
  };
  return <details className="rounded-lg border p-3"><summary className="cursor-pointer text-sm font-medium">{rootId ? "Root execution limits" : "Task execution defaults"}</summary>
    <div className="mt-3 space-y-3"><p className="text-sm text-muted-foreground">Task sessions run autonomously. Limits are shared by the coordinator and all subtasks. Changing defaults affects new roots.</p>
      {root && <p className="text-xs text-muted-foreground">{root.stopRequested ? "Stopped" : root.paused || root.modePaused ? "Paused" : root.limits.maxActiveSeconds !== null && Object.values(root.reservations).reduce((sum, r) => sum + r.activeMs, 0) >= root.limits.maxActiveSeconds * 1000 ? "Time budget reached" : "Active"} · {root.descendantCount} subtasks · {Object.values(root.reservations).filter(r => r.held).length} reserved executions · {Math.ceil(Object.values(root.reservations).reduce((sum, r) => sum + r.activeMs, 0) / 1000)} active seconds{Object.values(root.reservations).some(r => r.usageUnknown) ? " · Usage needs recovery" : ""}</p>}
      {values && <div className="grid gap-3 sm:grid-cols-2">{fields.map(([key, label, min]) => <label key={key} className="space-y-1 text-sm"><span>{label}</span><Input type="number" min={min} step={1} value={values[key] ?? ""} disabled={busy || !!pending} onChange={event => { const value = event.target.value; setValues({ ...values, [key]: key === "maxActiveSeconds" && !value ? null : Number(value) }); setDirty(true); }} /></label>)}</div>}
      <p className="text-xs text-muted-foreground">A monetary cap is unavailable for the current providers.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {(pending && !busy) || active === "retry" ? (
          <ActionButton size="sm" busy={active === "retry"} busyLabel="Checking…" onClick={() => void send()}>Check original update</ActionButton>
        ) : <>
          <ActionButton size="sm" busy={active === "save"} busyLabel="Saving…" disabled={busy || !values || !dirty}
            onClick={() => void send()}>Save limits</ActionButton>
          <ActionButton size="sm" variant="outline" busy={active === "refresh"} busyLabel="Refreshing…" disabled={busy || dirty}
            onClick={() => void refresh()}>Refresh</ActionButton>
          {root && !root.stopRequested && <>
            <ActionButton size="sm" variant="outline" busy={active === "resume" || active === "pause"}
              busyLabel={active === "resume" ? "Resuming…" : "Pausing…"} disabled={busy}
              onClick={() => void send(root.paused ? "resume" : "pause")}>{root.paused ? "Resume" : "Pause"}</ActionButton>
            <ActionButton size="sm" variant="outline" busy={active === "stop"} busyLabel="Stopping…" disabled={busy}
              onClick={() => void send("stop")}>Stop root and subtasks</ActionButton>
          </>}
        </>}
      </div>
    </div></details>;
}
