"use client";

import { Fragment, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Check, Diamond, Loader2, Pencil, Pin, Trash2, X } from "lucide-react";
import { AppContextIcons } from "@/components/app-context-icons";
import { isWaiting, observedSessionStatus } from "@/lib/attention";
import { workspaceActivityStatus, workspaceSessionIds } from "@/lib/workspace-navigation";
import { cn } from "@/lib/utils";
import { useNavigationPins } from "@/lib/navigation-pins";
import type { AssistantSession } from "@/lib/assistant-api";
import type { DevelopmentWorkspace } from "@/lib/development-api";

// The session picker. Its own file since rows became editable: a row is now a composite — open,
// rename, and the waiting marker — rather than one button, and the page was carrying it.

export type SessionListStatus = "loading" | "ready" | "unavailable";

export function SessionListNotice({ status }: { status: Exclude<SessionListStatus, "ready"> }) {
  return <p role="status" className="flex items-center gap-2 p-3 text-sm text-muted-foreground">
    {status === "loading" ? <><Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />Loading sessions…</> : "Session list unavailable."}
  </p>;
}

export function SessionList({
  sessions,
  listStatus = "ready",
  workspaces,
  userId,
  activeId,
  onPick,
  onRename,
  onDelete,
  deletingSessionIds,
}: {
  sessions: AssistantSession[];
  listStatus?: SessionListStatus;
  workspaces?: readonly DevelopmentWorkspace[];
  userId?: string | null;
  activeId: string | null;
  onPick: (session: AssistantSession) => void;
  onRename: (sessionId: string, title: string) => Promise<void>;
  onDelete: (sessionId: string) => Promise<void>;
  deletingSessionIds?: ReadonlySet<string>;
}) {
  const { pins, togglePin } = useNavigationPins(userId, workspaces);
  // Which row is being renamed, not what it says: the input owns its own text, so a reordering of
  // the list mid-edit cannot move someone's half-typed name onto another session.
  const [editingId, setEditingId] = useState<string | null>(null);
  // Deleting takes the transcript with it and nothing brings it back, so it asks first — in the row
  // rather than in a modal, which keeps the name of what is about to go next to the confirmation.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deleting = useRef(false);

  if (sessions.length === 0) {
    if (listStatus !== "ready") return <SessionListNotice status={listStatus} />;
    return <p className="p-3 text-xs text-muted-foreground">No sessions yet. Start a new session when you’re ready.</p>;
  }

  const workspaceBySession = new Map<string, DevelopmentWorkspace>();
  for (const workspace of workspaces ?? []) {
    for (const id of workspaceSessionIds(workspace)) workspaceBySession.set(id, workspace);
  }
  const pinnedSessions = sessions.filter(record => pins.has(`session:${record.id}`));
  const orderedSessions = pinnedSessions.length
    ? [...pinnedSessions, ...sessions.filter(record => !pins.has(`session:${record.id}`))]
    : sessions;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {!!pinnedSessions.length && <h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">Pinned</h3>}
      {orderedSessions.map((record, index) => {
        const status = workspaceActivityStatus(observedSessionStatus(record), workspaceBySession.get(record.id));
        const pinned = index < pinnedSessions.length;
        const pinLabel = pinned ? "Unpin" : "Pin";
        const row = <div
          className={cn(
            "group flex items-center gap-1 rounded-md pr-1 transition-colors hover:bg-muted",
            record.id === activeId && "bg-muted",
          )}
        >
          {deletingId === record.id || deletingSessionIds?.has(record.id) ? (
            <div className="min-w-0 flex-1 px-2 py-1.5">
              <div className="truncate text-sm font-normal">{record.title || "Untitled session"}</div>
              <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
                <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden />Deleting…
              </span>
            </div>
          ) : confirmingId === record.id ? (
            <div className="flex min-w-0 flex-1 items-center gap-1 px-2 py-1.5">
              <span className="min-w-0 flex-1 truncate text-sm">
                Delete “{record.title || "Untitled session"}”?
              </span>
              <button
                type="button"
                aria-label="Confirm delete"
                disabled={deletingId !== null}
                onClick={async () => {
                  if (deleting.current) return;
                  deleting.current = true;
                  setConfirmingId(null);
                  setDeletingId(record.id);
                  try {
                    await onDelete(record.id);
                  } catch {
                    // The page shows the error and the row can be retried.
                  } finally {
                    deleting.current = false;
                    setDeletingId(null);
                  }
                }}
                className="shrink-0 rounded-md p-1.5 text-destructive-foreground hover:bg-destructive/10 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-brand focus-visible:ring-0"
              >
                <Check className="h-3.5 w-3.5" aria-hidden />
              </button>
              <button
                type="button"
                disabled={deletingId !== null}
                aria-label="Keep session"
                onClick={() => setConfirmingId(null)}
                className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:text-foreground outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-brand focus-visible:ring-0"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          ) : editingId === record.id ? (
            <SessionTitleInput
              title={record.title ?? ""}
              onCommit={async (title) => {
                setEditingId(null);
                await onRename(record.id, title);
              }}
              onCancel={() => setEditingId(null)}
            />
          ) : (
            <>
              <button
                type="button"
                onClick={() => onPick(record)}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-brand focus-visible:ring-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-normal">{record.title || "Untitled session"}</div>
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    {isWaiting(status) && (
                      // Marked as well as ordered: ordering alone is invisible to someone who has not seen the
                      // list before, and the row has to say *why* it is first.
                      <Diamond className="size-3 shrink-0 text-warning-foreground" aria-hidden="true" />
                    )}
                    <span className="tabular-nums">{new Date(record.createdAt).toLocaleString()}</span>
                    <span aria-hidden>·</span>
                    <span className={cn(isWaiting(status) && "font-medium text-warning-foreground")}>
                      {isWaiting(status) ? "waiting for you" : status === "unknown" ? "activity unconfirmed" : status}
                    </span>
                  </div>
                </div>
                <AppContextIcons ids={record.appIds ?? []} apps={record.contextApps} />
              </button>
              {userId && <button
                type="button"
                aria-label={`${pinLabel} ${record.title || "session"}`}
                title={`${pinLabel} session`}
                onClick={() => togglePin(`session:${record.id}`)}
                className={cn("shrink-0 rounded-md p-1.5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand",
                  !pinned && "[@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100")}
              >
                <Pin className="size-3.5" aria-hidden />
              </button>}
              {/* Kept out of the row button rather than inside it: a button within a button is invalid,
                  and the rename must not double as "open this session". Focus reveals it too, so it is
                  reachable without a pointer. */}
              <button
                type="button"
                aria-label={`Rename ${record.title || "session"}`}
                onClick={() => setEditingId(record.id)}
                className="shrink-0 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-brand focus-visible:ring-0"
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden />
              </button>
              <button
                type="button"
                aria-label={`Delete ${record.title || "session"}`}
                onClick={() => setConfirmingId(record.id)}
                className="shrink-0 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity hover:text-destructive-foreground focus-visible:opacity-100 group-hover:opacity-100 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-brand focus-visible:ring-0"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
              </button>
            </>
          )}
        </div>;
        return <Fragment key={record.id}>
          {!!pinnedSessions.length && index === pinnedSessions.length &&
            <h3 className="mt-2 border-t px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">Other sessions</h3>}
          {row}
        </Fragment>;
      })}
    </div>
  );
}

export function SessionTitleInput({
  title,
  onCommit,
  onCancel,
}: {
  title: string;
  onCommit: (title: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(title);
  // An edit ends exactly once. Enter, Escape and blur are three ways into the same ending, and
  // whether a browser also fires blur while the input is being removed is not something to depend
  // on: without this, Escape could still commit what it discarded, and Enter could send the rename
  // twice.
  const settled = useRef(false);
  const settle = (end: () => void) => {
    if (settled.current) {
      return;
    }
    settled.current = true;
    end();
  };

  return (
    <Input
      aria-label="Session title"
      autoFocus
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          settle(() => void onCommit(value));
        }
        if (event.key === "Escape") {
          event.preventDefault();
          settle(onCancel);
        }
      }}
      // Blur commits rather than discards: clicking away from a name you just typed reads as
      // finishing, and losing it would be the same theft as dropping a draft.
      onBlur={() => settle(() => void onCommit(value))}
      placeholder="Name this session…"
      className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-brand focus-visible:ring-0"
    />
  );
}
