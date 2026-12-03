import type { ServerFrame } from "../../shared/wire";
import type { Action } from "./store";

type PeripheralUpdate = {
  key: "routines" | "webhooks" | "notifications";
  action: Action;
};

export function peripheralUpdate(frame: ServerFrame): PeripheralUpdate | undefined {
  switch (frame.kind) {
    case "routine":
      return { key: "routines", action: { type: "routinePatched", routine: frame.routine } };
    case "routine.deleted":
      return { key: "routines", action: { type: "routineDeleted", routineId: frame.routineId } };
    case "routine.run":
      return { key: "routines", action: { type: "routineRunPatched", run: frame.run } };
    case "webhook":
      return { key: "webhooks", action: { type: "webhookPatched", webhook: frame.webhook } };
    case "webhook.attempt":
      return { key: "webhooks", action: { type: "webhookAttempted", attempt: frame.attempt } };
    case "webhook.deleted":
      return { key: "webhooks", action: { type: "webhookDeleted", webhookId: frame.webhookId } };
    case "notifications.read":
      return { key: "notifications", action: { type: "notificationsRead", ids: frame.ids } };
  }
}

const MAX_PENDING_UPDATES = 256;

export function appendPeripheralUpdate(updates: Action[] | null, action: Action): Action[] | null {
  if (!updates || updates.length >= MAX_PENDING_UPDATES) return null;
  updates.push(action);
  return updates;
}
