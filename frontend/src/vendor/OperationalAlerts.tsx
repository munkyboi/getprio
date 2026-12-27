import { useEffect, type ReactNode } from "react";
import { useOperationalNotifications } from "./VendorToasts";

export type OperationalAlert = {
  id: string;
  kind: "queue" | "booking";
  title: string;
  body: ReactNode;
  actionLabel: string;
};

export function OperationalAlerts({ scope, alerts, onDismiss, onOpen }: {
  scope: string;
  alerts: OperationalAlert[];
  onDismiss: (alert: OperationalAlert) => void;
  onOpen: (alert: OperationalAlert) => void;
}) {
  const notifications = useOperationalNotifications();
  useEffect(() => { if (scope) notifications?.sync(scope, alerts, { onDismiss, onOpen }); }, [scope, alerts, onDismiss, onOpen, notifications]);
  return null;
}
