import type { BotAccessLevel, GrantedLevel } from "../../../shared/bot-access";
import { nameFromEmail } from "../../../shared/bot-owner";
import { describeEntry, whoLabel, type ActivityEntry } from "@/lib/activity";
import { clockOptions, namesLocale } from "@/lib/clock-time";
import { activeLocale, intlLocale, t } from "@/lib/i18n";
import { appName, serverLabel } from "@/lib/team-apps";
import { en, type LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { untouchedChief } from "./list";
import { money, twinAddress } from "./team-page-data";

type AdminEntry = Extract<ActivityEntry, { type: "admin" }>;
interface Names { person(who: string): string; bot(id: string): string | undefined }
interface AppChange { app: string; did: "added" | "removed" | "on" | "off" | "each" | "shared" }

const DONE: Record<string, LocaleKey> = {
  "bot.create": "teamHome.history.made", "bot.update": "teamHome.history.changed", "bot.delete": "teamHome.history.deleted", "room.delete": "teamHome.history.deleted",
  "access.update": "teamHome.history.shared", "visibility.update": "teamHome.history.shared", "access.allow": "teamHome.history.allowed", "access.decline": "teamHome.history.declined",
  "owner.update": "teamHome.history.owner", "bot.pause": "teamHome.history.paused", "bot.resume": "teamHome.history.resumed",
  "all.pause": "teamHome.history.pausedAll", "all.resume": "teamHome.history.resumedAll", "budget.update": "teamHome.history.limit", "mcp.update": "teamHome.history.apps",
  "config.update": "teamHome.history.settings",
};
const RULES: Record<string, Record<string, LocaleKey>> = {
  "rules.make-bots": { everyone: "teamHome.history.makeBots.members", admins: "teamHome.history.makeBots.admins" },
  "rules.share-with-everyone": { everyone: "teamHome.history.shareWithEveryone.members", admins: "teamHome.history.shareWithEveryone.admins" },
  "rules.connect-apps": { everyone: "teamHome.history.addApps.members", admins: "teamHome.history.addApps.admins" },
};
const ASKS = "teamHome.history.asks", APPS = "teamHome.history.botApps", MODEL = "teamHome.history.model";
/** A bot's settings, as the lines name them. */
const BOT_PARTS: Record<string, LocaleKey> = {
  approvalMode: ASKS, autoApprove: ASKS, alwaysAllow: ASKS, composio: APPS, connectorScopes: APPS, connectorTools: APPS, mcpServers: APPS,
  modelSelection: MODEL, helperModel: MODEL, soul: "teamHome.history.instructions",
};
const LIMITS = [
  ["usageCaps.server.monthlyUsd", "teamHome.history.limitMonth", "teamHome.history.limitMonthOff"],
  ["usageCaps.server.dailyUsd", "teamHome.history.limitDay", "teamHome.history.limitDayOff"],
] as const satisfies ReadonlyArray<readonly [string, LocaleKey, LocaleKey]>;
const APP = {
  added: "teamHome.history.appAdded", removed: "teamHome.history.appRemoved", on: "teamHome.history.appOn", off: "teamHome.history.appOff",
  each: "teamHome.history.appEach", shared: "teamHome.history.appShared",
} as const satisfies Record<AppChange["did"], LocaleKey>;
const LET = { view: "teamHome.history.letSee", chat: "teamHome.history.letUse", edit: "teamHome.history.letEdit" } as const satisfies Record<GrantedLevel, LocaleKey>;
const BOT_LIMIT = "usageCaps.bots.";
const SERVER = "mcpServers.";
/** What the app saves for itself while someone looks around. */
const BY_ITSELF = /^onboarding(\.|$)/;

const list = (names: string[]) => new Intl.ListFormat(activeLocale(), { type: "conjunction" }).format(names);

/** The apps a change is about, each once. A server's own fields say nothing to a person, so they read as one change. */
function appChanges({ action, target, changed = [], before = {}, after = {} }: AdminEntry): AppChange[] {
  if (target?.id && action === "app.add") return [{ app: appName({ slug: target.id }), did: "added" }];
  if (target?.id && action === "app.remove") return [{ app: appName({ slug: target.id }), did: "removed" }];
  if (target?.id && (action === "app.update" || (action === "mcp.update" && target.kind === "mcp"))) {
    return [{ app: action === "app.update" ? appName({ slug: target.id }) : serverLabel(target.id), did: changed.some((what) => what.startsWith("each person")) ? "each" : "shared" }];
  }
  if (action !== "mcp.update") return [];
  const found = new Map<string, AppChange>();
  for (const path of changed) {
    if (!path.startsWith(SERVER)) continue;
    const [name, field] = path.slice(SERVER.length).split(".");
    const was = before[path] ?? null, is = after[path] ?? null;
    if (!name) continue;
    if (field === "enabled" && was !== null && is !== null) { if (!found.has(name)) found.set(name, { app: serverLabel(name), did: is ? "on" : "off" }); }
    else if (field === "type" || field === "url" || field === "command" || !field) {
      if (was === null && is !== null) found.set(name, { app: serverLabel(name), did: "added" });
      if (was !== null && is === null) found.set(name, { app: serverLabel(name), did: "removed" });
    }
  }
  return [...found.values()];
}

/** Adding an app also turns it on and says who signs in: one act, told as the app being added. */
function partOfAdding(change: AppChange, entry: AdminEntry, older: readonly ActivityEntry[]): boolean {
  if (change.did === "added" || change.did === "removed") return false;
  for (const one of older) {
    if (one.type !== "admin" || one.who !== entry.who || Date.parse(entry.at) - Date.parse(one.at) > 600_000) return false;
    const same = appChanges(one).find(({ app }) => app === change.app);
    if (same?.did === "added") return true;
    if (!same || same.did === "removed") return false;
  }
  return false;
}

type Access = { everyone: BotAccessLevel; people: Record<string, GrantedLevel> };
const accessIn = (values: Record<string, unknown> | undefined): Access | null => {
  const access = values?.access as Partial<Access> | undefined;
  return access && typeof access.everyone === "string" && access.people ? access as Access : null;
};

function accessLines(entry: AdminEntry, who: string, names: Names): string[] {
  const before = accessIn(entry.before), after = accessIn(entry.after), name = entry.target?.name ?? "";
  if (!before || !after) return [];
  const lines: string[] = [];
  if (before.everyone !== after.everyone) {
    lines.push(after.everyone === "none" ? t("teamHome.history.unshared", { who, name }) : after.everyone === "chat" ? t("teamHome.history.sharedAll", { who, name })
      : t(LET[after.everyone], { who, name, people: t("teamHome.history.everyone") }));
  }
  for (const level of ["edit", "chat", "view"] as const) {
    const given = Object.keys(after.people).filter((email) => after.people[email] === level && before.people[email] !== level);
    if (given.length) lines.push(t(LET[level], { who, name, people: list(given.map(names.person)) }));
  }
  const taken = Object.keys(before.people).filter((email) => !Object.hasOwn(after.people, email));
  if (taken.length) lines.push(t("teamHome.history.took", { who, name, people: list(taken.map(names.person)) }));
  return lines;
}

/** The one thing a change to a bot was about; nothing when it was about several, or about something without a line. */
function botPart(changed: readonly string[], hidden: unknown): LocaleKey | undefined {
  const parts = new Set(changed.map((field) => (field === "hidden" ? hidden === true ? "teamHome.history.archived" : "teamHome.history.restored" : BOT_PARTS[field])));
  return parts.size === 1 ? [...parts][0] : undefined;
}

function limitLines({ changed = [], after = {} }: AdminEntry, who: string, names: Names): string[] {
  const lines = LIMITS.flatMap(([path, set, off]) => changed.includes(path) ? [typeof after[path] === "number" ? t(set, { who, amount: money(after[path]) }) : t(off, { who })] : []);
  const bots = new Set(changed.filter((path) => path.startsWith(BOT_LIMIT)).map((path) => path.slice(BOT_LIMIT.length).split(".")[0]!));
  for (const id of bots) lines.push(names.bot(id) ? t("teamHome.history.limitBot", { who, name: names.bot(id)! }) : t("teamHome.history.limitGone", { who }));
  return lines;
}

function said(entry: AdminEntry, older: readonly ActivityEntry[], names: Names): string[] {
  const { action, target, changed = [], before = {}, after = {} } = entry;
  const who = names.person(entry.who), name = names.person(target?.name ?? "");
  if (action === "member.left") return [t("teamHome.history.left", { name })];
  if (action === "owner.update" && typeof after.owner === "string") return [t("teamHome.history.gave", { who, name, to: names.person(after.owner) })];
  if (action === "access.decline" && typeof after.asked === "string") return [t("teamHome.history.declinedOne", { who, name, person: names.person(after.asked) })];
  if (action === "access.update" || action === "access.allow") { const lines = accessLines(entry, who, names); if (lines.length) return lines; }
  if (action === "budget.update") { const lines = limitLines(entry, who, names); if (lines.length) return lines; }
  if (action === "bot.update" && typeof before.name === "string" && typeof after.name === "string") return [t("teamHome.history.renamed", { who, from: before.name, to: after.name })];
  const part = action === "bot.update" && botPart(changed, after.hidden);
  if (part) return [t(part, { who, name })];
  if (action === "config.update" && changed.length) {
    if (changed.every((path) => BY_ITSELF.test(path))) return [];
    if (changed.every((path) => path === "everyBotRules")) return [t("teamHome.history.everyBot", { who })];
  }
  const apps = appChanges(entry);
  if (apps.length) return apps.filter((change) => !partOfAdding(change, entry, older)).map(({ app, did }) => t(APP[did], { who, app }));
  const rule = RULES[action]?.[String(Object.values(after)[0])];
  if (rule) return [t(rule, { who })];
  const key = DONE[action];
  if (key) return [t(key, { who, name })];
  return [Object.hasOwn(en, `activity.action.${action}`) ? t("teamHome.history.other", { who, what: describeEntry(entry) }) : t("teamHome.history.settings", { who })];
}

export interface HistoryLine { key: string; text: string; when: string }

/** What people changed on the team, the newest first. The same change several times in a row is one line, and the Chief
 * nobody has used has none: nobody can find that bot. */
export function historyLines(entries: readonly ActivityEntry[], people: readonly TeamPerson[], bots: readonly Bot[], now = new Date()): HistoryLine[] {
  const unused = new Set(bots.filter(untouchedChief).map(({ id }) => id));
  const known = new Map(people.map((person) => [person.email, person.name]));
  const names: Names = {
    person: (who) => {
      if (!/^\S+@\S+$/.test(who)) return whoLabel(who);
      const name = known.get(who) ?? nameFromEmail(who);
      return twinAddress({ email: who, name }, people) ? `${name} (${who})` : name;
    },
    bot: (id) => bots.find((bot) => bot.id === id)?.name,
  };
  const lines: HistoryLine[] = [];
  entries.forEach((entry, index) => {
    if (entry.type !== "admin" || (entry.target?.kind === "bot" && unused.has(entry.target.id ?? ""))) return;
    said(entry, entries.slice(index + 1), names).forEach((text, part) => {
      if (lines.at(-1)?.text !== text) lines.push({ key: `${entry.at}-${index}-${part}`, text, when: shortTime(new Date(entry.at), now) });
    });
  });
  return lines;
}

function shortTime(at: Date, now: Date): string {
  if (Number.isNaN(at.getTime())) return "";
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString(intlLocale(), clockOptions(intlLocale()));
  return at.toLocaleDateString(namesLocale(), { month: "short", day: "numeric", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}
