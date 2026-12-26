import type { LocaleKey } from "@/locales";
import type { BotSettingsSection } from "@/state/store";

export const PANEL_TABS = ["details", "library"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

export const TAB_LABEL: Record<PanelTab, LocaleKey> = {
  details: "botPanel.tab.activity",
  library: "botPanel.tab.library",
};

export type PageId =
  | "settings" | "where"
  | "setup" | "model" | "instructions" | "approvals" | "always" | "routines" | "threads" | "apps"
  | "memory" | "skills"
  | "browser" | "folder" | "android"
  | "voice" | "blurb" | "team" | "chiefteams" | "mcp" | "tools" | "webhooks" | "visibility" | "slack"
  | "overview" | "prompt" | "history" | "vault";

/** The pages Simple mode draws; a link to any other page lands where its section does. */
export const SIMPLE_PAGES = ["settings", "apps", "routines", "threads", "memory", "skills", "folder"] as const satisfies readonly PageId[];
export type SimplePageId = (typeof SIMPLE_PAGES)[number];

export const SETTING_POPUPS = ["instructions", "model", "voice", "memory", "skills", "folder", "where", "apps", "vault", "access", "check-work", "connect"] as const;
export type SettingPopupId = (typeof SETTING_POPUPS)[number];

export function isSimplePage(page: PageId): page is SimplePageId {
  return (SIMPLE_PAGES as readonly PageId[]).includes(page);
}

export interface PageMeta {
  title: LocaleKey;
  home: PanelTab;
  intro?: LocaleKey;
}

export const PAGES: Record<PageId, PageMeta> = {
  settings: { title: "botPanel.page.settings", home: "details" },
  where: { title: "computer.simple.whereWorks", home: "details" },
  setup: { title: "botSetup.ideas", home: "details" },
  model: { title: "model.simple.model", home: "details" },
  instructions: { title: "botSettings.simple.instructions", home: "details" },
  approvals: { title: "botPanel.page.approvals", home: "details" },
  routines: { title: "botSettings.simple.routines", home: "details" },
  threads: { title: "botPanel.threads.title", home: "details" },
  apps: { title: "botPanel.appsRow", home: "details", intro: "botPanel.apps.intro" },
  memory: { title: "botPanel.memoryRow", home: "details" },
  skills: { title: "botSettings.simple.skills", home: "details" },
  browser: { title: "settings.sites.title", home: "details" },
  folder: { title: "computer.files.folder", home: "details", intro: "botPanel.folder.intro" },
  android: { title: "botPanel.page.android", home: "details" },
  voice: { title: "botPanel.page.voice", home: "details" },
  blurb: { title: "botPanel.page.blurb", home: "details" },
  team: { title: "botPanel.page.team", home: "details" },
  chiefteams: { title: "botPanel.page.chiefTeams", home: "details" },
  mcp: { title: "connectors.tab.mcp", home: "details" },
  tools: { title: "botAccess.tools.title", home: "details" },
  webhooks: { title: "botPanel.page.webhooks", home: "details" },
  always: { title: "botPanel.page.always", home: "details" },
  visibility: { title: "botSettings.visibility.title", home: "details" },
  slack: { title: "botPanel.page.slack", home: "details" },
  overview: { title: "botPanel.page.overview", home: "details" },
  prompt: { title: "botPanel.page.prompt", home: "details" },
  history: { title: "botPanel.page.history", home: "details" },
  vault: { title: "botSettings.sections.vault", home: "details" },
};

export const PAGE_IDS = Object.keys(PAGES) as PageId[];

export interface PanelTarget {
  tab: PanelTab;
  page?: SimplePageId;
  anchor?: string;
  popup?: SettingPopupId;
}

const SECTION_TARGET: Record<BotSettingsSection, PanelTarget> = {
  overview: { tab: "details" },
  identity: { tab: "details" },
  slack: { tab: "details", page: "settings", anchor: "manage", popup: "connect" },
  channels: { tab: "details", page: "settings", anchor: "manage", popup: "connect" },
  soul: { tab: "details", page: "settings", anchor: "model", popup: "instructions" },
  skills: { tab: "details", page: "skills" },
  memory: { tab: "details", page: "memory" },
  library: { tab: "library" },
  routines: { tab: "details", page: "routines" },
  access: { tab: "details", page: "settings", anchor: "computer", popup: "where" },
  model: { tab: "details", page: "settings", anchor: "model", popup: "model" },
  permissions: { tab: "details", page: "settings", anchor: "approval", popup: "access" },
  voice: { tab: "details", page: "settings", anchor: "model", popup: "voice" },
  visibility: { tab: "details", page: "settings", anchor: "approval", popup: "access" },
  vault: { tab: "details", page: "settings", anchor: "computer", popup: "vault" },
  history: { tab: "details" },
  usage: { tab: "details" },
};

export function sectionTarget(section: BotSettingsSection): PanelTarget {
  return SECTION_TARGET[section];
}
