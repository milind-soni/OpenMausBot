import { useEffect, useState } from "react";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import {
  setFinishedNotifications,
  setNotificationFeed,
  setNotificationSounds,
  setReportNotifications,
  useFinishedNotifications,
  useNotificationFeed,
  useNotificationSounds,
  useReportNotifications,
} from "@/lib/notification-preferences";
import {
  allowNotifications, openNotificationSettings, sendTestNotification, useNotificationStatus,
  type NotificationStatus, type TestOutcome,
} from "@/lib/notification-status";
import { requestNotificationPermission } from "@/lib/notify";
import { SettingRow, Switch } from "./SettingsPrimitives";

/** `advanced` adds the finer switches: scheduled reports and the feed. */
export function NotificationRows({ simple = false, advanced = false }: { simple?: boolean; advanced?: boolean }) {
  return (
    <>
      <NotificationStatusRow />
      <DeviceNotificationsRow simple={simple} besideStatus />
      {advanced && <ReportNotificationsRow simple={simple} />}
      <NotificationSoundsRow simple={simple} />
      {advanced && <NotificationFeedRow simple={simple} />}
    </>
  );
}

type StatusWords = { title: LocaleKey; line?: LocaleKey };

const BLOCKED: Record<NotificationStatus["system"], StatusWords> = {
  mac: { title: "settings.notificationStatus.blockedMac", line: "settings.notificationStatus.blockedLineMac" },
  windows: { title: "settings.notificationStatus.blockedWindows", line: "settings.notificationStatus.blockedLineWindows" },
  computer: { title: "settings.notificationStatus.blockedComputer", line: "settings.notificationStatus.blockedLineComputer" },
  browser: { title: "settings.notificationStatus.blockedBrowser", line: "settings.notificationStatus.blockedLineBrowser" },
};

/** The words for a status and the last test: what is true now, and the one thing to do next. */
export function statusWords(status: NotificationStatus, tested: TestOutcome | null): StatusWords {
  switch (status.kind) {
    case "on": return { title: "settings.notificationStatus.on", line: tested ? "settings.notificationStatus.tested" : "settings.notificationStatus.onLine" };
    case "blocked": return BLOCKED[status.system];
    case "ask": return { title: "settings.notificationStatus.off", line: "settings.notificationStatus.offLine" };
    case "check": return { title: "settings.notificationStatus.check", line: "settings.notificationStatus.checkLine" };
    case "asking": return { title: "settings.notificationStatus.asking", line: "settings.notificationStatus.askingLine" };
    case "unavailable": return { title: "settings.notificationStatus.unavailable" };
  }
}

/** The one thing to do next. Blocked with a settings page: open it, and once it was opened, a test tells whether it worked. */
export function statusControl(status: NotificationStatus, settingsOpened: boolean): "settings" | "test" | "allow" | null {
  switch (status.kind) {
    case "ask": return "allow";
    case "unavailable": return null;
    case "blocked":
      if (status.settings) return settingsOpened ? "test" : "settings";
      return status.system === "computer" ? "test" : null;
    default: return "test";
  }
}

/** The text keeps at least this width beside its button, so a long one ("Open System Settings") drops under it at phone
 * width instead of squeezing the title. */
const TEXT_BEFORE_BUTTON = "[&>div>div:first-child]:min-w-[min(100%,15rem)]";

/** Whether this app can notify here, and a test that shows one now; on the desktop app what the system itself said. */
export function NotificationStatusRow() {
  const { status, testing, tested, detail } = useNotificationStatus();
  const [, setPermission] = useNotificationPermission();
  const sounds = useNotificationSounds();
  const [settingsOpened, setSettingsOpened] = useState(false);
  if (!status) return null;
  const app = productName();
  const note = { title: t("settings.notificationStatus.testTitle", { app }), body: t("settings.notificationStatus.testBody"), silent: !sounds };
  const words = statusWords(status, tested);
  const control = statusControl(status, settingsOpened);
  const settingsLabel = t(status.system === "mac" ? "settings.notificationStatus.openSystemSettings" : "settings.notificationStatus.openSettings");
  const allow = async () => {
    const permission = await allowNotifications();
    if (!permission) return;
    setPermission(permission);
    if (permission === "granted") setFinishedNotifications(true);
  };
  return (
    <div data-settings-block="notification-status" className="contents">
      <SettingRow title={t(words.title, { app })} subtitle={words.line && t(words.line, { app })} className={TEXT_BEFORE_BUTTON}
        message={detail && status.kind !== "on" && <span data-notification-detail="" className="select-text break-words">{detail}</span>}>
        {control === "settings" && (
          <button type="button" className="ui-button" onClick={() => void openNotificationSettings().then(setSettingsOpened)}>{settingsLabel}</button>
        )}
        {control === "test" && (
          <button type="button" className="ui-button" disabled={testing} aria-busy={testing || undefined} data-notification-test=""
            onClick={() => void sendTestNotification(note).then(() => setSettingsOpened(false))}>{t("settings.notificationStatus.test")}</button>
        )}
        {control === "allow" && (
          <button type="button" className="ui-button" disabled={testing} onClick={() => void allow()}>{t("settings.notificationStatus.allow")}</button>
        )}
      </SettingRow>
    </div>
  );
}

