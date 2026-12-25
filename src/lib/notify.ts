import type { Notification } from "../../shared/notification";
import { plainPreviewText } from "../../shared/plain-preview";
import { t } from "./i18n";
import { finishedNotificationsEnabled, notificationSoundsEnabled, reportNotificationsEnabled } from "./notification-preferences";

export type NotifyFrame = Notification;

export type NotificationTarget = Pick<NotifyFrame, "botId" | "threadId">;

/** On a team's page in the desktop app, its name: notifications then say which place they come from ("Acme · Scout"). */
let placeName: string | null = null;
export function setNotificationPlace(name: string | null) {
  placeName = name;
}

/** Call from the click: browsers may reject a permission request made later from an SSE frame. Resolves to the permission now in force. */
export async function requestNotificationPermission(): Promise<NotificationPermission | null> {
  if (typeof Notification === "undefined") return null;
  try {
    return Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  } catch {
    return Notification.permission;
  }
}

export interface NotificationBotIdentity {
  id: string;
  avatarUrl?: string | null;
}

export function buildNotificationOptions(bot: NotificationBotIdentity): NotificationOptions {
  return { tag: `openmausbot:${bot.id}`, icon: bot.avatarUrl ?? undefined };
}

const placed = (title: string) => (placeName ? `${placeName} · ${title}` : title);
const quietly = (): NotificationOptions => (notificationSoundsEnabled() ? {} : { silent: true });

function showOnPage(title: string, options: NotificationOptions, onOpen: () => void): void {
  new Notification(title, options).onclick = () => {
    window.focus();
    onOpen();
  };
}

/** What a colleague wrote, one notice per person. `inView`: their chat is the one on screen. */
export function showDirectNotification(from: { email: string; name: string; pictureUrl?: string }, words: string, inView: boolean, onOpen: () => void): void {
  if (typeof Notification === "undefined" || (inView && document.hasFocus()) || Notification.permission !== "granted") return;
  showOnPage(placed(from.name), { body: words, tag: `openmausbot:direct:${from.email}`, icon: from.pictureUrl, ...quietly() }, onOpen);
}

export function showNotification(
  frame: NotifyFrame,
  onOpen: (target: NotificationTarget) => void,
  avatarUrl?: string | null,
  visibleThreadId?: string | null,
) {
  if (typeof Notification === "undefined") return;
  if (frame.kind === "done" && !(frame.routine ? reportNotificationsEnabled() : finishedNotificationsEnabled())) return;
  const spend = frame.kind === "spend";
  if (!spend && document.hasFocus() && visibleThreadId === frame.threadId) return;
  if (Notification.permission !== "granted") return;

  const title = placed(frame.title);
  // Entries saved before the harness spoke plain text still carry Markdown.
  const body = plainPreviewText(frame.body);
  const options: NotificationOptions = {
    body,
    ...buildNotificationOptions({ id: frame.botId, avatarUrl }),
    ...(spend ? { tag: "openmausbot:spend", icon: undefined } : {}),
    ...quietly(),
  };
  const shownByPage = () => showOnPage(title, options, () => onOpen({ botId: frame.botId, threadId: frame.threadId }));
  const desktop = window.ogb?.desktopNotifications;
  if (!desktop) return shownByPage();
  void desktop.show({
    title, body, tag: options.tag, silent: options.silent === true, picture: options.icon, botId: frame.botId, threadId: frame.threadId,
    ...(frame.kind === "approval" && frame.denial?.threadId === frame.threadId && desktop.onDeny
      ? { denial: { ...frame.denial, label: t("approval.action.deny") } }
      : {}),
  }).then((shown) => { if (!shown) shownByPage(); }, shownByPage);
}
