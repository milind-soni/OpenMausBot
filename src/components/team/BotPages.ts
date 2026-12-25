import type { Bot, BotSettingsSection } from "@/state/store";
import { linkTarget, type PanelLink } from "../bot-panel/panel-link";
import type { SettingPopupId, SimplePageId } from "../bot-panel/page-registry";

export type BotPage =
  | "instructions" | "memory" | "model" | "apps" | "automations" | "computer" | "files" | "approvals" | "conversations" | "conversation"
  | "more" | "skills" | "voice" | "vault" | "checks" | "connect";

/** What one person may do with a bot: see it, chat with it, or change it; and whether they are an admin of the team. */
export interface BotReach { level: "view" | "chat" | "edit"; admin: boolean }

/** `admin` is null until the page knows; nothing an admin alone may read is asked for before then. */
export const botReach = (bot: Pick<Bot, "yourAccess">, admin: boolean | null): BotReach =>
  ({ level: bot.yourAccess === "edit" ? "edit" : bot.yourAccess === "chat" ? "chat" : "view", admin: admin === true });

/** Who the server answers each page for. "admin": someone who may change the bot and is an admin of the team. */
const FOR: Record<BotPage, BotReach["level"] | "admin"> = {
  files: "view", conversations: "view",
  memory: "chat", model: "chat", conversation: "chat",
  instructions: "edit", automations: "edit", more: "edit", voice: "edit", vault: "edit", connect: "edit",
  apps: "admin", computer: "admin", approvals: "admin", skills: "admin", checks: "admin",
};
const RANK = { view: 0, chat: 1, edit: 2 } as const;

export const mayOpen = (page: BotPage, reach: BotReach): boolean => {
  const wants = FOR[page];
  return wants === "admin" ? reach.admin && reach.level === "edit" : RANK[reach.level] >= RANK[wants];
};

const EDITOR_ROWS: BotPage[][] = [
  ["instructions", "memory", "model"],
  ["apps", "automations", "computer", "files"],
  ["approvals", "conversations"],
  ["more"],
];
const USER_ROWS: BotPage[][] = [["memory", "model", "files", "conversations", "conversation"]];

/** The rows of the column, in groups. A row whose page turns out to hold nothing leaves itself out. */
export const homeRows = (reach: BotReach): BotPage[][] =>
  (reach.level === "edit" ? EDITOR_ROWS : USER_ROWS).map((group) => group.filter((page) => mayOpen(page, reach))).filter((group) => group.length > 0);

export const moreRows = (reach: BotReach): BotPage[] =>
  (["skills", "voice", "vault", "checks", "connect"] as const).filter((page) => mayOpen(page, reach));

const BEHIND_MORE: readonly BotPage[] = ["skills", "voice", "vault", "checks", "connect"];
/** The pages open once `page` is: what Back goes through. */
export const trailTo = (page: BotPage | null): BotPage[] => (page === null ? [] : BEHIND_MORE.includes(page) ? ["more", page] : [page]);

const POPUP_PAGE: Record<SettingPopupId, BotPage> = {
  instructions: "instructions", model: "model", voice: "voice", memory: "memory", skills: "skills", folder: "files", where: "computer",
  apps: "apps", vault: "vault", access: "approvals", "check-work": "checks", connect: "connect",
};
const SIMPLE_PAGE: Record<SimplePageId, BotPage> = {
  settings: "more", apps: "apps", routines: "automations", threads: "conversations", memory: "memory", skills: "skills", folder: "files",
};
const CARD_PAGE: Record<string, BotPage> = { conversations: "conversations", routines: "automations", computer: "computer" };

/** The page a named open of the bot's settings lands on; null is the column itself, which is also where a page this
 * person may not open leads. */
export function pageForLink(section: BotSettingsSection, link: PanelLink | null, reach: BotReach): BotPage | null {
  const ours = link?.section === section ? link : null;
  const target = linkTarget(section, link);
  // Who can use the bot is set in Share, and a browser's sign-ins sit with the computer they are used on.
  const page = section === "visibility" || ours?.page === "visibility" ? null
    : ours?.page === "browser" ? "computer"
    : ours?.anchor && CARD_PAGE[ours.anchor] ? CARD_PAGE[ours.anchor]!
    : target.popup ? POPUP_PAGE[target.popup]
    : target.page ? SIMPLE_PAGE[target.page]
    : target.tab === "library" ? "files" : null;
  return page && mayOpen(page, reach) ? page : null;
}
