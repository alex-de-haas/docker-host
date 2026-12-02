"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { toast } from "@/components/reui/operation-toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { CoreRequestError } from "../core-api";
import { useShellActions, useShellState } from "../shell-context";
import { InlineError } from "../ui";
import { formatStorageBytes } from "./storage-data";

type Mode = "cache" | "recoverable" | "optional";
export type ReviewedGroup = { ownerId: string; installationId?: string | null; ownerLabel: string; groupId: string; label: string;
  source?: "backup" | null; kind: string; state: string; eligibleBytes: number | null; eligibleFiles: number | null;
  planDigest?: string | null; reason?: string | null; recovery?: string | null };
type Group = ReviewedGroup;
type Selection = Pick<Group, "ownerId" | "installationId" | "groupId" | "source" | "planDigest">;
type CleanupScope = { appId?: string; installationId?: string; mode: Mode; includeBackups?: boolean };
type Apply = CleanupScope & { requestId: string; groups: Selection[] };
type Outcome = { ownerId: string; installationId?: string | null; groupId: string; source?: "backup" | null; state: string;
  removedBytes: number | null; removedFiles?: number | null; reason?: string | null };
type Progress = Record<string, { finished: boolean; files: number; bytes: number }>;
type SavedCleanup = { request: Apply; progress: Progress };
type Review = { groups: Group[]; partial?: boolean };
type ReviewedCleanup = Review & { scope: CleanupScope; backupsUnavailable: boolean };
type ControlsProps = { appId?: string; installationId?: string; supportsOptionalCleanup?: boolean; supportsBackupCleanup?: boolean;
  onReview?: (groups: ReviewedGroup[]) => void;
  afterApply: () => Promise<void> };
const keyOf = (g: Selection) => JSON.stringify([g.source ?? null, g.ownerId, g.installationId ?? null, g.groupId]);
const words = (value: string) => value.replaceAll("_", " ").replaceAll("-", " ");
const count = (n: number, singular: string) => `${n.toLocaleString()} ${singular}${n === 1 ? "" : "s"}`;
function eligible(group: Group, scope: CleanupScope) {
  if (group.state !== "eligible" || !group.planDigest) return false;
  if (group.source === "backup" || group.kind === "backup") return scope.includeBackups === true && group.source === "backup" && group.kind === "backup";
  return group.kind === "cache" || group.kind === "recoverable" && scope.mode !== "cache" || group.kind === "optional" && scope.mode === "optional";
}

function totalBytes(groups: Group[]) {
  return groups.some(group => group.eligibleBytes == null) ? null : groups.reduce((sum, group) => sum + (group.eligibleBytes ?? 0), 0);
}

function nonessential(group: Group) {
  return group.kind === "recoverable" || group.kind === "optional";
}

