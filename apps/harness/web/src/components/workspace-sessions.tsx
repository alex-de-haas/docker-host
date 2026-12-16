"use client";
import { useTaskExecutionSummary } from "@/lib/task-execution-api";
import { useRef, useState } from "react";
import { ChevronRight, Loader2, MoreHorizontal, Pin, PinOff } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { lastSeenText } from "@/lib/attention";
import { useNavigationPins } from "@/lib/navigation-pins";
import { groupWorkspaceActivity, workspaceActivityRows } from "@/lib/workspace-navigation";
import type { WorkspaceNativeThread } from "@/lib/native-subagents";
import { ChatLink } from "./session-subagents";
import { WorkspaceSessionControls, type AttachmentDirectory } from "./workspace-session-controls";
import { WorkspaceSectionHeading } from "./workspace-section-heading";
import type { AssistantSession } from "@/lib/assistant-api";
import type { DevelopmentWorkspace } from "@/lib/development-api";
import { useWorkspaceSessionActions, type WorkspaceSessionActions } from "@/lib/use-workspace-session-actions";

type Props = { attachmentDirectory?: AttachmentDirectory; chats?: readonly AssistantSession[]; now?: number; nativeThreads?: readonly WorkspaceNativeThread[]; actions?: WorkspaceSessionActions; workspace: DevelopmentWorkspace; sessionId?: string; running?: boolean; refresh: () => void; onSelect?: (session: AssistantSession) => void; onPick?: (sessionId: string) => void; onDelete?: (sessionId: string) => Promise<void>; deletingSessionIds?: ReadonlySet<string>; workspaceDeleting?: boolean };
export function WorkspaceSessions({ workspace, attachmentDirectory, chats = [], now, nativeThreads = [], sessionId, running, refresh, onSelect, actions, onPick, onDelete, deletingSessionIds, workspaceDeleting }: Props) {
  const participation = workspace.participation;
  const { pins, togglePin } = useNavigationPins(participation?.viewerUserId);
  const execution = useTaskExecutionSummary(workspace.id, participation?.revision);
  const [deleting, setDeleting] = useState<{ sessionId: string; title: string } | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const section = useRef<HTMLElement>(null);
  const localActions = useWorkspaceSessionActions(actions ? undefined : workspace, refresh, onSelect);
  const sessionActions = actions ?? localActions;
  const { busy, retry, pending, run, command, error } = sessionActions;
  const [mountedAt] = useState(Date.now);
  const rows = workspaceActivityRows(workspace, chats, now ?? mountedAt);
  const grouped = groupWorkspaceActivity(rows);
  const accessibleIds = new Set(grouped.chats.filter(({ row }) => row.binding.canOpen).map(({ row }) => row.binding.sessionId));
  const ownChats = new Map(chats.filter(chat => accessibleIds.has(chat.id)).map(chat => [chat.id, chat]));
  const childrenByParent = new Map<string, AssistantSession[]>();
  for (const chat of ownChats.values()) {
    const parent = chat.parentSessionId && ownChats.get(chat.parentSessionId);
    if (!parent || parent.subagents?.some(child => child.id === chat.id && child.chatAvailable === false)) continue;
    const children = childrenByParent.get(parent.id);
    if (children) children.push(chat); else childrenByParent.set(parent.id, [chat]);
  }
  const isDeleting = (id: string) => removingId === id || deletingSessionIds?.has(id);
  const deletionLocked = workspaceDeleting || rows.some(({ binding }) => binding.canOpen && isDeleting(binding.sessionId));
  const taskLabels = (binding: (typeof rows)[number]["binding"]) => {
    const task = execution.summary?.sessions.find(row => row.appId === binding.appId && row.ownerId === binding.userId && row.sessionId === binding.sessionId);
    const title = binding.title || task?.title;
    const executor = task?.executor;
    if (!executor) return { title };
    if (executor.kind === "option") return { title, label: executor.name };
    return { title, label: executor.kind === "none" ? "No profile" : `Task-specific executor · ${executor.name}` };
  };
  const renderExecution = ({ binding, status, lastSeen }: (typeof rows)[number]) => {
    const { label, title } = taskLabels(binding);
    return <li key={JSON.stringify([binding.appId, binding.userId, binding.sessionId])} className="min-w-0 px-2 py-1">
      <span className="block truncate">{label ?? title ?? "Agent execution"}</span>
      {label && title && <span className="block truncate text-muted-foreground">{title}</span>}
      <span className="block text-muted-foreground">{participation?.members.find(m => m.userId === binding.userId)?.name ?? "Participant"} · {lastSeen ? lastSeenText(lastSeen) : status.replaceAll("_", " ")}</span>
    </li>;
  };
  return <section ref={section} aria-label="Workspace sessions" data-workspace-section className="space-y-3 text-xs">
    <WorkspaceSectionHeading actions={participation && <WorkspaceSessionControls key={`${participation.viewerUserId}:${workspace.id}`} workspace={workspace} actions={sessionActions} directory={attachmentDirectory} sessions={chats} onPick={onPick} disabled={deletionLocked} />} informationLabel="About workspace sessions" information="Attached chats share workspace files. Task executions show the profile used for that attempt; owners and private conversations retain their access rules.">Sessions</WorkspaceSectionHeading>
    {!!execution.summary?.roots.length && <nav aria-label="Workspace root tasks" className="space-y-1">{execution.summary.roots.map(root => <a key={root.taskRef.id} href={root.path} className="block text-primary underline">{root.number} · {root.title}</a>)}</nav>}
    {execution.error && <p role="status" className="text-muted-foreground">Task attribution is unavailable. {execution.error}</p>}
    {!!grouped.chats.length && <ul aria-label="Chats" className="space-y-1">{grouped.chats.map(({ row: { binding: s, status, lastSeen }, executions }) => {
      const selected = s.canOpen && s.sessionId === sessionId;
      const pinKey = `session:${s.sessionId}`;
      const pinned = s.canOpen && pins.has(pinKey);
      const deletingRow = s.canOpen && isDeleting(s.sessionId);
      const own = s.canOpen ? ownChats.get(s.sessionId) : undefined;
      const parent = own?.parentSessionId && ownChats.get(own.parentSessionId);
      const children = s.canOpen ? childrenByParent.get(s.sessionId) ?? [] : [];
      const threads = selected ? nativeThreads : [];
      const hasActivity = executions.length > 0 || threads.length > 0 || children.length > 0;
      const inactive = ["idle", "failed"].includes(s.status) && status !== "unknown" && !(selected && running);
      const { label, title } = taskLabels(s);
      const description = <><span className="block truncate">{label ?? title ?? "Untitled session"}</span>
        {label && <span className="block truncate text-muted-foreground">{title || "Untitled session"}</span>}
        {deletingRow ? <span role="status" className="flex items-center gap-1 text-muted-foreground"><Loader2 className="size-3 motion-safe:animate-spin" aria-hidden />Deleting…</span>
          : <span className="block truncate text-muted-foreground">{participation?.members.find(m => m.userId === s.userId)?.name ?? "Participant"} · {lastSeen ? lastSeenText(lastSeen) : status.replaceAll("_", " ")}</span>}</>;
      return <Collapsible asChild key={`${s.appId}:${s.userId}:${s.sessionId}`}><li>
        <div className={`flex items-center gap-1 rounded-md pr-1 ${selected ? "bg-accent" : ""}`}>
          {s.canOpen && !deletingRow ? <Button type="button" variant="ghost" className="h-auto min-w-0 flex-1 justify-start px-2 py-2 text-left text-xs font-normal" aria-label={`Open session ${s.title || "Untitled session"}`} aria-current={selected ? "page" : undefined} disabled={!onPick || workspaceDeleting} onClick={() => onPick?.(s.sessionId)}><span className="min-w-0 flex-1">{description}</span></Button>
            : <div className="min-w-0 flex-1 px-2 py-2">{description}</div>}
          {pinned && <Pin className="size-3 shrink-0 text-muted-foreground" role="img" aria-label="Pinned" />}
          {s.canOpen && !workspaceDeleting && !deletingRow && <DropdownMenu>
            <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" className="size-6 shrink-0 text-muted-foreground" disabled={busy || retry || deletionLocked} aria-label={`Session actions for ${s.title}`}><MoreHorizontal className="size-3.5" aria-hidden /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (deleting) event.preventDefault(); }}>
              <DropdownMenuItem disabled={busy || retry || deletionLocked || !inactive} onSelect={() => void command("detach", {}, s.sessionId)}>Detach session</DropdownMenuItem>
              {participation?.viewerUserId && <DropdownMenuItem onSelect={() => togglePin(pinKey, `workspace:${workspace.id}`)}>
                {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}{pinned ? "Unpin session" : "Pin session"}
              </DropdownMenuItem>}
              {onDelete && <DropdownMenuItem variant="destructive" disabled={busy || retry || deletionLocked} onSelect={() => setDeleting({ sessionId: s.sessionId, title: s.title || "Untitled session" })}>Delete session…</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>}
          {!s.canOpen && <span className="shrink-0 text-muted-foreground">Private chat</span>}
          {hasActivity && <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="icon-sm" className="size-6 shrink-0 text-muted-foreground [&[data-state=open]>svg]:rotate-90" aria-label={`Activity for ${s.title || "Untitled session"}`}><ChevronRight aria-hidden /></Button></CollapsibleTrigger>}
        </div>
        {parent && onPick && !workspaceDeleting && <div className="pl-2"><ChatLink id={parent.id} onOpen={onPick}>Parent chat · {parent.title || "Untitled session"}</ChatLink></div>}
        {hasActivity && <CollapsibleContent className="ml-3 border-l pl-2">
          {!!executions.length && <ul aria-label="Agent executions">{executions.map(renderExecution)}</ul>}
          {!!threads.length && <ul aria-label="Native subagents">{threads.map(thread => <li key={thread.key} className="min-w-0 px-2 py-1">
            <span className="block truncate">{thread.label}</span>
            <span className="text-muted-foreground">{thread.parent} · {thread.status}</span>
          </li>)}</ul>}
          {!!children.length && <ul aria-label="Child chats">{children.map(chat => <li key={chat.id} className="px-2 py-1">
            {onPick && !workspaceDeleting ? <ChatLink id={chat.id} onOpen={onPick}>{chat.title || "Untitled session"}</ChatLink> : chat.title || "Untitled session"}
          </li>)}</ul>}
        </CollapsibleContent>}
      </li></Collapsible>;
    })}</ul>}
    {!!grouped.standalone.length && <div><h4 className="font-medium text-muted-foreground">Agent activity</h4>
      <ul aria-label="Agent executions">{grouped.standalone.map(renderExecution)}</ul></div>}
    {!rows.length && <p className="text-muted-foreground">No sessions.</p>}
    {execution.summary?.sessions.filter(row => !rows.some(({ binding: s }) => s.appId === row.appId && s.userId === row.ownerId && s.sessionId === row.sessionId)).map(row => <div key={row.executionId} className="rounded-md border border-dashed px-2 py-2">
      <span className="block truncate">{row.executor?.kind === "option" ? row.executor.name : row.executor?.kind === "none" ? "No profile" : "Task-specific executor"}</span>
      <span className="block truncate text-muted-foreground">{row.title} · {row.associationState}</span>
      {row.historyPath && !workspaceDeleting && <a className="text-primary underline" href={row.historyPath}>Open retained history</a>}
    </div>)}
    <Dialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null); }}>
      <DialogContent onCloseAutoFocus={event => { event.preventDefault(); section.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }}>
        <DialogHeader><DialogTitle>Delete session?</DialogTitle><DialogDescription>Permanently delete “{deleting?.title}” and its conversation history? Harness stops any active run and detaches this chat. Workspace files and other conversations stay available.</DialogDescription></DialogHeader>
        <DialogFooter><Button variant="outline" onClick={() => setDeleting(null)}>Keep session</Button>
          <Button variant="destructive" disabled={deletionLocked || busy || retry} onClick={async () => {
            if (!deleting || !onDelete || deletionLocked) return;
            setDeleting(null); setRemovingId(deleting.sessionId);
            try { await onDelete(deleting.sessionId); }
            catch { /* The conversation surface reports the error. */ }
            finally { setRemovingId(null); refresh(); }
          }}>Delete session</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {error && <p role="alert" className="text-destructive-foreground">{error}</p>}
    {retry && !busy && pending && <Button size="sm" variant="outline" disabled={deletionLocked} onClick={() => void run(pending)}>Retry same request</Button>}
  </section>;
}
