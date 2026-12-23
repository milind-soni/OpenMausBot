import { templateModel, type NewBotDefaults } from "../../shared/new-bot-defaults";
import { api, type Action, type Bot, type ModelSelection } from "@/state/store";
import { teamChats } from "@/state/team-chats";
import { setTeamSide } from "@/state/team-side";
import { currentTeamPeople, departmentOwner, type TeamPeople } from "@/state/team-people";
import { openBot } from "@/state/thread-navigation";
import type { BotSource } from "./analytics-allowlist";
import { BotCreationDraft } from "./bot-creation-draft";
import { isBotLimitRefusal, showCreatedPaused } from "./bot-limit";
import { createConfiguredBot } from "./create-configured-bot";
import { t } from "./i18n";
import { botCreated } from "./product-events";

export interface BotDefaultsAnswer { defaults: NewBotDefaults; modelSelection: ModelSelection; suggestedName: string }

/** The saved New bot defaults, with the workspace's default AI when they name none; `named` also gives the bot a name. */
export function startingTemplate(answer: BotDefaultsAnswer, named: boolean): NewBotDefaults {
  const template = structuredClone(answer.defaults);
  const selection = template.profile.modelSelection;
  if (!selection || (selection.instanceId === "" && selection.model === "")) template.profile.modelSelection = named ? answer.modelSelection : templateModel(answer.modelSelection);
  else if (named && answer.modelSelection.effort === "persistent" && selection.effort === undefined && selection.variant === undefined
    && selection.instanceId === answer.modelSelection.instanceId && selection.model === answer.modelSelection.model) {
    template.profile.modelSelection = answer.modelSelection;
  }
  if (named) template.profile.name = template.profile.name?.trim() || answer.suggestedName;
  return template;
}

/** `name`, or the first "name 2", "name 3"… that no bot here has. */
export function freeName(name: string, bots: ReadonlyArray<Pick<Bot, "name">>): string {
  const taken = new Set(bots.map((bot) => bot.name.trim().toLowerCase()));
  if (!taken.has(name.trim().toLowerCase())) return name;
  for (let next = 2; ; next++) if (!taken.has(`${name} ${next}`.toLowerCase())) return `${name} ${next}`;
}

/** Who a new team bot reports to: the person chosen, else whoever every bot of its department reports to, else this
 * person. */
export function reportsToFor(chosen: string | null, section: string | undefined, bots: readonly Bot[], team: TeamPeople): string | null {
  if (chosen) return chosen;
  const department = bots.filter((bot) => !bot.hidden && (bot.section?.trim() || "") === (section?.trim() || ""));
  return departmentOwner(department, team)?.email ?? team.me?.email ?? null;
}

/** A bot just made joins the sidebar and, unless the caller keeps its own place, its chat opens: on a team's Cloud the
 * creator's own conversation, never the main chat every member reads. One that starts paused offers to swap it in. */
export function announceNewBot(dispatch: (action: Action) => void, bot: Bot, warnings: readonly string[],
  { preserveSelection = false, showThreads, source, role, paused }: { preserveSelection?: boolean; showThreads: boolean; source: BotSource; role?: string; paused?: boolean }) {
  botCreated(source, role);
  dispatch({ type: "botAdded", bot, preserveSelection });
  if (!preserveSelection && teamChats()) openBot(dispatch, bot, showThreads);
  if (warnings.length) dispatch({ type: "error", message: warnings.join("\n") });
  if (paused) showCreatedPaused(bot.id);
}

/** Who a new team bot is for: its department's people, everyone in the team, or only the person making it. */
export type NewBotAudience = "department" | "everyone" | "me";
export interface NewBotAnswer { name: string; audience: NewBotAudience }

let nameAsker: ((department: string | undefined) => Promise<NewBotAnswer | null>) | null = null;
/** Where New bot asks for the bot's name and who can use it on a team (the dialog mounted with the app); null takes it
 * away. `department`: the one the bot is filed in, which its people then see. */
export function setNewBotNameAsker(ask: ((department: string | undefined) => Promise<NewBotAnswer | null>) | null): void { nameAsker = ask; }

type Placement = { section?: string; visibility?: "everyone" };

/** What a "Who can use it" choice asks the create request for. Security: a bot filed in a department is seen by that
 * department's people (server/department-access.ts), so Only me files it in none, and only Everyone opens it wider. */
export function audiencePlacement(audience: NewBotAudience, department: string | undefined): Placement {
  if (audience === "me") return { section: "" };
  return { ...(department ? { section: department } : {}), ...(audience === "everyone" ? { visibility: "everyone" as const } : {}) };
}

const remoteClient = () => typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;

/** A team's User makes a bot of their own, which takes the server's own defaults: its department, whom it answers to
 * and what it may do are an admin's. A Lead's choice of department or Everyone is applied by the routes they may use,
 * after the bot exists. A paired device may not read the host's New bot defaults: the host applies them to an empty
 * request. Auto on this computer needs the person's own OK, so a bot whose defaults ask for it starts on Ask.
 * `name`: the person's own choice, in place of a suggested one. */
