import type { Notification } from "../shared/notification";
import type { DesktopNotificationChoices, DesktopNotificationNote } from "./desktop-notifications.mjs";

/** `place`: a team's name, put before the title. `picture`: the bot's, on the page's own origin. */
export declare function notifyBanner(
  frame: Pick<Notification, "kind" | "urgent" | "routine" | "title" | "body" | "botId" | "threadId">,
  choices: DesktopNotificationChoices,
  options?: { place?: string | null; picture?: string },
): (Omit<DesktopNotificationNote, "denial" | "tag" | "silent"> & { tag: string; silent: boolean }) | null;
