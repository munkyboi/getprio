import { createVendorNotificationQueue } from "./notificationQueue";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Toast, ToastClose, ToastContent, ToastDescription, ToastProvider, ToastTitle, ToastViewport, ToastPortal, useToastManager } from "./components/ui/toast";
import { notifications as customerNotifications } from "@mantine/notifications";
import { VendorPortal } from "./portal";
import { Button } from "./components/ui/button";

type OperationalAlert = { id: string; kind: "queue" | "booking"; title: string; body: ReactNode; actionLabel: string };
type OperationalHandlers = { onDismiss: (alert: OperationalAlert) => void; onOpen: (alert: OperationalAlert) => void };
const OperationalContext = createContext<{ sync: (scope: string, alerts: OperationalAlert[], handlers: OperationalHandlers) => void } | null>(null);
const NotificationContext = createContext<ReturnType<typeof createVendorNotificationQueue> | null>(null);

export function VendorToastProvider({ children }: { children: ReactNode }) {
  return <ToastProvider timeout={4000} limit={Number.MAX_SAFE_INTEGER}><NotificationBridge>{children}</NotificationBridge></ToastProvider>;
}

function NotificationBridge({ children }: { children: ReactNode }) {
  const { add, close } = useToastManager();
  const notifications = useMemo(() => createVendorNotificationQueue(add), [add]);
  const operational = useRef<{ scope: string; ids: Set<string>; handlers: OperationalHandlers | null }>({ scope: "", ids: new Set(), handlers: null });
  const operations = useMemo(() => ({ sync(scope: string, alerts: OperationalAlert[], handlers: OperationalHandlers) {
    const state = operational.current;
    state.handlers = handlers;
    if (scope !== state.scope) {
      state.scope = scope;
      for (const id of state.ids) close(id);
      state.ids.clear();
    }
    for (const alert of alerts) {
      const id = `operational:${scope}:${alert.kind}:${alert.id}`;
      if (state.ids.has(id)) continue;
      state.ids.add(id);
      add({ id, title: alert.title, description: alert.body, timeout: 0,
        data: { operational: { actionLabel: alert.actionLabel, onOpen: () => operational.current.handlers?.onOpen(alert) } },
        onClose: () => { if (operational.current.scope === scope && operational.current.ids.delete(id)) operational.current.handlers?.onDismiss(alert); },
      });
    }
  } }), [add, close]);
  useEffect(() => { notifications.activate(); return () => notifications.dispose(); }, [notifications]);
  return <NotificationContext.Provider value={notifications}><OperationalContext.Provider value={operations}>{children}</OperationalContext.Provider></NotificationContext.Provider>;
}

export function useOptionalVendorNotifications() { return useContext(NotificationContext); }
export function useOperationalNotifications() { return useContext(OperationalContext); }

export function useVendorNotifications() {
  const notifications = useContext(NotificationContext);
  if (!notifications) throw new Error("Vendor notifications require a scoped provider.");
  return notifications;
}

export function useScopedNotifications() {
  return useContext(NotificationContext) || customerNotifications;
}

export function VendorToastViewport() {
  const { toasts } = useToastManager<{ icon?: ReactNode; operational?: { actionLabel: string; onOpen: () => void } }>();
  const container = useContext(VendorPortal);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  useEffect(() => { setPortalContainer(container?.current || null); }, [container]);
  return <ToastPortal container={portalContainer}><ToastViewport className="vendor-toast-viewport" aria-label="Dashboard notifications">
    {toasts.map(item => <Toast key={item.id} toast={item} className="vendor-toast">
      <ToastContent className="vendor-toast-content">
        {item.data?.icon ? <span aria-hidden>{item.data.icon}</span> : null}
        <div className="vendor-toast-message"><ToastTitle /><ToastDescription />{item.data?.operational ? <Button type="button" variant="outline" onClick={item.data.operational.onOpen}>{item.data.operational.actionLabel}</Button> : null}</div>
        <ToastClose aria-label="Dismiss notification" render={<Button variant="ghost" size="icon" />} />
      </ToastContent>
    </Toast>)}
  </ToastViewport></ToastPortal>;
}
