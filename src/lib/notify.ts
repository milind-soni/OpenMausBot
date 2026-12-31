import type { Notification } from "../../shared/notification";
import { plainPreviewText } from "../../shared/plain-preview";
import { b64u, fromB64u, utf8 } from "./e2e/bytes";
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

type Denial = NonNullable<NotifyFrame["denial"]> & { label: string };

/** The desktop app shows it where it can, and hands `target` back with a click; elsewhere, and where it shows nothing, the
 * page shows its own. */
function show(title: string, options: NotificationOptions & { body: string }, target: NotificationTarget, onOpen: () => void, denial?: Denial): void {
  const shownByPage = () => {
    new Notification(title, options).onclick = () => {
      window.focus();
      onOpen();
    };
  };
  const desktop = window.ogb?.desktopNotifications;
  if (!desktop) return shownByPage();
  void desktop.show({ title, body: options.body, tag: options.tag, silent: options.silent === true, picture: options.icon, ...target, ...(denial ? { denial } : {}) })
    .then((shown) => { if (!shown) shownByPage(); }, shownByPage);
}

/** Installed desktop apps take a notice's target only as two ids of word characters, so a person stands in it as this word
 * and their address in base64url. */
const PERSON = "person";

/** The colleague whose message a clicked notice told; null when a bot sent it. */
export function personOfNotice({ botId, threadId }: NotificationTarget): string | null {
  const email = botId === PERSON ? fromB64u(threadId) : null;
  return email && new TextDecoder().decode(email);
}

/** What a colleague wrote, one notice per person. `inView`: their chat is the one on screen. */
export function showDirectNotification(from: { email: string; name: string; pictureUrl?: string }, words: string, inView: boolean, onOpen: () => void): void {
  if (typeof Notification === "undefined" || (inView && document.hasFocus()) || Notification.permission !== "granted") return;
  show(placed(from.name), { body: words, tag: `openmausbot:direct:${from.email}`, icon: from.pictureUrl, ...quietly() }, { botId: PERSON, threadId: b64u(utf8(from.email)) }, onOpen);
}

export function showNotification(
  frame: NotifyFrame,
  onOpen: (target: NotificationTarget) => void,
  avatarUrl?: string | null,
  visibleThreadId?: string | null,
) {
  if (typeof Notification === "undefined") return;
  const finished = frame.kind === "done" || ((frame.kind === "suggestion" || frame.kind === "watch") && !frame.urgent);
  if (finished && !(frame.routine ? reportNotificationsEnabled() : finishedNotificationsEnabled())) return;
  const spend = frame.kind === "spend";
  if (!spend && document.hasFocus() && visibleThreadId === frame.threadId) return;
  if (Notification.permission !== "granted") return;

  const title = placed(frame.title);
  // Entries saved before the harness spoke plain text still carry Markdown.
  const body = plainPreviewText(frame.body);
  const options = {
    body,
    ...buildNotificationOptions({ id: frame.botId, avatarUrl }),
    // The next banner of the same bot must not replace an urgent one, nor one urgent chat another.
    ...(frame.urgent ? { tag: `openmausbot:${frame.botId}:urgent-${frame.kind}:${frame.threadId}` } : {}),
    ...(spend ? { tag: "openmausbot:spend", icon: undefined } : {}),
    ...(frame.kind === "watch" && !frame.urgent ? { silent: true } : quietly()),
  };
  const target = { botId: frame.botId, threadId: frame.threadId };
  const denial = frame.kind === "approval" && frame.denial?.threadId === frame.threadId && window.ogb?.desktopNotifications?.onDeny ? { ...frame.denial, label: t("approval.action.deny") } : undefined;
  show(title, options, target, () => onOpen(target), denial);
}
