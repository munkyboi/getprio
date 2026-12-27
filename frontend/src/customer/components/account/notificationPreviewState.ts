export type UnreadPreview<T extends { id: string }> = { unreadCount: number; notifications: T[] };

export function hidePendingNotifications<T extends { id: string }>(data: UnreadPreview<T> | undefined, pending: ReadonlySet<string>) {
  if (!data) return undefined;
  const notifications = data.notifications.filter(item => !pending.has(item.id));
  return { ...data, notifications, unreadCount: Math.max(0, data.unreadCount - (data.notifications.length - notifications.length)) };
}

export function removeReadNotification<T extends { id: string }>(data: UnreadPreview<T> | undefined, id: string) {
  return hidePendingNotifications(data, new Set([id]));
}

export async function readPreviewNotification(
  id: string,
  pending: Set<string>,
  actions: { changed: () => void; post: () => Promise<unknown>; commit: () => void; refresh: () => Promise<unknown>; failed: () => void }
) {
  if (pending.has(id)) return;
  pending.add(id);
  actions.changed();
  try {
    try {
      await actions.post();
    } catch {
      actions.failed();
      return;
    }
    actions.commit();
    try {
      await actions.refresh();
    } catch {
      // The read succeeded. A later query refresh can recover the preview.
    }
  } finally {
    pending.delete(id);
    actions.changed();
  }
}
