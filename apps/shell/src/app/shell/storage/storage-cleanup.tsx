"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useShellActions, useShellState } from "../shell-context";
import { InlineError } from "../ui";
import { formatStorageBytes } from "./storage-data";

type Mode = "cache" | "recoverable" | "optional";
type Options = { nonessential: boolean; backups: boolean };
export type ReviewedGroup = { ownerId: string; installationId?: string | null; ownerLabel: string; groupId: string; label: string;
  source?: "backup" | null; kind: string; state: string; eligibleBytes: number | null; eligibleFiles: number | null;
  planDigest?: string | null; reason?: string | null; recovery?: string | null };
type Group = ReviewedGroup;
type Selection = Pick<Group, "ownerId" | "installationId" | "groupId" | "source" | "planDigest">;
type Apply = { requestId: string; appId?: string; installationId?: string; mode: Mode; includeBackups?: boolean; groups: Selection[] };
type Outcome = { ownerId: string; installationId?: string | null; groupId: string; source?: "backup" | null; state: string;
  removedBytes: number | null; removedFiles?: number | null; reason?: string | null };
type Progress = Record<string, { finished: boolean; files: number; bytes: number }>;
type SavedCleanup = { request: Apply; progress: Progress };
type Review = { groups: Group[]; partial?: boolean };
type ControlsProps = { appId?: string; installationId?: string; supportsOptionalCleanup?: boolean; supportsBackupCleanup?: boolean;
  onReview?: (groups: ReviewedGroup[]) => void;
  afterApply: () => Promise<void> };
const cacheOnly: Options = { nonessential: false, backups: false };
const keyOf = (g: Selection) => JSON.stringify([g.source ?? null, g.ownerId, g.installationId ?? null, g.groupId]);
const words = (value: string) => value.replaceAll("_", " ").replaceAll("-", " ");
const count = (n: number, singular: string) => `${n.toLocaleString()} ${singular}${n === 1 ? "" : "s"}`;
function eligible(group: Group, mode: Mode, backups: boolean) {
  if (group.state !== "eligible" || !group.planDigest) return false;
  if (group.source === "backup" || group.kind === "backup") return backups && group.source === "backup" && group.kind === "backup";
  return group.kind === "cache" || group.kind === "recoverable" && mode !== "cache" || group.kind === "optional" && mode === "optional";
}
// A busy owner may return zero counts while another group advances. Compare each group
// with its highest confirmed counts so repeating an earlier receipt never triggers polling.
function recordProgress(previous: Progress, outcomes: Outcome[]): Progress {
  let next = previous;
  for (const item of outcomes) {
    const id = keyOf(item);
    const old = previous[id] ?? { finished: false, files: 0, bytes: 0 };
    const finished = old.finished || ["completed", "skipped", "failed"].includes(item.state);
    const files = Math.max(old.files, item.removedFiles ?? 0);
    const bytes = Math.max(old.bytes, item.removedBytes ?? 0);
    if (finished === old.finished && files === old.files && bytes === old.bytes) continue;
    if (next === previous) next = { ...previous };
    next[id] = { finished, files, bytes };
  }
  return next;
}
class CleanupError extends Error {
  constructor(message: string, readonly status: number, readonly retryable: boolean) { super(message); }
}

export function CleanupControls(props: ControlsProps) {
  const { activeUser } = useShellState();
  const { coreOrigin } = useShellActions();
  const scope = JSON.stringify(["storage-cleanup-v1", coreOrigin, activeUser?.id, props.appId ?? null, props.installationId ?? null]);
  return <ScopedCleanupControls key={scope} storageKey={scope} {...props} />;
}