async function createNewBot(section: string | undefined, bots: readonly Bot[], team: TeamPeople | null, request: typeof api,
  { name, chosen, template: read }: { name?: string; chosen?: Placement; template?: NewBotDefaults } = {}) {
  if (team?.admin === false) {
    const made = await request<{ bot: Bot; paused?: true }>("/api/bots", { method: "POST", body: JSON.stringify(name ? { name } : {}) });
    let bot = made.bot;
    const warnings: string[] = [];
    try {
      if (chosen?.section) {
        const moved = await request<{ bots?: Bot[] }>(`/api/sidebar-sections/bots?section=${encodeURIComponent(chosen.section)}`, { method: "PUT", body: JSON.stringify({ addBotIds: [bot.id], removeBotIds: [] }) });
        bot = moved.bots?.find((each) => each.id === bot.id) ?? bot;
      }
      if (chosen?.visibility === "everyone") bot = (await request<{ bot?: Bot }>(`/api/bots/${bot.id}/access`, { method: "PUT", body: JSON.stringify({ everyone: "chat", people: {} }) })).bot ?? bot;
    } catch (cause) {
      warnings.push(cause instanceof Error ? cause.message : String(cause));
    }
    return { bot, warnings, startsOnAsk: false, ...(made.paused ? { paused: made.paused } : {}) };
  }
  const placed = chosen ?? (section === undefined ? {} : { section });
  if (remoteClient()) {
    const { bot, paused } = await request<{ bot: Bot; paused?: true }>("/api/bots", { method: "POST", body: JSON.stringify({ ...placed, ...(name ? { name } : {}) }) });
    return { bot, warnings: [] as string[], startsOnAsk: false, ...(paused ? { paused } : {}) };
  }
  const template = read ?? await defaultsTemplate(request);
  template.profile.name = name ?? freeName(template.profile.name!, bots);
  if (placed.section !== undefined) template.profile.section = placed.section;
  const draft = new BotCreationDraft(template, () => {}, request);
  const startsOnAsk = draft.bot.approvalMode === "auto" && draft.bot.computer === "local";
  if (startsOnAsk) draft.patch({ approvalMode: "ask" });
  const reportsTo = team ? reportsToFor(null, draft.bot.section, bots, team) ?? undefined : undefined;
  try {
    return { ...await createConfiguredBot(draft, request, undefined, undefined, placed.visibility, reportsTo), startsOnAsk };
  } finally {
    draft.dispose();
  }
}

const defaultsTemplate = async (request: typeof api) => startingTemplate(await request<BotDefaultsAnswer>("/api/bot-defaults"), true);

const failed = (action: Extract<Action, { type: "newBot" }>, dispatch: (action: Action) => void, cause: unknown) => {
  if (isBotLimitRefusal(cause)) return;
  const message = t("newBot.failed", { error: cause instanceof Error ? cause.message : String(cause) });
  if (action.onError) action.onError(message);
  else dispatch({ type: "error", message });
};

/** New bot: a bot made at once from the New bot defaults, with its chat open and ready for the first message. On a team
 * the person names it first, since everyone it is shared with reads that name, and says who can use it: a bot shared
 * with others opens on the Team side, in the chat they all read. */
export async function makeNewBot(action: Extract<Action, { type: "newBot" }>, bots: readonly Bot[], dispatch: (action: Action) => void,
  showThreads: boolean, request: typeof api = api): Promise<void> {
  const team = currentTeamPeople();
  let asked: { name: string; chosen: Placement; template?: NewBotDefaults; shared: boolean } | undefined;
  if (team && nameAsker) {
    dispatch({ type: "botCreationPending", on: false });
    let template: NewBotDefaults | undefined;
    try {
      if (team.admin !== false && !remoteClient()) template = await defaultsTemplate(request);
    } catch (cause) {
      failed(action, dispatch, cause);
      return;
    }
    const department = action.section?.trim() || template?.profile.section?.trim() || undefined;
    const answer = await nameAsker(department);
    if (answer === null) return;
    asked = { name: answer.name, chosen: audiencePlacement(answer.audience, department), template, shared: answer.audience !== "me" };
    dispatch({ type: "botCreationPending", on: true });
  }
  let made: Awaited<ReturnType<typeof createNewBot>>;
  try {
    made = await createNewBot(action.section, bots, team, request, asked ?? {});
  } catch (cause) {
    failed(action, dispatch, cause);
    return;
  }
  if (asked?.shared && !action.preserveSelection) setTeamSide("team");
  announceNewBot(dispatch, made.bot, made.warnings, { preserveSelection: action.preserveSelection, showThreads, source: "blank", paused: made.paused });
  if (made.startsOnAsk) dispatch({ type: "notice", notice: { kind: "note", botName: null, text: t("newBot.startsOnAsk", { name: made.bot.name }) } });
  action.onCreated?.(made.bot);
}
