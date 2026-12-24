import type { AppBlockedReason, AppLiveHeld, AppLiveHeldReason } from "../../../shared/app";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

const BLOCKED_KEY: Record<AppBlockedReason, LocaleKey> = {
  "signed-out": "app.blocked.signedOut",
  "server-removed": "app.blocked.serverRemoved",
  "server-disabled": "app.blocked.serverDisabled",
  "apps-off": "app.blocked.appsOff",
  "too-large": "app.blocked.tooLarge",
  unavailable: "app.blocked.unavailable",
};

export function appBlockedLine(reason: AppBlockedReason, server?: string, sent?: string): string {
  if (!Object.hasOwn(BLOCKED_KEY, reason)) return sent ?? "";
  return t(BLOCKED_KEY[reason], { server: server?.trim() || t("app.blocked.thisServer") });
}

const LIVE_HELD_KEY: Record<AppLiveHeldReason, LocaleKey> = {
  "page-too-large": "app.liveHeld.pageTooLarge",
  "folder-too-large": "app.liveHeld.folderTooLarge",
  "too-many-files": "app.liveHeld.tooManyFiles",
  "no-index": "app.liveHeld.noIndex",
  missing: "app.liveHeld.missing",
};

/** Why a live page stopped updating, and whether its bot was asked to fix it. */
export function appLiveHeldLine(held: AppLiveHeld, bot: string): string {
  const line = Object.hasOwn(LIVE_HELD_KEY, held.reason) ? t(LIVE_HELD_KEY[held.reason]) : held.detail;
  return held.told === undefined ? line : `${line} ${t("app.liveHeld.told", { bot })}`;
}
