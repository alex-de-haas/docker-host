"use client";

import { fetchCore } from "../core-transport.js";


import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Check, CheckCheck, CircleAlert, Info, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/reui/operation-toast";
import { cn } from "@/lib/utils";
import { isAuthRequiredRedirectError } from "../core-api";
import { CoreEventNames, subscribeToCoreEvents } from "../events/core-event-stream";
import { useShellActions } from "../shell-context";
import type {
  NotificationMarkReadResponse,
  NotificationsResponse,
  ShellNotification,
} from "../types";

const LIST_LIMIT = 20;
const POLL_INTERVAL_MS = 30_000;

async function fetchNotifications(coreOrigin: string): Promise<NotificationsResponse | null> {
  const response = await fetchCore(`${coreOrigin}/api/notifications?limit=${LIST_LIMIT}`, {
    credentials: "include",
  });
  // A background poll must not hijack navigation; the main shell refresh owns auth redirects.
  return response.ok ? ((await response.json()) as NotificationsResponse) : null;
}

// Rendered only in Shell's top strip since app-ui-surfaces moved it there, so it is sized and placed
// for a header rather than carrying a second set of sidebar-footer styles nothing uses.
export function NotificationBell() {
  const { coreOrigin, sendCsrfJson } = useShellActions();
  const [items, setItems] = useState<ShellNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const revision = useRef(0);
  const writes = useRef(0);
  const reconcile = useRef(false);
  // Ids already counted toward `unread`, so a re-delivered or already-loaded notification
  // is not double-counted by the SSE stream.
  const knownIds = useRef<Set<string>>(new Set());

  useEffect(() => {
    mounted.current = true;
    const lifetime = revision;
    return () => {
      mounted.current = false;
      lifetime.current++;
    };
  }, []);

  const load = useCallback(async () => {
    if (writes.current) { reconcile.current = true; return; }
    const current = ++revision.current;
    await fetchNotifications(coreOrigin).then((data) => {
      if (!data || !mounted.current || current !== revision.current) {
        return;
      }

      data.notifications.forEach((n) => knownIds.current.add(n.id));
      setItems(data.notifications);
      setUnread(data.unreadCount);
    }, () => {
      // Transient network error; the next poll or SSE event recovers.
    });
  }, [coreOrigin]);

  // Polling fallback for when the stream is unavailable entirely. The initial load comes from the
  // subscription below, which syncs on connect — no need to fire the same request twice on mount.
  useEffect(() => {
    const id = window.setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [load]);

  // Live updates over Core's shared event stream (best-effort; polling covers any gap). The stream
  // is the same connection the shell uses for app state — one per tab, not one per component.
  // `onSync` re-reads the inbox on connect and on every reconnect, which is what the old dedicated
  // stream lacked: a notification that arrived while the connection was down used to sit unseen
  // until the next 30s poll.
  useEffect(
    () =>
      subscribeToCoreEvents(coreOrigin, {
        names: [CoreEventNames.notification],
        onSync: load,
        // A notification carries its own payload, so the row can be applied without a round trip.
        onEvent: (_name, data) => {
          if (!mounted.current) {
            return;
          }

          const view = data as ShellNotification | null;
          if (!view?.id) {
            return;
          }

          revision.current++;
          const isNew = !knownIds.current.has(view.id);
          knownIds.current.add(view.id);
          setItems((current) => [view, ...current.filter((n) => n.id !== view.id)].slice(0, LIST_LIMIT));
          if (isNew && !view.read) {
            setUnread((current) => current + 1);
          }
        },
      }),
    [coreOrigin, load],
  );

  // Refresh when the panel is opened.
  useEffect(() => {
    if (open) {
      void load();
    }
  }, [open, load]);

  const markRead = useCallback(async (ids: string[] | null) => {
    const current = ++revision.current;
    writes.current++;
    try {
      const response = await sendCsrfJson(`${coreOrigin}/api/notifications/read`, { ids });
      const data = (await response.json()) as NotificationMarkReadResponse;
      if (!mounted.current || current !== revision.current) return;
      setUnread(data.unreadCount);
      if (ids === null) setItems((items) => items.map(n => n.read ? n : { ...n, read: true }));
    } finally {
      // Re-read after overlapping writes or an SSE delivery: the POST count and the
      // new notification may describe different snapshots of the inbox.
      if (current !== revision.current) reconcile.current = true;
      writes.current--;
      if (mounted.current && !writes.current && reconcile.current) {
        reconcile.current = false;
        void load();
      }
    }
  }, [coreOrigin, load, sendCsrfJson]);

  const markAllRead = useCallback(async () => {
    setBusy(true);
    try {
      await markRead(null);
    } catch (error) {
      // sendCsrfJson throws on failure (auth-required triggers a login redirect, so stay silent there);
      // any other failure is surfaced so "mark all read" doesn't silently no-op (S-M1).
      if (!isAuthRequiredRedirectError(error)) {
        toast.error("Could not mark notifications as read", {
          description: error instanceof Error ? error.message : undefined,
        });
      }
    } finally {
      if (mounted.current) {
        setBusy(false);
      }
    }
  }, [markRead]);

  const activate = useCallback(
    async (notification: ShellNotification) => {
      if (!notification.read) {
        setItems((current) => current.map((n) => (n.id === notification.id ? { ...n, read: true } : n)));
        setUnread((current) => Math.max(0, current - 1));
        try {
          await markRead([notification.id]);
        } catch {
          // Optimistic update stands; the next load reconciles.
        }
      }

      const href = notification.link ? safeHttpUrl(notification.link) : null;
      if (href) {
        window.open(href, "_blank", "noopener,noreferrer");
        setOpen(false);
      }
    },
    [markRead],
  );

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="relative"
          title="Notifications"
          aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
        >
          <Bell className="h-4 w-4" />
          {unread > 0 && (
            <span className="absolute right-0 top-0 flex min-w-3.5 items-center justify-center rounded-full bg-rose-600 px-0.5 text-[9px] font-semibold leading-3.5 text-white">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="end"
        sideOffset={8}
        className="w-80 p-0"
      >
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-sm font-medium">Notifications</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            disabled={busy || unread === 0}
            onClick={() => void markAllRead()}
          >
            <CheckCheck className="h-3.5 w-3.5" />
            Mark all read
          </Button>
        </div>
        <div className="max-h-96 overflow-y-auto">
          {items.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-muted-foreground">No notifications</div>
          ) : (
            items.map((notification) => (
              <NotificationRow
                key={notification.id}
                notification={notification}
                onActivate={() => void activate(notification)}
              />
            ))
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NotificationRow({
  notification,
  onActivate,
}: {
  notification: ShellNotification;
  onActivate: () => void;
}) {
  const willNavigate = notification.link !== null && safeHttpUrl(notification.link) !== null;
  const severity = notificationSeverity(notification.level);
  const SeverityIcon = severity.icon;
  return (
    <DropdownMenuItem
      onSelect={(event) => {
        // Keep the panel open when a click only marks the item read (nothing to navigate to).
        if (!willNavigate) {
          event.preventDefault();
        }
        onActivate();
      }}
      className={cn(
        "flex cursor-pointer items-start gap-2 rounded-none border-b px-3 py-2 last:border-b-0",
        !notification.read && "bg-accent/40",
      )}
    >
      <SeverityIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0", severity.className)} />
      <span className="sr-only">{severity.label}: </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className={cn("truncate text-sm", !notification.read && "font-medium")}>{notification.title}</span>
          <span className="shrink-0 text-[10px] text-muted-foreground">{relativeTime(notification.createdAt)}</span>
        </span>
        {notification.body && (
          <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">{notification.body}</span>
        )}
      </span>
    </DropdownMenuItem>
  );
}

// Only allow http(s) (relative links resolve against the Shell origin). Blocks app-provided
// links using dangerous schemes such as javascript: or data:.
function safeHttpUrl(link: string): string | null {
  try {
    const url = new URL(link, window.location.origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function notificationSeverity(level: string) {
  switch (level) {
    case "success": return { icon: Check, label: "Success", className: "text-success-foreground" };
    case "warning": return { icon: TriangleAlert, label: "Warning", className: "text-warning-foreground" };
    case "error": return { icon: CircleAlert, label: "Error", className: "text-destructive-foreground" };
    case "info": return { icon: Info, label: "Information", className: "text-info-foreground" };
    default: return { icon: Info, label: "Notification", className: "text-muted-foreground" };
  }
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) {
    return "";
  }

  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 60) {
    return "now";
  }

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d`;
  }

  const weeks = Math.floor(days / 7);
  if (weeks < 5) {
    return `${weeks}w`;
  }

  return new Date(iso).toLocaleDateString();
}