function ScopedCleanupControls({ appId, installationId, supportsOptionalCleanup, supportsBackupCleanup, afterApply, onReview, storageKey }: ControlsProps & { storageKey: string }) {
  const { coreOrigin, sendCsrfJson } = useShellActions();
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState(cacheOnly);
  const [review, setReview] = useState<Review | null>(null);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [saved, setSaved] = useState<SavedCleanup | null>(() => {
    try {
      const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? "null") as SavedCleanup | Apply | null;
      if (!stored) return null;
      // Older Shell versions stored only the confirmed request.
      const receipt = "request" in stored ? stored : { request: stored, progress: {} };
      const request = receipt.request;
      if (request?.requestId && request.appId === appId && request.installationId === installationId && Array.isArray(request.groups) && request.groups.length)
        return receipt;
    } catch { /* An open view can recover a request even when session storage is disabled. */ }
    return null;
  });
  const pending = saved?.request;

  const hintId = useId();
  const previewRequest = useRef<AbortController | null>(null);
  const applyRequest = useRef<AbortController | null>(null);
  const pauseApply = useCallback(() => {
    applyRequest.current?.abort(); applyRequest.current = null; setApplying(false);
  }, []);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") pauseApply(); };
    window.addEventListener("pagehide", pauseApply);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", pauseApply);
      document.removeEventListener("visibilitychange", hidden);
      previewRequest.current?.abort(); applyRequest.current?.abort();
    };
  }, [pauseApply]);
  const modeFor = (next: Options): Mode => next.nonessential ? supportsOptionalCleanup ? "optional" : "recoverable" : "cache";
  const mode = modeFor(options);
  const selected = (review?.groups ?? []).filter(group => eligible(group, mode, options.backups) && !excluded.has(keyOf(group)));
  const byOwner = new Map<string, Group[]>();
  for (const group of selected) {
    const id = JSON.stringify([group.ownerId, group.installationId ?? null]);
    const previous = byOwner.get(id);
    if (previous) previous.push(group);
    else byOwner.set(id, [group]);
  }
  const backups = selected.filter(group => group.source === "backup");
  const archiveCount = backups.some(group => group.eligibleFiles == null) ? null : backups.reduce((sum, group) => sum + group.eligibleFiles!, 0);
  const total = selected.some(group => group.eligibleBytes == null) ? null : selected.reduce((sum, group) => sum + group.eligibleBytes!, 0);

  function remember(value: SavedCleanup | null) {
    setSaved(value);
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Retain the same request ID for the active view. */ }
  }
  async function post<T>(action: string, body: object, signal: AbortSignal): Promise<T> {
    const response = await sendCsrfJson(`${coreOrigin}/api/storage/cleanup/${action}`, body, "POST", signal);
    const result = await response.json();
    signal.throwIfAborted();
    if (!response.ok) throw new CleanupError(result.error?.message ?? result.message ?? result.code ?? `Core returned ${response.status}.`,
      response.status, result.error?.retryable === true);
    return result;
  }
  async function preview(next: Options) {
    previewRequest.current?.abort();
    const request = new AbortController();
    previewRequest.current = request;
    setOptions(next); setReview(null); setError(null); setLoading(true);
    try {
      const result = await post<Review>("preview", { appId, installationId, mode: modeFor(next), ...(next.backups && { includeBackups: true }) }, request.signal);
      setReview(result);
      onReview?.(result.groups);
    } catch (ex) {
      if (!request.signal.aborted) setError(ex instanceof Error ? ex.message : "Could not review storage.");
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }
  function changeOpen(next: boolean) {
    if (next) {
      setError(null);
      if (!pending) { setExcluded(new Set()); setOutcomes([]); void preview(cacheOnly); }
    } else {
      pauseApply(); previewRequest.current?.abort(); setReview(null); setLoading(false); setError(null);
    }
    setOpen(next);
  }
  async function apply() {
    if (applyRequest.current) return;
    const request: Apply = pending ?? { appId, installationId, mode, ...(options.backups && { includeBackups: true }), requestId: crypto.randomUUID(),
      groups: selected.map(({ ownerId, installationId, groupId, planDigest, source }) =>
        ({ ownerId, installationId, groupId, planDigest, ...(source && { source }) })) };
    if (!request.groups.length) return;
    const controller = new AbortController();
    applyRequest.current = controller;
    let progress = saved?.progress ?? {};
    let received = false;
    remember({ request, progress }); setApplying(true); setError(null);
    try {
      while (!controller.signal.aborted) {
        const response = await post<{ results: Outcome[] }>("apply", request, controller.signal);
        received = true;
        setOutcomes(response.results);
        onReview?.([]);
        if (!response.results.some(item => item.state === "pending")) {
          remember(null); setOpen(false);
          break;
        }
        const next = recordProgress(progress, response.results);
        if (next === progress) break;
        progress = next;
        remember({ request, progress });
      }
    } catch (ex) {
      if (!controller.signal.aborted) {
        if (ex instanceof CleanupError && !ex.retryable && [400, 404, 409, 422].includes(ex.status)) {
          remember(null); setReview(null);
        }
        setError(ex instanceof Error ? ex.message : "Could not confirm the cleanup result.");
      }
    } finally {
      if (applyRequest.current === controller && !controller.signal.aborted) {
        applyRequest.current = null; setApplying(false);
      }
    }
    if (received && !controller.signal.aborted) await afterApply();
  }

  return <div className="space-y-2">
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><Button variant="outline">Clean up…</Button></DialogTrigger>
      <DialogContent className="sm:max-w-xl" showCloseButton={false}>
        <DialogHeader><DialogTitle>Clean up storage</DialogTitle>
          <DialogDescription>{appId ? `Review data to delete for ${appId}.` : "Review data to delete across applications and Core."}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {pending ? <>
            <p className="text-sm" role="status">{applying ? "Applying cleanup…" : "Resume the confirmed request to finish cleanup and check its results."}</p>
            {!applying && <details className="text-sm"><summary className="cursor-pointer">Confirmed groups ({pending.groups.length})</summary>
              <ul>{pending.groups.map(group => <li key={keyOf(group)} className="break-words">{group.ownerId} · {group.source === "backup" ? "Backup archives" : group.groupId}</li>)}</ul>
            </details>}
            {!!outcomes.length && <CleanupResults outcomes={outcomes} review={review} />}
          </> : <>
            <fieldset className="space-y-3">
              <legend className="mb-2 text-sm font-medium">Eligible cache is selected by default.</legend>
              <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" aria-label="Include nonessential data" aria-describedby={hintId + "-data"} checked={options.nonessential}
                onChange={event => void preview({ ...options, nonessential: event.target.checked })} /><span>Include nonessential data
                <span id={hintId + "-data"} className="block text-xs text-muted-foreground">{supportsOptionalCleanup ? "Include recoverable files and optional data that may be permanently lost." : "Include files the application can rebuild or download."}</span></span></label>
              {supportsBackupCleanup && <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" aria-label="Delete all backups" aria-describedby={hintId + "-backups"} checked={options.backups}
                onChange={event => void preview({ ...options, backups: event.target.checked })} /><span>Delete all backups
                <span id={hintId + "-backups"} className="block text-xs text-muted-foreground">{appId ? "Include every eligible backup archive for this application." : "Include every eligible backup archive on this host."}</span></span></label>}
            </fieldset>
            {loading && <p role="status" className="text-sm text-muted-foreground">Checking storage groups…</p>}
            {review && <>
              {review.partial && <p role="status" className="text-sm">This review is partial. Cleanup covers only the items listed here.{options.backups && " Other backup archives may remain."}</p>}
              <section aria-label="Cleanup summary" className="space-y-2 border-t pt-3" aria-live="polite">
                <p className="flex items-baseline justify-between gap-2 text-sm"><strong>{selected.length ? "Selected for deletion" : "No items selected"}</strong>
                  <span className="font-semibold tabular-nums">{formatStorageBytes(total)}</span></p>
                {!!backups.length && archiveCount != null && <p className="text-xs text-muted-foreground">Includes {count(archiveCount, "backup archive")}.</p>}
                {!!selected.length && <ul className="space-y-2 text-sm">{Array.from(byOwner, ([id, groups]) => <li key={id}>
                  <p className="font-medium">{groups[0].ownerLabel}</p>
                  <ul className="pl-3">{groups.map(group => <li key={keyOf(group)}>
                    <div className="flex items-baseline justify-between gap-2"><span>{group.label}{group.source === "backup" && group.eligibleFiles != null && ` · ${count(group.eligibleFiles, "archive")}`}</span>
                      <span className="shrink-0 tabular-nums">{formatStorageBytes(group.eligibleBytes)}</span></div>
                    {group.recovery && <p className="text-xs text-muted-foreground">{group.recovery}</p>}
                  </li>)}</ul>
                </li>)}</ul>}
              </section>
              {options.backups && !selected.some(group => group.source === "backup") && <p className="text-sm text-muted-foreground">No eligible backup archives were found in this review.</p>}
              {selected.some(group => group.kind === "optional") && <p role="alert" className="text-sm font-medium">Optional data is permanently deleted. For provider native context, the transcript stays available and the chat needs a fresh context to continue.</p>}
              {selected.some(group => group.source === "backup") && <p role="alert" className="text-sm font-medium">Deleting backup archives permanently removes these restore points.</p>}
              {!!review.groups.length && <details className="border-t pt-2 text-sm"><summary className="cursor-pointer font-medium">Review individual groups</summary>
                <ul className="mt-2 divide-y">{review.groups.map(group => {
                  const id = keyOf(group), allowed = eligible(group, mode, options.backups);
                  return <li key={id} className="py-2">
                    <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={allowed && !excluded.has(id)}
                      disabled={!allowed || group.source === "backup"} onChange={() => setExcluded(current => {
                        const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next;
                      })} /><span className="min-w-0 flex-1 break-words">{!appId && group.ownerLabel + " · "}{group.label}</span>
                      {group.eligibleBytes != null && <span className="shrink-0 tabular-nums">{formatStorageBytes(group.eligibleBytes)}</span>}
                    </label>
                    {(group.reason || group.recovery && (!allowed || excluded.has(id))) && <p className="ml-5 text-xs text-muted-foreground">{[group.reason && words(group.reason), (!allowed || excluded.has(id)) && group.recovery].filter(Boolean).join(" · ")}</p>}
                  </li>;
                })}</ul>
              </details>}
            </>}
          </>}
          {error && <InlineError message={error} />}
          {error && !review && !pending && !loading && <Button variant="outline" onClick={() => void preview(options)}>Retry review</Button>}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => changeOpen(false)}>{pending ? "Close" : "Cancel"}</Button>
          {pending ? <Button disabled={applying} onClick={() => void apply()}>Resume cleanup</Button> :
            <Button variant="destructive" disabled={loading || !selected.length} onClick={() => void apply()}>Delete selected items</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {pending && !open && <p role="status" className="text-sm">A confirmed cleanup is waiting to finish.</p>}
    {!open && !!outcomes.length && <CleanupResults outcomes={outcomes} review={review} />}
  </div>;
}

function CleanupResults({ outcomes, review }: { outcomes: Outcome[]; review: Review | null }) {
  return <ul aria-label="Cleanup results" className="divide-y" aria-live="polite">
      {outcomes.map(item => {
        const group = review?.groups.find(g => g.ownerId === item.ownerId && g.groupId === item.groupId && (g.source ?? null) === (item.source ?? null));
        return <li key={keyOf(item)} className="py-1 text-sm">
          {group?.ownerLabel ?? item.ownerId} · {group?.label ?? item.groupId} · {words(item.state)}{item.removedFiles != null && item.source === "backup" && ` · ${count(item.removedFiles, "archive")}`}{item.removedBytes != null && ` · ${formatStorageBytes(item.removedBytes)} removed`}{item.reason && ` · ${words(item.reason)}`}
        </li>;
      })}
    </ul>;
}
