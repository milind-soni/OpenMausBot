import type { SettingsPageId } from "@/state/store";

export const SETTINGS_PAGE_IDS = [
  "overview",
  "devices",
  "ai",
  "bots",
  "desktops",
  "vault",
  "usage",
  "transfer",
  "storage",
  "data",
  "people",
  "customers",
  "installations",
  "features",
  "account",
  "plan",
  "app",
  "general",
  "voice",
  "appearance",
  "privacy",
] as const satisfies readonly SettingsPageId[];

const SETTINGS_PAGE_SET = new Set<string>(SETTINGS_PAGE_IDS);

export const isSettingsPage = (id: string | null | undefined): id is SettingsPageId =>
  typeof id === "string" && SETTINGS_PAGE_SET.has(id);
