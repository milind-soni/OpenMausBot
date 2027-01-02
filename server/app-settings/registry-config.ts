// The server's own settings from the Settings pages, each applied with Undo. Writes go through PUT /api/config (or the one
// route the page itself calls), so that route's checks, side effects and broadcasts still run.
import { randomUUID } from "node:crypto";

import { z } from "zod";

import { MAX_DECIDER_TIMEOUT_MS, MIN_DECIDER_TIMEOUT_MS } from "../../shared/decider-timeouts.ts";
import { IMAGE_COMPLEXITIES, IMAGE_PROVIDERS } from "../../shared/image-generation.ts";
import { GLOBAL_EFFORT_LEVELS } from "../../shared/wire.ts";
import { DEFAULT_WINDOW_MINUTES } from "../cache-keepwarm.ts";
import { botsTowardLimit } from "../../shared/bot-limit.ts";
import { SUGGESTION_LEVELS, suggestionLevel } from "../../shared/suggestion-level.ts";
import { parseSocks5Proxy } from "../browser/egress/policy.ts";
import { CONFIG_PATCH_FIELDS as F, MAX_THREAD_EVENT_LOG_BYTES, MIN_THREAD_EVENT_LOG_BYTES } from "../config.ts";
import { DEFAULT_MAX_TURN_TOOL_CALLS, MAX_MAX_TURN_TOOL_CALLS, maxTurnToolCalls, MIN_MAX_TURN_TOOL_CALLS, TEAMMATE_SKILLS_MODES, teammateSkillsMode } from "../config-switches.ts";
import { deciderConfigSchema } from "../decider/config.ts";
import type { BotRecord } from "../store.ts";
import { display, withoutKeys, type BatchWriteResult, type BotSkillStateSnapshot, type RegistryDeps, type SettingEntry, type Where, type WritableSpec } from "./registry.ts";

/** Security: what a bot or card reads of a section never carries a key, token, secret or password field.
 * connectorTools is keyed by app names and holds only tool names. */
const visible = (value: unknown): unknown => (value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).filter(([field]) => !/key|token|secret|password/i.test(field)).map(([field, inner]) => [field, field === "connectorTools" ? inner : visible(inner)]))
  : value);
const fields = (value: object) => Object.entries(value).map(([field, inner]) => `${field} ${display(inner) || "cleared"}`).join(", ");
const quoted = (text: string) => `"${text.length > 160 ? `${text.slice(0, 160)}…` : text}"`;
const nonEmpty = <T extends z.ZodType<object>>(schema: T) => schema.refine((value) => Object.keys(value).length > 0, "name at least one field");
type BrowserProfileChange = { id?: string; name: string; browser?: "chrome" | "mausbot" };
const imageSlot = z.object({ provider: z.enum(IMAGE_PROVIDERS), model: z.string().trim().max(200).optional() }).strict();

