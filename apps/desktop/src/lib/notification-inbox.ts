import type { AppNotification } from "@pi-desktop/shared";

/**
 * The inbox popover surfaces task failures (D295). Durable completion records
 * feed session outcome indicators and native task notifications.
 */
export function inboxNotifications(
  notifications: AppNotification[],
): AppNotification[] {
  return notifications.filter(
    (notification) => notification.kind !== "task.completed",
  );
}

export function inboxUnreadCount(notifications: AppNotification[]): number {
  return inboxNotifications(notifications).reduce(
    (count, notification) => count + (notification.readAt ? 0 : 1),
    0,
  );
}
