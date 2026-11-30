"use client";

import { useEffect, useId, useRef, useState } from "react";
import { LoaderCircle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { backupCoverageLabel } from "../backup-coverage";
import { CoreRequestError, isAuthRequiredRedirectError, readCoreErrorDetail, redirectToCoreLoginIfAuthRequired } from "../core-api";
import { fetchCore } from "../core-transport.js";
import { useShellActions, useShellState } from "../shell-context";
import type { CoreBackupCoverage } from "../types";
import { CheckboxRow, InlineError } from "../ui";

const phases = ["reviewed", "stopping", "clearing", "defaults", "starting", "completed"] as const;
const processingStatus = {
  stopping: "Stopping the app and preparing its checkpoint",
  clearing: "Clearing private application state",
  defaults: "Restoring app settings to their defaults",
  starting: "Waiting for the restarted app to become ready",
};
type ResetReview = {
  requestId: string;
  appId: string;
  installationId: string;
  checkpoint: boolean;
  wasRunning: boolean;
  expiresAt: string;
  settingKeys: string[];
  secretCount: number;
  groups: string[];
  coverage: CoreBackupCoverage | null;
  phase: (typeof phases)[number];
};
type ResetTarget = { appId: string; appLabel: string; installationId: string; afterApply: () => Promise<void> };
const uuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

export function AppResetAction(props: ResetTarget) {
  const { activeUser } = useShellState();
  const { coreOrigin } = useShellActions();
  const scope = JSON.stringify(["app-reset-v1", coreOrigin, activeUser?.id, props.appId, props.installationId]);
  return <ScopedAppReset key={scope} storageKey={scope} {...props} />;
}

function ScopedAppReset({ appId, appLabel, installationId, storageKey, afterApply }: ResetTarget & { storageKey: string }) {
  const { coreOrigin, sendCsrfJson, refresh } = useShellActions();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"load" | "preview" | "apply" | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [checkpoint, setCheckpoint] = useState(true);
  const [review, setReview] = useState<ResetReview | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(() => {
    try {
      const value = sessionStorage.getItem(storageKey);
      return value && uuid.test(value) ? value : null;
    } catch { return null; }
  });
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  const [expiredReviewId, setExpiredReviewId] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const confirmField = useId();
  const endpoint = `${coreOrigin}/api/storage/apps/${encodeURIComponent(appId)}/reset`;
  const completed = review?.phase === "completed";
  const activeReview = review?.phase === "reviewed";
  const reviewExpiry = activeReview ? Date.parse(review.expiresAt) : null;
  const expiringRequestId = activeReview ? review.requestId : null;
  const expired = activeReview && expiredReviewId === review.requestId;
  const reviewedRequest = confirmed ?? review?.requestId;
  const processing = review && review.phase !== "reviewed" && review.phase !== "completed" ? processingStatus[review.phase] : null;
  const recovering = !!confirmed || !!processing;
  const canApply = loaded && !completed && !outdated && (!expired || !!confirmed) && Boolean(reviewedRequest)
    && !busy && confirmation === appId;
  const canPreview = loaded && !completed && !confirmed && (!review || activeReview);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!open || reviewExpiry === null || expiringRequestId === null) return;
    const delay = Math.max(0, reviewExpiry - Date.now());
    if (delay > 2_147_483_647) return;
    const timer = setTimeout(() => setExpiredReviewId(expiringRequestId), delay);
    return () => clearTimeout(timer);
  }, [open, reviewExpiry, expiringRequestId]);

  async function readResult(response: Response, signal: AbortSignal): Promise<ResetReview | null> {
    signal.throwIfAborted();
    redirectToCoreLoginIfAuthRequired(response, coreOrigin);
    if (!response.ok) {
      const detail = await readCoreErrorDetail(response);
      throw new CoreRequestError(detail.message, detail.code, response.status, detail.body);
    }
    const next = await response.json() as ResetReview | null;
    signal.throwIfAborted();
    if (next && (next.appId !== appId || next.installationId !== installationId || !uuid.test(next.requestId)
      || !Array.isArray(next.settingKeys) || !Array.isArray(next.groups) || !Number.isSafeInteger(next.secretCount) || next.secretCount < 0
      || typeof next.checkpoint !== "boolean" || typeof next.wasRunning !== "boolean"
      || !phases.includes(next.phase) || !Number.isFinite(Date.parse(next.expiresAt))))
      throw new Error("The reset review belongs to a different installation. Reopen this application's Storage tab.");
    return next;
  }

  function remember(id: string | null) {
    setConfirmed(id);
    try {
      if (id) sessionStorage.setItem(storageKey, id);
      else sessionStorage.removeItem(storageKey);
    } catch { /* Core can recover a pending request even if session storage is unavailable. */ }
  }

  async function run(action: "load" | "preview" | "apply") {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    setBusy(action);
    setError(null);
    try {
      if (action === "apply" && reviewedRequest) remember(reviewedRequest);
      const response = action === "load"
        ? await fetchCore(endpoint, { credentials: "include", cache: "no-store", signal })
        : await sendCsrfJson(endpoint + "/" + action, action === "preview" ? { installationId, checkpoint }
          : { installationId, requestId: reviewedRequest, confirmation }, "POST", signal);
      const result = await readResult(response, signal);
      if (action !== "load" && !result) throw new Error("Core returned an incomplete reset result.");
      if (action === "apply" && result?.requestId !== reviewedRequest)
        throw new Error("Core returned a result for a different reset request. Check the pending reset before trying again.");
      setLoaded(true);
      if (action === "load" && result && confirmed && result.requestId !== confirmed) {
        setReview(null);
        return;
      }
      setReview(result);
      setExpiredReviewId(result?.phase === "reviewed" && Date.parse(result.expiresAt) <= Date.now() ? result.requestId : null);
      if (result) setCheckpoint(result.checkpoint);
      setOutdated(false);
      if (result?.phase === "completed") {
        remember(null);
        await Promise.allSettled([afterApply(), refresh()]);
      }
    } catch (cause) {
      if (signal.aborted || isAuthRequiredRedirectError(cause)) return;
      if (action === "load") setLoaded(false);
      const code = cause instanceof CoreRequestError ? cause.code : null;
      if (action === "apply" && (code === "app_reset_review_changed" || code === "app_reset_confirmation_invalid")) {
        remember(null);
        setReview(null);
        setOutdated(true);
      }
      setError(cause instanceof Error ? cause.message : "Core could not finish the reset request.");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(null);
      }
    }
  }

  function show(value: boolean) {
    setOpen(value);
    if (value) {
      setLoaded(false);
      setOutdated(false);
      setReview(null);
      setCheckpoint(true);
      setExpiredReviewId(null);
      setConfirmation("");
      void run("load");
    } else {
      request.current?.abort();
      request.current = null;
      setBusy(null);
    }
  }

  return <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 p-3">
    <div className="space-y-1">
      <h3 className="text-sm font-medium">Reset application</h3>
      <p className="text-xs text-muted-foreground">Return this installation to its first-run state.</p>
    </div>
    <Dialog open={open} onOpenChange={show}>
      <DialogTrigger asChild><Button variant="outline" size="sm" className="text-destructive-foreground">
        <RotateCcw aria-hidden="true" className="size-4" /> Reset app…
      </Button></DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Reset {appLabel}</DialogTitle>
          <DialogDescription>Reset only the installation of {appId} on this Hosty instance.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {busy === "load" && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> Checking for a pending reset…</p>}
          {error && <div role="alert"><InlineError message={error} /></div>}
          {outdated && <p role="alert" className="text-sm text-muted-foreground">This reset review changed. Check its current status before continuing.</p>}
          {completed ? <p role="status" className="text-sm">{appLabel} was reset. {review.wasRunning ? "The app is running again." : "The app remains stopped."}</p>
            : loaded && <>
              <div className="space-y-2 text-sm">
                <p>Reset removes private data, cache, history and app-owned credentials for every user of this installation. Its declared settings return to their defaults.</p>
                <p className="text-muted-foreground">The package, existing backups, mounted files, host logs, Core accounts and grants are preserved.</p>
              </div>
              {canPreview && <CheckboxRow label="Create a backup before resetting" checked={checkpoint} disabled={!!busy} onChange={value => {
                setCheckpoint(value);
                setReview(null);
                setConfirmation("");
              }} />}
              {review && <>
                <dl className="space-y-2 rounded-md border p-3 text-sm">
                  <div><dt className="font-medium">Pre-reset backup</dt>
                    <dd className="text-muted-foreground">{review.checkpoint ? backupCoverageLabel(review.coverage) : "No new backup selected"}</dd>
                    {review.checkpoint && <dd className="text-muted-foreground">Core stores app credentials and administrator configuration separately from backups.</dd>}</div>
                  <div><dt className="font-medium">Application state</dt>
                    <dd className="text-muted-foreground">{review.wasRunning ? "Core stops the app and starts it again after the reset." : "The app remains stopped."}</dd></div>
                  {review.groups.length > 0 && <div><dt className="font-medium">Private storage groups</dt>
                    <dd className="break-words text-muted-foreground">{review.groups.join(", ")}</dd></div>}
                  {review.secretCount > 0 && <div><dt className="font-medium">App-owned credentials</dt>
                    <dd className="text-muted-foreground">{review.secretCount} {review.secretCount === 1 ? "stored credential" : "stored credentials"}</dd></div>}
                  {review.settingKeys.length > 0 && <div><dt className="font-medium">Settings returned to defaults</dt>
                    <dd className="break-words text-muted-foreground">{review.settingKeys.join(", ")}</dd></div>}
                </dl>
                {expired && !confirmed && <p className="text-sm text-muted-foreground">This review expired. Review the reset again to continue.</p>}
              </>}
              {processing && <p role="status" className="text-sm font-medium">{processing}</p>}
              {recovering && <p className="text-sm text-muted-foreground">Check the current status or retry with the same request.</p>}
              {reviewedRequest && !outdated && (!expired || confirmed) && <div className="space-y-2">
                <label htmlFor={confirmField} className="block text-sm font-medium">Type <code className="break-all">{appId}</code> to confirm</label>
                <Input id={confirmField} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} value={confirmation}
                  onChange={event => setConfirmation(event.target.value)} disabled={!!busy} />
              </div>}
            </>}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => show(false)}>{completed || recovering ? "Close" : "Cancel"}</Button>
          {(outdated || recovering || !loaded && error) && <Button variant="outline" disabled={!!busy}
            onClick={() => void run("load")}>Check reset status</Button>}
          {canPreview && !outdated && (!review || expired) && <Button disabled={!!busy} onClick={() => void run("preview")}>
            {busy === "preview" && <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />} Review reset
          </Button>}
          {loaded && reviewedRequest && !completed && (!expired || confirmed) && !outdated && <Button variant="destructive" disabled={!canApply}
            onClick={() => {
              if (!canApply) return;
              if (activeReview && !confirmed && Date.parse(review.expiresAt) <= Date.now()) {
                setExpiredReviewId(review.requestId);
                return;
              }
              void run("apply");
            }}>
            {busy === "apply" && <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />}
            {busy === "apply" ? "Resetting…" : confirmed || !activeReview ? "Retry reset" : "Reset app"}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
