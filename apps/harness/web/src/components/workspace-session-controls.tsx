"use client";
import { useId, useRef, useState } from "react";
import { Link, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ActionButton } from "@/components/action-feedback";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import type { AssistantSession } from "@/lib/assistant-api";
import { observedSessionStatus } from "@/lib/attention";
import { workflowIsActive, type DevelopmentWorkspace, type useDevelopmentInventory } from "@/lib/development-api";
import { attachedWorkspaceSessionIds } from "@/lib/workspace-navigation";
import type { WorkspaceSessionActions } from "@/lib/use-workspace-session-actions";

export type AttachmentDirectory = Pick<ReturnType<typeof useDevelopmentInventory>, "workspaces" | "loading" | "error" | "refresh">;

function busyReason(session: AssistantSession): string | undefined {
  const status = observedSessionStatus(session);
  if (status === "unknown" || session.stopUnconfirmed) return "Waiting for confirmed agent status";
  if (session.sourceAdmission || !["idle", "cancelled", "abandoned", "failed"].includes(status))
    return "Available when the current turn ends";
}

export function WorkspaceSessionControls({ workspace, actions, directory, sessions, onPick, disabled = false }: {
  workspace: DevelopmentWorkspace; actions: WorkspaceSessionActions; directory?: AttachmentDirectory;
  sessions: readonly AssistantSession[]; onPick?: (sessionId: string) => void; disabled?: boolean;
}) {
  const [joining, setJoining] = useState(false);
  const [recoveringOrigin, setRecoveringOrigin] = useState(false);
  const [selectedSession, setSelectedSession] = useState("");
  const selectId = useId();
  const { busy, retry, pending, run, command, error: actionError } = actions;
  const creatingSession = busy && pending?.kind === "new";
  const attachTrigger = useRef<HTMLButtonElement>(null);
  const active = workflowIsActive(workspace.workflow);
  const workspaces = joining ? directory?.workspaces.filter(w => w.workflow.state !== "deleted") ?? [] : [];
  // A pending discard can retain its directory entry after Core stops projecting its roster.
  const incomplete = !directory || workspaces.some(w => !w.participation && w.workflow.state !== "deleting")
    || !workspaces.some(w => w.id === workspace.id);
  const error = directory?.error || (!directory?.loading && incomplete ? "Workspace associations are unavailable." : "");
  const loading = directory?.loading === true;
  const bindings = new Map<string, DevelopmentWorkspace>();
  for (const space of workspaces) {
    if (!space.participation) continue;
    for (const id of attachedWorkspaceSessionIds(space.participation)) bindings.set(id, space);
  }
  const unbound = joining ? sessions.filter(s => !bindings.has(s.id)) : [];
  const attached = joining ? sessions.filter(s => bindings.has(s.id)) : [];
  const eligible = (session: AssistantSession) => recoveringOrigin || !busyReason(session);
  const canAttach = !disabled && active && !error && !loading && unbound.some(s => s.id === selectedSession && eligible(s));
  const changeJoining = (open: boolean) => {
    if (busy) return;
    setJoining(open);
    if (open) {
      setRecoveringOrigin(false);
      setSelectedSession("");
      directory?.refresh();
    }
  };
  const attach = async () => {
    if (!retry && !canAttach) return;
    const succeeded = retry && pending ? await run(pending) : await command(recoveringOrigin ? "recover-origin" : "attach", {}, selectedSession);
    if (succeeded) setJoining(false);
  };
  return <Dialog open={joining} onOpenChange={changeJoining}>
    <div role="group" aria-label="Session creation" className="flex shrink-0 items-center gap-1">
      <ActionButton size="icon-sm" variant="ghost" className="size-6 text-muted-foreground" aria-label="New session in workspace"
        title={creatingSession ? "Creating session…" : "New session in workspace"} busy={creatingSession}
        disabled={disabled || busy || retry || !active} onClick={() => void command("new")}>
        {!creatingSession && <Plus aria-hidden />}
      </ActionButton>
      <Button ref={attachTrigger} size="icon-sm" variant="ghost" className="size-6 text-muted-foreground" aria-label="Attach session" title="Attach session" disabled={disabled || busy || retry || !active} onClick={() => changeJoining(true)}><Link aria-hidden className="size-3.5" /></Button>
    </div>
    <DialogContent showCloseButton={!busy} onCloseAutoFocus={event => { event.preventDefault(); attachTrigger.current?.focus(); }}>
      <DialogHeader>
        <DialogTitle>{recoveringOrigin ? "Recover originating chat" : "Attach session"}</DialogTitle>
        <DialogDescription>{recoveringOrigin ? "Choose the chat that created this workspace. Recovery uses its recorded run and preparation and keeps the existing agent context."
          : "Choose an unattached idle session. Its next message starts a fresh agent context."}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <FieldGroup><Field>
          <FieldLabel htmlFor={selectId}>Session</FieldLabel>
          <Select value={canAttach ? selectedSession : ""} onValueChange={setSelectedSession} disabled={!!error || loading || busy || retry || !unbound.length}>
            <SelectTrigger id={selectId} className="w-full"><SelectValue placeholder="Choose your session" /></SelectTrigger>
            <SelectContent><SelectGroup>{unbound.map(s => <SelectItem key={s.id} value={s.id} disabled={!eligible(s)}>
              {s.title || "Untitled session"}{!eligible(s) && ` · ${busyReason(s)}`}
            </SelectItem>)}</SelectGroup></SelectContent>
          </Select>
          {loading && <p role="status" className="text-sm text-muted-foreground">Loading sessions…</p>}
          {!loading && !error && !unbound.some(eligible) && <p className="text-sm text-muted-foreground">{recoveringOrigin ? "No unattached sessions." : "No unattached idle sessions."}</p>}
          {(error || actionError) && <FieldError>{error || actionError}</FieldError>}
          {error && directory && <Button variant="outline" disabled={loading || busy} onClick={directory.refresh}>Refresh</Button>}
        </Field></FieldGroup>
        {!error && !!attached.length && <details className="mt-4 text-sm">
          <summary className="cursor-pointer">Already attached ({attached.length})</summary>
          <ul className="mt-2 max-h-48 space-y-2 overflow-auto">{attached.map(session => {
            const space = bindings.get(session.id)!;
            return <li key={session.id}><span className="block truncate">{session.title || "Untitled session"}</span>
              <Button variant="link" size="sm" className="h-auto p-0" disabled={!onPick || busy || retry || space.workflow.state === "deleting"}
                onClick={() => { setJoining(false); onPick?.(session.id); }}>Open {space.name || "workspace"}</Button>
            </li>;
          })}</ul>
        </details>}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy || retry} onClick={() => { setRecoveringOrigin(!recoveringOrigin); setSelectedSession(""); }}>{recoveringOrigin ? "Choose an idle session" : "Recover originating chat"}</Button>
        <Button variant="outline" disabled={busy} onClick={() => changeJoining(false)}>Cancel</Button>
        {retry && pending ? <Button disabled={busy} onClick={() => void attach()}>{busy ? "Attaching…" : "Retry same request"}</Button>
          : <Button disabled={busy || !canAttach} onClick={() => void attach()}>{busy ? "Attaching…" : recoveringOrigin ? "Recover association" : "Attach session"}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