const currentPermission = (): NotificationPermission => (typeof Notification !== "undefined" ? Notification.permission : "default");

/** Every mounted row, so a permission one row asked for reaches the others at once. */
const permissionRows = new Set<(permission: NotificationPermission) => void>();
const publishPermission = (permission: NotificationPermission) => {
  for (const row of permissionRows) row(permission);
};

/** The person may change the site permission elsewhere, so it is read again whenever the app comes back. */
function useNotificationPermission() {
  const [permission, setPermission] = useState(currentPermission);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") setPermission(currentPermission());
    };
    permissionRows.add(setPermission);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      permissionRows.delete(setPermission);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return [permission, publishPermission] as const;
}

/** A browser shows nothing until it is asked from a click. */
/** `besideStatus`: the status row above already says the browser blocks notifications. */
export function DeviceNotificationsRow({ simple = false, besideStatus = false }: { simple?: boolean; besideStatus?: boolean }) {
  const [permission, setPermission] = useNotificationPermission();
  const enabled = useFinishedNotifications();
  if (typeof Notification === "undefined") return null;

  const blocked = permission === "denied";
  const toggle = async () => {
    if (permission === "granted") return setFinishedNotifications(!enabled);
    const next = await requestNotificationPermission();
    if (!next) return;
    setPermission(next);
    if (next === "granted") setFinishedNotifications(true);
  };

  return (
    <SettingRow
      title={t("settings.deviceNotifications.title")}
      subtitle={t(blocked && !besideStatus ? "settings.deviceNotifications.blocked" : simple ? "settings.simple.deviceNotifications" : "settings.deviceNotifications.subtitle")}
    >
      <Switch
        checked={permission === "granted" && enabled}
        disabled={blocked}
        aria-label={t("settings.deviceNotifications.show")}
        onClick={() => void toggle()}
      />
    </SettingRow>
  );
}

/** Scheduled routine reports, apart from chat replies; it can be changed once the browser lets this app notify. */
export function ReportNotificationsRow({ simple = false }: { simple?: boolean }) {
  const [permission] = useNotificationPermission();
  const enabled = useReportNotifications();
  if (typeof Notification === "undefined") return null;
  const allowed = permission === "granted";
  return (
    <SettingRow title={t("settings.reportNotifications.title")} subtitle={t(simple ? "settings.simple.reportNotifications" : "settings.reportNotifications.subtitle")}>
      <Switch
        checked={allowed && enabled}
        disabled={!allowed}
        aria-label={t("settings.reportNotifications.show")}
        onClick={() => setReportNotifications(!enabled)}
      />
    </SettingRow>
  );
}

export function NotificationSoundsRow({ simple = false }: { simple?: boolean }) {
  const enabled = useNotificationSounds();
  return (
    <SettingRow title={t("settings.notificationSounds.title")} subtitle={t(simple ? "settings.simple.notificationSounds" : "settings.notificationSounds.subtitle")}>
      <Switch
        checked={enabled}
        aria-label={t("settings.notificationSounds.play")}
        onClick={() => setNotificationSounds(!enabled)}
      />
    </SettingRow>
  );
}

export function NotificationFeedRow({ simple = false }: { simple?: boolean }) {
  const enabled = useNotificationFeed();
  return (
    <SettingRow title={t("settings.notificationFeed.title")} subtitle={t(simple ? "settings.simple.notificationFeed" : "settings.notificationFeed.subtitle")}>
      <Switch
        checked={enabled}
        aria-label={t("settings.notificationFeed.show")}
        onClick={() => setNotificationFeed(!enabled)}
      />
    </SettingRow>
  );
}