function recoveryNotice(group: Group) {
  return (nonessential(group) || group.source === "backup") ? group.recovery : undefined;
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
type CleanupErrorBody = { message?: string; code?: string; error?: { message?: string; code?: string; retryable?: boolean } };

class CleanupError extends Error {
  constructor(message: string, readonly status: number, readonly retryable: boolean, readonly code?: string) { super(message); }

  static from(body: CleanupErrorBody | null, status: number, fallback?: CoreRequestError) {
    const code = body?.error?.code ?? body?.code ?? fallback?.code ?? undefined;
    return new CleanupError(body?.error?.message ?? body?.message ?? code ?? fallback?.message ?? `Core returned ${status}.`,
      status, body?.error?.retryable === true, code);
  }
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
  const [review, setReview] = useState<ReviewedCleanup | null>(null);
  const [selection, setSelection] = useState(new Set<string>());
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [resultDetails, setResultDetails] = useState<{ summary: string; outcomes: Outcome[]; review: Review | null } | null>(null);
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

  const resultToast = useRef<string | number | undefined>(undefined);
  const cleanupTrigger = useRef<HTMLButtonElement>(null);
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
      if (resultToast.current !== undefined) toast.dismiss(resultToast.current);
    };
  }, [pauseApply]);
  const available = review?.groups.filter(group => eligible(group, review.scope)) ?? [];
  const selected = available.filter(group => selection.has(keyOf(group)));
  const byOwner = new Map<string, Group[]>();
  for (const group of available) {
    const id = JSON.stringify([group.ownerId, group.installationId ?? null]);
    const previous = byOwner.get(id);
    if (previous) previous.push(group);
    else byOwner.set(id, [group]);
  }
  const selectingBackups = selected.some(group => group.source === "backup");
  const selectingOptional = selected.some(group => group.kind === "optional");
  const cleanupWarning = [
    selectingBackups && "Selected backup restore points will be permanently deleted.",
    selectingOptional && "Selected optional data will be permanently deleted.",
  ].filter(Boolean).join(" ");

  function selectGroups(groups: Group[], checked: boolean) {
    setSelection(previous => {
      const next = new Set(previous);
      for (const group of groups) {
        const key = keyOf(group);
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }

  function remember(value: SavedCleanup | null) {
    setSaved(value);
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Retain the same request ID for the active view. */ }
  }
  async function post<T>(action: string, body: object, signal: AbortSignal): Promise<T> {
    const response = await sendCsrfJson(`${coreOrigin}/api/storage/cleanup/${action}`, body, "POST", signal).catch(error => {
      signal.throwIfAborted();
      if (error instanceof CoreRequestError) throw CleanupError.from(error.body as CleanupErrorBody | null, error.status, error);
      throw error;
    });
    const result = await response.json();
    signal.throwIfAborted();
    if (!response.ok) throw CleanupError.from(result, response.status);
    return result;
  }
  async function preview() {
    previewRequest.current?.abort();
    const request = new AbortController();
    previewRequest.current = request;
    setReview(null); setError(null); setLoading(true);
    try {
      const baseScope: CleanupScope = { appId, installationId, mode: supportsOptionalCleanup ? "optional" : "recoverable" };
      let scope = supportsBackupCleanup ? { ...baseScope, includeBackups: true } : baseScope;
      const result = await post<Review>("preview", scope, request.signal).catch(error => {
        if (!scope.includeBackups || !(error instanceof CleanupError) || error.status !== 403 ||
          !["storage_backup_authority_required", "app_permission_required"].includes(error.code ?? "")) throw error;
        scope = baseScope;
        return post<Review>("preview", scope, request.signal);
      });
      request.signal.throwIfAborted();
      setSelection(new Set(result.groups
        .filter(group => group.kind === "cache" && group.source !== "backup" && eligible(group, scope)).map(keyOf)));
      setReview({ ...result, scope, backupsUnavailable: supportsBackupCleanup === true && !scope.includeBackups });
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
      if (!pending) { setOutcomes([]); void preview(); }
    } else {
      pauseApply(); previewRequest.current?.abort(); setReview(null); setLoading(false); setError(null);
    }
    setOpen(next);
  }
  function showResult(results: Outcome[]) {
    const completed = results.filter(item => item.state === "completed").length;
    const skipped = results.filter(item => item.state === "skipped").length;
    const failed = results.filter(item => item.state === "failed").length;
    const removed = results.reduce<number | null>((sum, item) =>
      item.removedBytes == null ? sum : (sum ?? 0) + item.removedBytes, null);
    const summary = [
      completed > 0 && `${count(completed, "group")} cleaned`,
      removed != null && `${formatStorageBytes(removed)} removed`,
      skipped > 0 && `${count(skipped, "group")} skipped`,
      failed > 0 && `${count(failed, "group")} failed`,
    ].filter(Boolean).join(" · ");
    if (resultToast.current !== undefined) toast.dismiss(resultToast.current);
    if (completed === results.length) {
      resultToast.current = toast.success("Cleanup complete", { description: summary });
      return;
    }
    resultToast.current = toast.warning("Cleanup incomplete", { description: summary, duration: 20_000, closeButton: true,
      action: { label: "View details", onClick: () => setResultDetails({ summary, outcomes: results, review }) } });
  }
  async function apply() {
    if (applyRequest.current) return;
    const request: Apply | null = pending ?? (review && { ...review.scope, requestId: crypto.randomUUID(),
      groups: selected.map(({ ownerId, installationId, groupId, planDigest, source }) =>
        ({ ownerId, installationId, groupId, planDigest, ...(source && { source }) })) });
    if (!request?.groups.length) return;
    const controller = new AbortController();
    applyRequest.current = controller;
    let progress = saved?.progress ?? {};
    let received = false;
    remember({ request, progress }); setApplying(true); setError(null);
    try {
      while (!controller.signal.aborted) {
        const response = await post<{ results: Outcome[] }>("apply", request, controller.signal);
        received = true;
        onReview?.([]);
        if (!response.results.some(item => item.state === "pending")) {
          remember(null); setOutcomes([]); setOpen(false);
          showResult(response.results);
          break;
        }
        setOutcomes(response.results);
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
      <DialogTrigger asChild><Button ref={cleanupTrigger} variant="outline">Clean up…</Button></DialogTrigger>
      <DialogContent className="sm:max-w-xl" showCloseButton={false}>
        <DialogHeader><DialogTitle>Clean up storage</DialogTitle>
          <DialogDescription className="sr-only">Select the data to delete.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {pending ? <>
            <p className="text-sm" role="status">{applying ? "Applying cleanup…" : "Resume the confirmed request to finish cleanup and check its results."}</p>
            {!applying && <details className="text-sm"><summary className="cursor-pointer">Confirmed groups ({pending.groups.length})</summary>
              <ul>{pending.groups.map(group => <li key={keyOf(group)} className="break-words">{group.ownerId} · {group.source === "backup" ? "Backup archives" : group.groupId}</li>)}</ul>
            </details>}
            {!!outcomes.length && <CleanupResults outcomes={outcomes} review={review} />}
          </> : <>
            {loading && <p role="status" className="text-sm text-muted-foreground">Checking storage groups…</p>}
            {review && <>
              {review.backupsUnavailable && <p role="status" className="text-sm">Backup cleanup is unavailable for this session.</p>}
              {!available.length ? <p role="status" className="text-sm text-muted-foreground">
                {review.partial ? "No removable groups were found in this partial review." : "Nothing to clean up right now."}
              </p> : <>
                {review.partial && <p role="status" className="text-sm text-muted-foreground">This review is partial.</p>}
                {appId ? <CleanupGroupList groups={available} selection={selection} selectGroups={selectGroups} /> :
                  <ul className="divide-y border-y">
                    {Array.from(byOwner, ([id, groups]) => <CleanupOwner key={id} groups={groups} selection={selection} selectGroups={selectGroups} />)}
                  </ul>}
              </>}
            </>}
          </>}
          {error && <InlineError message={error} />}
          {error && !review && !pending && !loading && <Button variant="outline" onClick={() => void preview()}>Retry review</Button>}
        </DialogBody>
        {!pending && available.length > 0 && <section aria-label="Cleanup summary" className="shrink-0 space-y-2 border-t pt-3 text-sm">
          <p aria-live="polite" className="flex items-baseline justify-between gap-2 font-semibold">
            <span>{selected.length ? "Selected for deletion" : "No items selected"}</span>
            <span className="shrink-0 tabular-nums">{formatStorageBytes(totalBytes(selected))}</span>
          </p>
          {cleanupWarning && <p role="alert" className="text-muted-foreground">{cleanupWarning}</p>}
        </section>}
        <DialogFooter>
          <Button variant="outline" onClick={() => changeOpen(false)}>{pending ? "Close" : "Cancel"}</Button>
          {pending ? <Button disabled={applying} onClick={() => void apply()}>Resume cleanup</Button> :
            <Button variant="destructive" disabled={loading || !selected.length} onClick={() => void apply()}>Delete selected items</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {pending && !open && <p role="status" className="text-sm">A confirmed cleanup is waiting to finish.</p>}
    <Dialog open={resultDetails !== null} onOpenChange={next => { if (!next) setResultDetails(null); }}>
      <DialogContent className="sm:max-w-xl" showCloseButton={false}
        onCloseAutoFocus={event => { event.preventDefault(); cleanupTrigger.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>Cleanup results</DialogTitle>
          <DialogDescription>{resultDetails?.summary}</DialogDescription>
        </DialogHeader>
        <DialogBody>{resultDetails && <CleanupResults outcomes={resultDetails.outcomes} review={resultDetails.review} />}</DialogBody>
        <DialogFooter><Button variant="outline" onClick={() => setResultDetails(null)}>Close</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}

type GroupListProps = {
  groups: Group[];
  selection: ReadonlySet<string>;
  selectGroups: (groups: Group[], checked: boolean) => void;
};

function CleanupOwner({ groups, selection, selectGroups }: GroupListProps) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const label = groups[0].ownerLabel;
  const bytes = totalBytes(groups);
  const selected = groups.filter(group => selection.has(keyOf(group)));
  const allSelected = selected.length === groups.length;
  const partlySelected = selected.length > 0 && !allSelected;
  const recoveryGroups = expanded ? [] : selected.filter(recoveryNotice);
  return <li>
    <div className="flex items-center gap-2 py-1">
      <input type="checkbox" aria-label={`Select all for ${label}`} className="size-4 shrink-0"
        aria-describedby={recoveryGroups.length ? `${id}-recovery` : undefined}
        ref={node => { if (node) node.indeterminate = partlySelected; }}
        checked={allSelected} onChange={event => selectGroups(groups, event.target.checked)} />
      <button type="button" aria-label={label} aria-describedby={`${id}-size`} aria-expanded={expanded} aria-controls={id}
        className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-sm text-left text-sm focus-visible:outline-2 focus-visible:outline-brand"
        onClick={() => setExpanded(!expanded)}>
        <ChevronRight className={expanded ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"} aria-hidden />
        <span className="min-w-0 flex-1 break-words font-medium">{label}</span>
        <span id={`${id}-size`} className="shrink-0 tabular-nums">
          {formatStorageBytes(bytes)}<span className="sr-only">{bytes == null ? " Size unavailable" : " available for deletion"}</span>
        </span>
      </button>
    </div>
    <div id={id} hidden={!expanded} className="pl-6">
      {expanded && <CleanupGroupList groups={groups} selection={selection} selectGroups={selectGroups} />}
    </div>
    {recoveryGroups.length > 0 && <div id={`${id}-recovery`} className="space-y-1 pb-2 pl-6 text-xs text-muted-foreground">
      {recoveryGroups.map(group => <p key={keyOf(group)}>
        <span className="font-medium">{group.label}. </span>{recoveryNotice(group)}
      </p>)}
    </div>}
  </li>;
}

function CleanupGroupList({ groups, selection, selectGroups }: GroupListProps) {
  return <ul className="divide-y text-sm">
    {groups.map(group => <CleanupGroupRow key={keyOf(group)} group={group} checked={selection.has(keyOf(group))}
      onChange={checked => selectGroups([group], checked)} />)}
  </ul>;
}

function CleanupGroupRow({ group, checked, onChange }: { group: Group; checked: boolean; onChange: (checked: boolean) => void }) {
  const id = useId();
  const backup = group.source === "backup";
  const marked = nonessential(group);
  const recovery = checked && recoveryNotice(group);
  const details = [`${id}-size`, marked && `${id}-kind`, backup && group.eligibleFiles != null && `${id}-archives`,
    recovery && `${id}-recovery`].filter(Boolean).join(" ");
  return <li className="py-2">
    <label className="flex cursor-pointer items-start gap-2">
      <input type="checkbox" aria-labelledby={id} aria-describedby={details}
        className="mt-0.5 size-4 shrink-0" checked={checked} onChange={event => onChange(event.target.checked)} />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span id={id} className="break-words">{group.label}</span>
          {backup && group.eligibleFiles != null && <span id={`${id}-archives`} className="text-xs text-muted-foreground">{count(group.eligibleFiles, "archive")}</span>}
          {marked && <Badge id={`${id}-kind`} variant="outline">Nonessential data</Badge>}
        </span>
        {recovery && <span id={`${id}-recovery`} className="mt-1 block text-xs text-muted-foreground">{recovery}</span>}
      </span>
      <span id={`${id}-size`} className="shrink-0 tabular-nums">
        {formatStorageBytes(group.eligibleBytes)}{group.eligibleBytes == null && <span className="sr-only"> Size unavailable</span>}
      </span>
    </label>
  </li>;
}

function CleanupResults({ outcomes, review }: { outcomes: Outcome[]; review: Review | null }) {
  return <ul aria-label="Cleanup results" className="divide-y" aria-live="polite">
      {outcomes.map(item => {
        const key = keyOf(item);
        const group = review?.groups.find(g => g.ownerId === item.ownerId && g.groupId === item.groupId &&
          (g.source ?? null) === (item.source ?? null) && (item.installationId == null || g.installationId === item.installationId));
        return <li key={key} className="py-1 text-sm">
          {group?.ownerLabel ?? item.ownerId} · {group?.label ?? item.groupId} · {words(item.state)}{item.removedFiles != null && item.source === "backup" && ` · ${count(item.removedFiles, "archive")}`}{item.removedBytes != null && ` · ${formatStorageBytes(item.removedBytes)} removed`}{item.reason && ` · ${words(item.reason)}`}
        </li>;
      })}
    </ul>;
}
