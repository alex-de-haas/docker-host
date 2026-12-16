"use client";

import { createContext, useCallback, useContext, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { CircleAlert, CircleCheck, Loader2, X } from "lucide-react";
import { Toast } from "radix-ui";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

type ToastVariant = "success" | "error";
type Notice = { id: number; message: string; variant: ToastVariant };
const ActionToastContext = createContext<(message: string, variant?: ToastVariant) => void>(() => {});

export function useActionToast() {
  return useContext(ActionToastContext);
}

export function ActionToastProvider({ children }: { children: ReactNode }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const nextId = useRef(0);
  const notify = useCallback((message: string, variant: ToastVariant = "success") => {
    const notice = { id: ++nextId.current, message, variant };
    setNotices(current => [...current, notice]);
  }, []);

  return <ActionToastContext.Provider value={notify}>
    {children}
    {notices.length > 0 && <Toast.Provider label="Notification" duration={6_000}>
      {notices.map(({ id, message, variant }) =>
        <Toast.Root key={id} open duration={variant === "error" ? 12_000 : undefined}
          data-slot="action-toast" data-variant={variant} onOpenChange={open => {
            if (!open) setNotices(current => current.filter(notice => notice.id !== id));
          }}>
          <Alert role="presentation" variant={variant === "error" ? "destructive" : "success"} className="pr-10 shadow-lg">
            {variant === "error" ? <CircleAlert aria-hidden /> : <CircleCheck aria-hidden />}
            <Toast.Description className="col-start-2 min-w-0 wrap-anywhere">{message}</Toast.Description>
            <Toast.Close asChild><Button type="button" variant="ghost" size="icon-sm"
              className="absolute top-0.5 right-1" aria-label="Dismiss notification"><X aria-hidden /></Button></Toast.Close>
          </Alert>
        </Toast.Root>)}
      <Toast.Viewport className="pointer-events-none fixed top-4 right-4 z-[60] flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-96 flex-col gap-2 overflow-y-auto rounded-lg outline-none [&>li]:pointer-events-auto" />
    </Toast.Provider>}
  </ActionToastContext.Provider>;
}

type ActionButtonProps = Omit<ComponentProps<typeof Button>, "asChild"> & { busy?: boolean; busyLabel?: string };

export function ActionButton({ busy, busyLabel, children, disabled, ...props }: ActionButtonProps) {
  return <Button {...props} disabled={disabled || busy} aria-busy={busy || undefined}>
    {busy && <Loader2 aria-hidden className="motion-safe:animate-spin" />}
    {busy && busyLabel ? busyLabel : children}
  </Button>;
}