export function configEntries(deps: Pick<RegistryDeps, "cfg" | "saveConfig" | "bots" | "call" | "read" | "paused" | "suggestions" | "botSkillState">, writable: (spec: WritableSpec) => SettingEntry): SettingEntry[] {
  const cfg = deps.cfg;
  /** A setting saved with PUT /api/config; `says` is the applied card's line, else it shows before → after. */
  const section = <V,>(spec: { id: string; label: string; help: string; where: Where; synonyms: string[]; value: z.ZodType<V>; allowed: string;
    current(value?: V): unknown; patch(value: V): Record<string, unknown>; says?(value: V): string; read?(): string }) => writable({
    id: spec.id, label: spec.label, help: spec.help, where: spec.where, synonyms: spec.synonyms, value: spec.value, allowed: spec.allowed,
    current: spec.current, read: spec.read ?? (() => display(visible(spec.current()))), write: (value: V) => deps.saveConfig(spec.patch(value)),
    ...(spec.says ? { describe: (value: V) => ({ change: spec.says!(value) }) } : {}),
  });
  const feature = (id: string, label: string, help: string, where: Where, synonyms: string[], field: string, onUnlessFalse: boolean, yes: string, no: string) => section({
    id, label, help, where, synonyms, value: z.boolean(), allowed: "true or false",
    current: () => { const set = (cfg().features as Record<string, unknown> | undefined)?.[field]; return onUnlessFalse ? set !== false : set === true; },
    patch: (on: boolean) => ({ features: { [field]: on } }), says: (on: boolean) => (on ? yes : no),
  });
  const libraryList = async () => ((await deps.read("skills", "/api/skills-library"))?.skills ?? []) as Array<{ name: string; enabled: boolean; everyBot: boolean; departments?: string[] }>;
  const libraryChangeSchema = z.object({
    name: z.string().regex(/^[a-z0-9-]{1,64}$/), enabled: z.boolean().optional(), everyBot: z.boolean().optional(),
    departments: z.array(z.string().min(1).max(60)).max(200).optional(),
  }).strict().refine((value) => [value.enabled, value.everyBot, value.departments].filter((one) => one !== undefined).length === 1, "send one of enabled, everyBot or departments");
  type LibraryChange = z.infer<typeof libraryChangeSchema>;
  /** The bots a Starter Cloud's limit counts that are awake now, as POST /api/starter/awake takes them. */
  const awakeNow = () => { const paused = deps.paused(); return deps.bots().filter((bot) => botsTowardLimit([bot]) === 1 && !bot.chiefOfStaff && !paused.includes(bot.id)).map((bot) => bot.id); };
  const botName = (id: string) => deps.bots().find((bot) => bot.id === id)?.name;
  const skillBotId = z.string().regex(/^[\w-]{1,120}$/);
  const skillList = z.array(z.string().min(1).max(64)).max(200);
  const botSkillsSingleSchema = withoutKeys(z.object({ botId: skillBotId, skills: skillList }).strict());
  const botSkillsBulkSchema = z.object({
    botIds: z.union([z.literal("all"), z.array(skillBotId).min(1).max(200)]),
    skills: skillList,
  }).strict();
  const botSkillsAssignmentsSchema = z.object({
    assignments: z.array(botSkillsSingleSchema).min(1).max(200)
      .refine((items) => new Set(items.map((item) => item.botId)).size === items.length, "assignments lists a botId more than once"),
  }).strict();
  const botSkillsSchema = withoutKeys(z.union([botSkillsSingleSchema, botSkillsBulkSchema, botSkillsAssignmentsSchema]));
  type BotSkillsChange = z.infer<typeof botSkillsSchema>;
  type BotSkillsSnapshot = { botId: string; skills: string[]; state: BotSkillStateSnapshot };
  type BotSkillsRestore = { restore: BotSkillsSnapshot[] };
  const isSkillsSnapshot = (value: unknown): value is BotSkillsSnapshot =>
    Boolean(value && typeof value === "object" && "botId" in value && "skills" in value && "state" in value);
  const isSkillsRestore = (value: unknown): value is BotSkillsRestore =>
    Boolean(value && typeof value === "object" && "restore" in value && Array.isArray((value as { restore?: unknown }).restore));
  const formatBots = (bots: readonly { name: string }[]) => (
    bots.length <= 3 ? `${bots.length} bots (${bots.map((one) => one.name).join(", ")})` : `${bots.length} bots`
  );
  const dedupRefusals = (reasons: readonly string[]) => [...new Set(reasons)].join(" ");
  const singleSkillsChange = (name: string, skills: readonly string[]) =>
    skills.length ? `Give ${name} the library skills ${skills.join(", ")}` : `Take every library skill from ${name}`;
  const writeBotSkills = (botId: string, skills: readonly string[]) =>
    deps.call("skills", "PUT", `/api/bots/${encodeURIComponent(botId)}/skills-library`, { skills });
  const readSkillState = (botId: string): BotSkillStateSnapshot => {
    const live = deps.botSkillState?.read(botId);
    return live
      ? { optOuts: [...live.optOuts].sort(), chiefChoices: Object.fromEntries(Object.entries(live.chiefChoices).sort(([a], [b]) => a.localeCompare(b))) }
      : { optOuts: [], chiefChoices: {} };
  };
  const snapshotBotSkills = (one: BotRecord): BotSkillsSnapshot => ({
    botId: one.id,
    skills: [...(one.assignedSkills ?? [])],
    state: readSkillState(one.id),
  });
  const botSkillsMatchSnapshot = (one: BotRecord, snap: BotSkillsSnapshot): boolean =>
    JSON.stringify(one.assignedSkills ?? []) === JSON.stringify(snap.skills)
    && (!deps.botSkillState || JSON.stringify(readSkillState(one.id)) === JSON.stringify(snap.state));
  const restoreSingleBotSkills = async (item: BotSkillsSnapshot): Promise<string | null> => {
    const one = deps.bots().find((candidate) => candidate.id === item.botId);
    if (!one) return `No bot has the id ${item.botId}. Use list_bots for the ids.`;
    const refusal = await writeBotSkills(one.id, item.skills);
    if (refusal) return refusal;
    if (deps.botSkillState) {
      try {
        deps.botSkillState.restore(one.id, item.state);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    return null;
  };
  /** Reverts any partial live mutation (in-memory assignments or skill-state files) left by a failed PUT; returns true if still diverged. */
  const rollbackIfDiverged = async (one: BotRecord, prior: BotSkillsSnapshot): Promise<boolean> => {
    if (botSkillsMatchSnapshot(one, prior)) return false;
    if (JSON.stringify(one.assignedSkills ?? []) !== JSON.stringify(prior.skills)) {
      await writeBotSkills(one.id, prior.skills);
    }
    if (deps.botSkillState) {
      try {
        deps.botSkillState.restore(one.id, prior.state);
      } catch {}
    }
    return !botSkillsMatchSnapshot(one, prior);
  };
  const resolveSkillTargets = (change: BotSkillsChange): { items: Array<{ bot: BotRecord; skills: string[] }>; uniform?: string[] } | { refusal: string } => {
    if ("botId" in change) {
      const one = deps.bots().find((candidate) => candidate.id === change.botId);
      return one ? { items: [{ bot: one, skills: change.skills }], uniform: change.skills } : { refusal: `No bot has the id ${change.botId}. Use list_bots for the ids.` };
    }
    if ("botIds" in change) {
      if (change.botIds === "all") {
        const all = deps.bots();
        return all.length ? { items: all.map((one) => ({ bot: one, skills: change.skills })), uniform: change.skills } : { refusal: "There are no bots to change." };
      }
      const items: Array<{ bot: BotRecord; skills: string[] }> = [];
      for (const id of new Set(change.botIds)) {
        const one = deps.bots().find((candidate) => candidate.id === id);
        if (!one) return { refusal: `No bot has the id ${id}. Use list_bots for the ids.` };
        items.push({ bot: one, skills: change.skills });
      }
      return { items, uniform: change.skills };
    }
    const items: Array<{ bot: BotRecord; skills: string[] }> = [];
    for (const entry of change.assignments) {
      const one = deps.bots().find((candidate) => candidate.id === entry.botId);
      if (!one) return { refusal: `No bot has the id ${entry.botId}. Use list_bots for the ids.` };
      items.push({ bot: one, skills: entry.skills });
    }
    return { items };
  };
  const summarizeSkillsBatch = (applied: ReadonlyArray<{ bot: BotRecord; skills: string[] }>, uniform?: string[]) => {
    if (applied.length === 1) return singleSkillsChange(applied[0]!.bot.name, applied[0]!.skills);
    if (uniform !== undefined) {
      return uniform.length
        ? `Give ${formatBots(applied.map((one) => one.bot))} the library skills ${uniform.join(", ")}`
        : `Take every library skill from ${formatBots(applied.map((one) => one.bot))}`;
    }
    return `Update library skills for ${formatBots(applied.map((one) => one.bot))}`;
  };

  return [
    section({
      id: "ai.backupModel", label: "Automatic recovery", help: "Use this default for startup failures, usage limits or exhausted credits. A bot with its own backup list uses that list instead.", where: "backup-model",
      synonyms: ["backup model", "fallback", "recovery", "automatic recovery"], value: F.automaticRecovery.unwrap(), allowed: '{"enabled":false} or {"enabled":true,"backup":{"instanceId","model"}} from list_models',
      current: () => cfg().automaticRecovery ?? { enabled: false }, patch: (automaticRecovery) => ({ automaticRecovery }),
      says: ({ enabled, backup }) => (enabled && backup ? `Set ${backup.instanceId} / ${backup.model} as the default backup for bots without their own backup list` : "Turn off automatic recovery"),
    }),
    section({
      id: "ai.taskRoutingDefaults", label: "Auto routing defaults", help: "The free, daily and advanced models, and whether Auto is on, for every bot that has not set its own. Ids come from list_models.", where: "routing",
      synonyms: ["task routing", "auto routing", "free model", "daily model", "advanced model", "routing defaults"],
      value: F.taskRoutingDefaults.unwrap(), allowed: '{"enabled"?:true|false,"free"?,"daily"?,"advanced"?:{"instanceId","model"}} from list_models; omit a tier to leave it empty',
      current: () => cfg().taskRoutingDefaults ?? {}, patch: (taskRoutingDefaults) => ({ taskRoutingDefaults }),
      says: (defaults) => `Set Auto routing defaults${defaults.enabled === true ? " with Auto on" : defaults.enabled === false ? " with Auto off" : ""}`,
    }),
    section({
      id: "ai.routing", label: "Decision and extraction", help: "The small model that decides who answers in rooms and sorts the inbox (Jev, OpenRouter or the person's custom endpoint). Its keys, and a custom endpoint's address, are set only in Settings.", where: "routing",
      synonyms: ["decision", "extraction", "routing", "who answers", "jev", "openrouter", "workers ai", "cloudflare", "custom endpoint", "system one"],
      // Security: a decider endpoint's address is where its saved key goes, so only the person sets it.
      value: nonEmpty(withoutKeys(deciderConfigSchema.omit({ key: true, openrouterKey: true, workersAiToken: true, customKey: true, customBaseUrl: true, baseUrl: true, openrouterBaseUrl: true, workersAiBaseUrl: true }).strict())),
      allowed: `{"enabled"?,"provider"?:"jev"|"openrouter"|"custom"|"off","openrouterModel"?,"openrouterApi"?:"chat"|"decisions","customModel"?,"customApi"?:"systemone"|"decisions"|"chat","reasoning"?:"off"|"low"|"medium"|"high"|"default","jobs"?:{"roomRouting"?,"inboxTriage"?,"meetingRouting"?,"turnModel"?},"timeouts"?:{"roomRoutingMs"?,"turnEffortMs"?},"workersAiAccountId"?}. Each timeout is a whole number from ${MIN_DECIDER_TIMEOUT_MS} to ${MAX_DECIDER_TIMEOUT_MS} milliseconds. "reasoning" is the level a chat model is asked to think at; "default" sends none. Only the user sets an endpoint's address: a custom endpoint's in Settings, the others in config.json.`,
      current: (change) => {
        const decider = cfg().decider ?? {};
        if (!change?.timeouts) return decider;
        const restore = { timeouts: decider.timeouts ?? {}, replaceTimeouts: true };
        return Object.keys(change).length === 1 ? restore : { ...decider, ...restore };
      },
      patch: (decider) => ({ decider }),
      says: (decider) => `Decision and extraction: ${fields(decider)}. Decisions send conversation text to the chosen provider, off this computer`,
    }),
    section({
      id: "ai.images", label: "Image generation", help: "Which provider and model make images, a fallback, and how many images one turn may make. Keys are set with keys.* or in Settings.", where: "images",
      synonyms: ["images", "image generation", "picture", "generate"],
      value: nonEmpty(withoutKeys(z.object({ primary: imageSlot.optional(), fallback: imageSlot.nullable().optional(), maxPerTurn: z.number().int().min(1).max(10).optional(), complexity: z.enum(IMAGE_COMPLEXITIES).optional(), customUrl: z.string().trim().max(2048).optional() }).strict())),
      allowed: `{"primary"?:{"provider","model"?},"fallback"?:{...}|null,"maxPerTurn"?:1-10,"complexity"?:"low"|"medium"|"high" (GPT-Image-2.6 models only),"customUrl"?} with provider one of ${IMAGE_PROVIDERS.join(", ")}`,
      current: () => cfg().imageGen ?? {}, patch: (imageGen) => ({ imageGen }),
      says: (imageGen) => `Image generation: ${fields(imageGen)}. Image prompts go to the chosen provider, off this computer`,
    }),
    section({
      id: "profile.name", label: "Your name", help: "What bots call you.", where: "about-you", synonyms: ["my name", "name", "profile", "about me"],
      value: z.string().trim().max(200), allowed: "your name, or empty to clear", current: () => cfg().profile?.name ?? "", patch: (name) => ({ profile: { name } }),
    }),
    section({
      id: "profile.email", label: "Your email", help: "Your email address, for bots that write on your behalf. It stays on this computer.", where: "about-you", synonyms: ["email", "my email", "profile"],
      value: z.union([z.literal(""), z.string().trim().email().max(320)]), allowed: "an email address, or empty to clear", current: () => cfg().profile?.email ?? "", patch: (email) => ({ profile: { email } }),
    }),
    section({
      id: "profile.aboutMe", label: "About you", help: "What every bot knows about you.", where: "about-you", synonyms: ["about me", "about you", "profile", "bio"],
      value: z.string().max(4000), allowed: "text up to 4000 characters, or empty to clear", current: () => cfg().profile?.aboutMe ?? "", read: () => cfg().profile?.aboutMe ?? "",
      patch: (aboutMe) => ({ profile: { aboutMe } }), says: (text) => (text ? `Tell every bot this about you: ${quoted(text)}` : "Clear what every bot knows about you"),
    }),
    section({
      id: "bots.everyBotRules", label: "Rules for every bot", help: "Instructions every bot follows, ahead of its own.", where: "about-you", synonyms: ["rules", "rules for every bot", "instructions", "every bot"],
      value: z.string().max(4000), allowed: "text up to 4000 characters, or empty to clear", current: () => cfg().everyBotRules ?? "", read: () => cfg().everyBotRules ?? "",
      patch: (everyBotRules) => ({ everyBotRules }), says: (text) => (text ? `Make every bot follow: ${quoted(text)}` : "Clear the rules every bot follows"),
    }),
    section({
      id: "bots.newBotEffort", label: "Effort for new bots", help: "The reasoning effort a new bot starts with when its model names none; null uses the engine's own.", where: "new-bots",
      synonyms: ["effort", "reasoning", "new bots", "thinking"], value: z.enum(GLOBAL_EFFORT_LEVELS).nullable(), allowed: `${GLOBAL_EFFORT_LEVELS.join(", ")}, or null`,
      current: () => cfg().newBots?.effort ?? null, patch: (effort) => ({ newBots: { effort } }),
    }),
    section({
      id: "bots.newBotTemplate", label: "New-bot template", help: "Everything a new bot starts with (profile, model, approval level, skills), as the new-bot dialog saves it. get shows the current template.", where: "new-bots",
      synonyms: ["new bots", "defaults", "template", "preset"], value: withoutKeys(F.newBotDefaults.unwrap()), allowed: "the whole template object, as get shows it",
      current: () => cfg().newBotDefaults, patch: (newBotDefaults) => ({ newBotDefaults }),
      says: (template) => `Replace the template every new bot starts from with: ${display(visible(template)).slice(0, 400)}`,
    }),
    section({
      id: "bots.keepWarm", label: "Keep caches warm", help: "After a turn, keep each bot's prompt cache warm so its next reply is faster and cheaper; it costs a few tokens.", where: "limits",
      synonyms: ["keep warm", "cache", "prompt cache"], value: F.cacheKeepWarm.unwrap(), allowed: '{"enabled":true|false,"windowMinutes"?:15-1440}',
      current: () => cfg().cacheKeepWarm ?? { enabled: false }, patch: (cacheKeepWarm) => ({ cacheKeepWarm }),
      says: ({ enabled, windowMinutes }) => (enabled ? `Keep prompt caches warm for ${windowMinutes ?? DEFAULT_WINDOW_MINUTES} minutes after each turn (spends tokens)` : "Stop keeping prompt caches warm"),
    }),
    section({
      id: "bots.teammateSkills", label: "Lead bot can change teammates' skills",
      help: "Whether a lead bot (Chief of Staff) may turn its teammates' skills on or off: apply (as the bot's approval level allows, the default), ask (always ask the person first on a card, at every approval level) or off (never).",
      where: "teammate-skills", synonyms: ["lead bot", "chief", "chief of staff", "teammates' skills", "teammate skills", "approve skill changes", "other bots' skills"],
      value: z.enum(TEAMMATE_SKILLS_MODES), allowed: "apply, ask or off",
      current: () => teammateSkillsMode(cfg().teammateSkills), patch: (teammateSkills) => ({ teammateSkills }),
      says: (mode) => (mode === "apply" ? "Let a lead bot change its teammates' skills as its approval level allows" : mode === "ask" ? "Ask you on a card before a lead bot changes its teammates' skills" : "Stop lead bots changing their teammates' skills"),
    }),
    section({
      id: "bots.maxTurnToolCalls", label: "Tool calls per turn",
      help: `Most tool calls a bot may make in one turn on OpenAI-compatible engines (API keys and endpoints such as xAI, Mistral, Groq or a custom endpoint); a turn that reaches it stops and says so. Default ${DEFAULT_MAX_TURN_TOOL_CALLS}. It has no row in Settings; config.json holds it as maxTurnToolCalls.`,
      where: "limits", synonyms: ["tool calls", "tool call limit", "tool cap", "steps per turn", "max tool calls"],
      value: z.number().int().min(MIN_MAX_TURN_TOOL_CALLS).max(MAX_MAX_TURN_TOOL_CALLS).nullable(), allowed: `${MIN_MAX_TURN_TOOL_CALLS} to ${MAX_MAX_TURN_TOOL_CALLS}, or null for the default (${DEFAULT_MAX_TURN_TOOL_CALLS})`,
      current: () => (cfg().maxTurnToolCalls === undefined ? null : maxTurnToolCalls(cfg().maxTurnToolCalls)), read: () => String(maxTurnToolCalls(cfg().maxTurnToolCalls)), patch: (limit) => ({ maxTurnToolCalls: limit }),
      says: (limit) => `Let a bot on an OpenAI-compatible engine make up to ${limit ?? DEFAULT_MAX_TURN_TOOL_CALLS} tool calls in one turn`,
    }),
    feature("bots.skillAuthoring", "Bots write their own skills", "Bots may draft skills for your review.", "early", ["skills", "write skills", "early", "experimental"], "skillAuthoring", true,
      "Let bots draft skills for your review", "Stop bots drafting skills"),
    section({
      id: "bots.skillReview", label: "Skill review", help: "The bot's engine reviews long conversations and updates its learned skills, every so many tool steps.", where: "early",
      synonyms: ["skill review", "learned skills", "early"], value: z.object({ enabled: z.boolean(), steps: z.number().int().min(3).max(100).optional() }).strict(), allowed: '{"enabled":true|false,"steps"?:3-100}',
      current: () => ({ enabled: cfg().features?.skillReview !== false, ...(cfg().features?.skillReviewSteps ? { steps: cfg().features?.skillReviewSteps } : {}) }),
      patch: ({ enabled, steps }) => ({ features: { skillReview: enabled, ...(steps ? { skillReviewSteps: steps } : {}) } }),
      says: ({ enabled, steps }) => (enabled ? `Let each bot's engine review long conversations${steps ? ` every ${steps} tool steps` : ""} and update its skills` : "Stop reviewing conversations for skills"),
    }),
    section({
      id: "bots.shareLearnedSkills", label: "Share learned skills", help: "Whether a skill one bot learns goes to the shared library: off, ask you first, or automatically.", where: "early",
      synonyms: ["share skills", "skills library", "learned skills"], value: z.enum(["off", "ask", "auto"]), allowed: "off, ask or auto",
      current: () => cfg().features?.shareLearnedSkills ?? "off", patch: (shareLearnedSkills) => ({ features: { shareLearnedSkills } }),
    }),
    ...(deps.suggestions ? [section({
      id: "bots.suggestions", label: "Suggestions from your bots", help: "Whether bots bring up useful things on their own, from the person's chats, with the work already done: off (the default), fewer (at most 2 a week), normal (1 a day) or more (3 a day).", where: "bot-suggestions",
      synonyms: ["suggestions", "proactive", "bot suggestions", "speak up"], value: z.enum(SUGGESTION_LEVELS), allowed: "off, fewer, normal or more",
      current: () => suggestionLevel(cfg().features), patch: (suggestions) => ({ features: { suggestions } }),
      says: (level) => (level === "off" ? "Stop your bots bringing up suggestions" : `Let your bots bring up suggestions on their own, at the ${level} level (reads your chats and spends tokens)`),
    })] : []),
    section({
      id: "threads.eventLogMaxBytes", label: "Thread log size limit", help: "The most bytes each conversation's event log keeps; null keeps up to 256 MiB, the default ceiling.", where: "storage",
      synonyms: ["log size", "storage", "event log", "cleanup"], value: z.number().int().min(MIN_THREAD_EVENT_LOG_BYTES).max(MAX_THREAD_EVENT_LOG_BYTES).nullable(),
      allowed: `${MIN_THREAD_EVENT_LOG_BYTES} to ${MAX_THREAD_EVENT_LOG_BYTES} bytes, or null for the default ceiling (256 MiB)`,
      current: () => cfg().threads?.eventLogMaxBytes ?? null, read: () => display(cfg().threads?.eventLogMaxBytes ?? "256 MiB (default ceiling)"), patch: (eventLogMaxBytes) => ({ threads: { eventLogMaxBytes } }),
    }),
    feature("appearance.toolCalls", "Show tool calls", "Show each tool a bot runs in the conversation.", "tool-calls", ["tool calls", "tools", "show tools"], "showToolCalls", false,
      "Show each tool a bot runs in its conversation", "Hide tool runs from conversations"),
    feature("desktops.browser", "Built-in browser", "Bots may use the built-in browser; each bot also has its own switch.", "browser", ["browser", "built-in browser"], "browser", true,
      "Let bots use the built-in browser", "Turn off the built-in browser for every bot"),
    section({
      id: "desktops.browserLocalNetwork", label: "Browser on your local network", help: "Whether bots' browsers may open sites on this computer's local network.", where: "browser",
      synonyms: ["local network", "lan", "browser sites", "intranet"], value: z.boolean(), allowed: "true or false",
      current: () => cfg().browserEngine?.egress?.localNetwork === true, patch: (localNetwork) => ({ browserEngine: { egress: { localNetwork } } }),
      says: (on) => (on ? "Let bots' browsers open sites on your local network" : "Keep bots' browsers off your local network"),
    }),
    section({
      id: "desktops.browserProxy", label: "Browser proxy", help: "An unauthenticated SOCKS5 proxy bots' browsers reach public sites through; empty sends them direct. Its address is never shown, only whether one is set.",
      where: "browser", synonyms: ["proxy", "socks", "socks5", "browser proxy"],
      value: z.string().trim().max(512).refine((text) => text === "" || parseSocks5Proxy(text) !== null, "an unauthenticated socks5://host:port address, or empty"),
      allowed: 'an unauthenticated "socks5://host:port", or "" for no proxy', current: () => cfg().browserEngine?.egress?.proxy ?? "",
      read: () => (cfg().browserEngine?.egress?.proxy ? "set" : ""), patch: (proxy) => ({ browserEngine: { egress: { proxy } } }),
      says: (proxy) => (proxy ? "Send bots' browsers to public sites through the SOCKS5 proxy you named" : "Send bots' browsers to public sites directly, with no proxy"),
    }),
    section({
      id: "desktops.browserEngine", label: "Browser engine", help: "What runs bots' browsers: agent-browser (the default) or MausBot's own Chrome driver (early).", where: "browser",
      synonyms: ["browser engine", "chrome", "new browser", "agent-browser"], value: z.enum(["agent-browser", "chrome"]), allowed: "agent-browser or chrome",
      current: () => cfg().browserEngine?.engine ?? "agent-browser", patch: (engine) => ({ browserEngine: { engine } }),
    }),
    section({
      id: "desktops.browserIdleTimeout", label: "Close unused browsers after", help: "Minutes before an unused built-in browser closes; 0 keeps browsers open (a Cloud home keeps its own default).", where: "browser",
      synonyms: ["idle timeout", "keep signed in", "browser idle", "never close", "cookies", "login"], value: z.number().int().min(0).max(60).nullable(), allowed: "0 (never), 1 to 60 minutes, or null to restore default",
      current: () => cfg().browserEngine?.idleTimeoutMinutes ?? null, patch: (idleTimeoutMinutes) => ({ browserEngine: { idleTimeoutMinutes } }),
      says: (minutes) => (minutes === null ? "Restore the default unused browser close timeout" : minutes === 0 ? "Keep unused built-in browsers open" : `Close unused built-in browsers after ${minutes} minute${minutes === 1 ? "" : "s"}`),
    }),
    feature("desktops.savedSteps", "Saved steps", "Bots may repeat saved browser steps without AI.", "saved-steps", ["saved steps", "repeat", "without ai"], "savedSteps", true,
      "Let bots repeat saved steps without AI", "Turn off saved steps"),
    section({
      id: "desktops.privateDesktop", label: "Private desktops", help: "How bots share private desktops on this computer: one shared, one per bot, or a pool; how many; and minutes before an idle one stops.", where: "desktop-kinds",
      synonyms: ["private desktop", "vm", "docker", "podman", "container", "sandbox"],
      value: nonEmpty(F.localVm.unwrap().pick({ mode: true, maxInstances: true, idleTimeoutMinutes: true }).strict()), allowed: '{"mode"?:"shared"|"per-bot"|"pool","maxInstances"?,"idleTimeoutMinutes"?}',
      current: () => cfg().localVm ?? {}, patch: (localVm) => ({ localVm }), says: (localVm) => `Private desktops: ${fields(localVm)}`,
    }),
    feature("computer.sharing", "Computer sharing", "Whether every paired device may lend its computer to bots here. Each lent folder or app is still picked and confirmed on that device.", "page:desktops",
      ["share computer", "shared computers", "lend", "lending"], "sharedComputers", false,
      "Let every paired device lend its computer to bots here, not only your own. A lent folder can be used to reach a shell", "Stop every device, your own included, lending its computer to bots here"),
    writable({
      id: "desktops.browserProfiles", label: "Browser profiles", help: "Named browser profiles bots use, each keeping its own logins. Send the full list; leave out id for a new one. Removing one deletes its logins, so only the user does that.",
      where: "browser", synonyms: ["browser profiles", "profiles", "my chrome", "logins"],
      value: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(), name: z.string().trim().min(1).max(40), browser: z.enum(["chrome", "mausbot"]).optional() }).strict()).max(20),
      allowed: '[{"id"?,"name","browser"?:"chrome"|"mausbot"}]; "chrome" uses your own running Chrome, "mausbot" uses it through MausBot',
      current: () => (cfg().browserProfiles ?? []).map(({ id, name, browser }) => ({ id, name, ...(browser ? { browser } : {}) })),
      read: () => (cfg().browserProfiles ?? []).map((profile) => `${profile.id}: ${profile.name}${profile.browser === "mausbot" ? " (your Chrome, through MausBot)" : profile.browser ? " (your Chrome)" : ""}`).join("; "),
      describe: (next: BrowserProfileChange[]) => {
        const current = cfg().browserProfiles ?? [];
        const gone = current.find((profile) => !next.some((wanted) => wanted.id === profile.id));
        if (gone) return { refusal: `Removing the browser profile "${gone.name}" deletes its saved logins, so only the user does that, in Settings → Desktops & browser. Send every current profile.` };
        const unknown = next.find((wanted) => wanted.id && !current.some((profile) => profile.id === wanted.id));
        if (unknown) return { refusal: `No browser profile has the id ${unknown.id}. Leave out id for a new profile.` };
        const where = (profile: BrowserProfileChange) => (profile.browser === "mausbot" ? "your own Chrome through MausBot, with its logins" : profile.browser ? "your own running Chrome, with its logins" : "the built-in browser");
        const lines = next.flatMap((wanted) => {
          const before = current.find((profile) => profile.id === wanted.id);
          if (!before) return [`add the profile "${wanted.name}" on ${where(wanted)}`];
          return [...(before.name !== wanted.name ? [`rename "${before.name}" to "${wanted.name}"`] : []), ...((before.browser ?? null) !== (wanted.browser ?? null) ? [`move "${wanted.name}" to ${where(wanted)}`] : [])];
        });
        return lines.length ? { change: `Browser profiles: ${lines.join("; ")}` } : { refusal: "That list is the same as the current one." };
      },
      write: (next: BrowserProfileChange[]) => {
        const current = (cfg().browserProfiles ?? []).map(({ id, name, browser }) => ({ id, name, ...(browser ? { browser } : {}) }));
        const browserProfiles = next.map((profile) => ({ ...profile, id: profile.id ?? `profile-${randomUUID().replaceAll("-", "")}` }));
        return deps.saveConfig({ browserProfiles, expectedBrowserProfiles: current });
      },
    }),
    writable({
      id: "bots.awake", label: "Bots kept awake", help: "On a Starter Cloud, which bots stay awake past the plan's limit; the rest pause. Send exactly as many as the plan keeps.", where: "page:bots",
      synonyms: ["awake", "paused bots", "starter", "limit"], value: z.array(z.string().regex(/^[\w-]{1,120}$/)).min(1).max(100), allowed: "a list of bot ids",
      current: awakeNow, read: () => (deps.paused().length ? `awake: ${awakeNow().map(botName).join(", ")}` : ""), describe: (ids: string[]) => { const missing = ids.find((id) => !botName(id)); return missing ? { refusal: `No bot has the id ${missing}. Use list_bots for the ids.` } : { change: `Keep ${ids.map(botName).join(", ")} awake; your other bots pause` }; },
      write: (awake: string[]) => deps.call("starterAwake", "POST", "/api/starter/awake", { awake }),
    }),
    writable({
      id: "skills.library", label: "Skills library", help: "Turn a library skill on or off, or give it to every bot or to whole departments. Library skills are listed in Settings.", where: "skills",
      synonyms: ["skills", "skill library", "library", "every bot skill", "department skill"],
      value: libraryChangeSchema,
      allowed: '{"name","enabled":true|false}, {"name","everyBot":true|false} or {"name","departments":[department names]}', read: () => "",
      current: async ({ name, enabled, everyBot }: LibraryChange) => {
        const skill = (await libraryList()).find((one) => one.name === name);
        if (!skill) return undefined;
        if (enabled !== undefined) return { name, enabled: skill.enabled };
        return everyBot !== undefined ? { name, everyBot: skill.everyBot } : { name, departments: skill.departments ?? [] };
      },
      describe: ({ name, enabled, everyBot, departments }: LibraryChange) => ({
        change: enabled !== undefined ? `${enabled ? "Turn on" : "Turn off"} the library skill ${name}`
          : everyBot !== undefined ? `${everyBot ? "Give" : "Stop giving"} the library skill ${name} to every bot`
          : departments?.length ? `Give the library skill ${name} to every bot in ${departments.join(", ")}`
          : `Stop giving the library skill ${name} to any department`,
      }),
      write: ({ name, ...change }: LibraryChange) => deps.call("skills", "PATCH", `/api/skills-library/${name}`, change),
    }),
    writable({
      id: "bots.skills", label: "A bot's library skills",
      help: "Which library skills one or more bots use. Send the full list for one bot, one list for several bots, or per-bot assignments.",
      where: "bot-settings", synonyms: ["skills", "assign skills", "bot skills"],
      value: botSkillsSchema,
      allowed: '{"botId","skills":[names]}, {"botIds":[...]|"all","skills":[names]} or {"assignments":[{"botId","skills":[names]}]}',
      read: () => "",
      current: (change: BotSkillsChange) => {
        if (!("botId" in change)) return undefined;
        const one = deps.bots().find((candidate) => candidate.id === change.botId);
        return one ? snapshotBotSkills(one) : undefined;
      },
      describe: (change: BotSkillsChange) => {
        const resolved = resolveSkillTargets(change);
        if ("refusal" in resolved) return resolved;
        return { change: summarizeSkillsBatch(resolved.items, resolved.uniform) };
      },
      write: async (change: BotSkillsChange | BotSkillsSnapshot | BotSkillsRestore) => {
        if (isSkillsRestore(change)) {
          const errors: string[] = [];
          const remaining: BotSkillsSnapshot[] = [];
          for (const item of change.restore) {
            const refusal = await restoreSingleBotSkills(item);
            if (refusal) {
              errors.push(refusal);
              remaining.push(item);
            }
          }
          change.restore.splice(0, change.restore.length, ...remaining);
          return errors.length ? dedupRefusals(errors) : null;
        }
        if (isSkillsSnapshot(change)) return restoreSingleBotSkills(change);
        if (!("botId" in change)) return "Name a botId, botIds or assignments.";
        const one = deps.bots().find((candidate) => candidate.id === change.botId);
        const prior = one ? snapshotBotSkills(one) : undefined;
        const refusal = await writeBotSkills(change.botId, change.skills);
        if (refusal && one && prior) await rollbackIfDiverged(one, prior);
        return refusal;
      },
      writeBatch: async (change: BotSkillsChange): Promise<BatchWriteResult> => {
        const resolved = resolveSkillTargets(change);
        if ("refusal" in resolved) return { refusal: resolved.refusal, change: "", before: undefined };
        const applied: Array<{ bot: BotRecord; skills: string[] }> = [];
        const restores: BotSkillsSnapshot[] = [];
        const diverged: BotRecord[] = [];
        const skipped: Array<{ botId: string; name: string; reason: string }> = [];
        for (const { bot: one, skills } of resolved.items) {
          const prior = snapshotBotSkills(one);
          const refusal = await writeBotSkills(one.id, skills);
          if (refusal) {
            const stillDiverged = await rollbackIfDiverged(one, prior);
            if (stillDiverged) {
              restores.push(prior);
              diverged.push(one);
            }
            skipped.push({ botId: one.id, name: one.name, reason: refusal });
            continue;
          }
          applied.push({ bot: one, skills });
          restores.push(prior);
        }
        if (!applied.length && !restores.length) {
          return { refusal: dedupRefusals(skipped.map((item) => item.reason)), change: "", before: undefined };
        }
        const summary = applied.length
          ? summarizeSkillsBatch(applied, resolved.uniform)
          : `Update library skills for ${formatBots(diverged)} (save failed)`;
        return {
          change: summary,
          before: { restore: restores },
          ...(skipped.length ? { skipped } : {}),
        };
      },
      undoTag: (before) => {
        const items = isSkillsRestore(before)
          ? before.restore
          : isSkillsSnapshot(before)
            ? [before]
            : [];
        return JSON.stringify(items.map((item) => {
          const one = deps.bots().find((candidate) => candidate.id === item.botId);
          return [item.botId, one ? [...(one.assignedSkills ?? [])] : null, one && deps.botSkillState ? readSkillState(one.id) : null];
        }));
      },
    }),
  ];
}
