// Where the server asks the cap engine (usage-caps.ts) before work starts, and the one line each refusal leaves: a turn's
// refusal, a routine's counted skipped row, what a bot handing work on is told, and one notice per cap per period.
// <data>/usage/cap-notices.json remembers which caps were announced for which period, so a restart does not repeat one.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { limitLine, type ReachedLimit } from "../limit-lines.ts";
import { codedLine, type RoutineLine, type RoutineLineKey } from "../routine-lines.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import { hostTimeZone } from "../turn-clock.ts";
import { blockingCap, CAP_FIELDS, capsFromEnv, capStates, customerCapStates, effectiveCaps, reachedCap, usageTotals, type CapLimits, type CapState, type CapStops, type CustomerCapsConfig, type UsageCapsConfig } from "../usage-caps.ts";

export const USAGE_CAP_CODE = "spend_cap";

export interface UsageCapView {
  /** What a reached cap stops now: the environment's choice when it makes one, else the saved one. */
  stops: CapStops;
  /** What `config.json` holds, which a save keeps when the environment makes the choice. */
  savedStops: CapStops;
  /** The saved caps, as `config.json` holds them. */
  server: CapLimits;
  bots: Record<string, CapLimits>;
  /** Fields the environment sets: they win over the saved ones and cannot be changed here. `values` is what it sets. */
  env: { stops: boolean; server: Array<keyof CapLimits>; values: { stops?: CapStops; server: CapLimits } };
  /** Every cap in force with its use now. */
  caps: CapState[];
}

/** One SDK customer's caps as `config.json` holds them, and what it has used this UTC day and month. */
export interface CustomerCapView {
  tenant: string;
  limits: CapLimits;
  used: Required<CapLimits>;
  reached: boolean;
  /** With `reached`: when its bots answer again. */
  resetsAt?: number;
}

export interface UsageCapGate {
  /** Throws the refusal (409, `spend_cap`) of a turn a reached cap keeps from starting; with `customer` when it is an SDK customer's own. */
  assertTurn(botId: string | undefined, personWaiting: boolean, language?: string): void;
  /** The same refusal as words, or null when the work may start. */
  refusal(botId: string | undefined, personWaiting: boolean, language?: string): string | null;
  /** A scheduled occurrence that will not run: the cause its counted `missed` row is kept under, and that row's line. */
  routineSkip(botId: string, routineId: string): { behind: string; resetsAt: number; words(count: number): RoutineLine } | null;
  /** A run already queued (a webhook's, an app event's) that will not start; a run started by hand counts as a person's. */
  runText(botId: string, trigger: string | undefined, language?: string): string | null;
  /** What a bot handing work to `botId` from the conversation `from` is told when nobody is waiting on it; null when the hand-off may go. */
  handoff(botId: string, origin: "user" | "outside" | undefined, from?: string): string | null;
  /** After a turn's usage is booked, for `customer` or none: the 80% line and the reached notice, once each per cap per period. */
  booked(botId: string, customer?: string): void;
  /** On a team's layout: every bot has stopped for a reached limit, a person's own messages included, and starts again at `resetsAt`. */
  stopped(): { resetsAt: number } | undefined;
  view(): UsageCapView;
  /** Every SDK customer with a cap of its own. Its people must never read this, so no bot is given it either. */
  customers(): CustomerCapView[];
  /** Whether the customer this bot is installed for has a cap of its own. */
  customerCapped(botId: string): boolean;
}

type Marks = Record<string, { period: string; limit: number; warn?: true; reached?: true }>;

/** The notice marks as the file holds them: an entry out of shape is dropped, so a bad file never stops a turn. */
export function marksOf(value: unknown): Marks {
  const marks: Marks = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return marks;
  for (const [id, raw] of Object.entries(value)) {
    const mark = raw as Partial<Marks[string]> | null;
    if (id === "__proto__" || !mark || typeof mark !== "object" || typeof mark.period !== "string" || !/^\d{4}-\d{2}(-\d{2})?$/.test(mark.period) ||
      typeof mark.limit !== "number" || !Number.isFinite(mark.limit)) continue;
    marks[id] = { period: mark.period, limit: mark.limit, ...(mark.warn === true ? { warn: true } : {}), ...(mark.reached === true ? { reached: true } : {}) };
  }
  return marks;
}

const BOT_DAY = "server.usageCap.name.botDay", BOT_MONTH = "server.usageCap.name.botMonth", CUSTOMER = "routines.server.part.capCustomer";
const NAME: Record<`${CapState["scope"]}:${CapState["period"]}`, { line: ServerLineKey; part: RoutineLineKey }> = {
  "server:day": { line: "server.usageCap.name.serverDay", part: "routines.server.part.capServerDay" },
  "server:month": { line: "server.usageCap.name.serverMonth", part: "routines.server.part.capServerMonth" },
  "bot:day": { line: BOT_DAY, part: "routines.server.part.capBotDay" },
  "bot:month": { line: BOT_MONTH, part: "routines.server.part.capBotMonth" },
  "customer:day": { line: BOT_DAY, part: CUSTOMER },
  "customer:month": { line: BOT_MONTH, part: CUSTOMER },
};

export const capAmount = (unit: CapState["unit"], value: number): string =>
  unit === "usd" ? `$${value.toFixed(2)}` : `${Math.round(value).toLocaleString("en-US")} tokens`;

/** Host-local with its zone: the period itself rolls over at midnight UTC. */
export function capResets(at: number, timeZone = hostTimeZone()): string {
  return `${new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone })} (${timeZone})`;
}

export function createUsageCapGate(deps: {
  dataDir: string;
  caps(): UsageCapsConfig | undefined;
  /** The SDK customers' own caps, and the customer a bot's work is for: the one it is installed for, else the one the turn
   * handing it work in the conversation `from` runs for. A reached one keeps back the work that nobody in the app waits
   * for, whatever `stops` says; it never stops a person's own message. */
  customers?: { saved(): CustomerCapsConfig | undefined; of(botId: string, from?: string): string | undefined };
  botName(botId: string): string | undefined;
  /** One notice to the owner, in the notifications list: never a card. `aboutBotId` is the bot whose work met the cap. */
  notice(aboutBotId: string | undefined, title: string, body: string): void;
  /** Tells everyone who can raise a team's limit; false when it reached nobody, who then get the notice above. */
  tellAdmins?(limit: ReachedLimit): boolean;
  /** A cap was reached, for the first time in its period. */
  reached?(): void;
  log(line: string): void;
  /** The team's layout is on: a reached limit is said in its words. */
  teamLayout?(): boolean;
  /** The language the owner's notice is written in. */
  language?(): string | undefined;
  now?(): Date;
  env?: NodeJS.ProcessEnv;
}): UsageCapGate {
  const env = deps.env ?? process.env;
  const now = () => deps.now?.() ?? new Date();
  const file = join(deps.dataDir, "usage", "cap-notices.json");
  let marks: Marks | undefined;

  const load = (): Marks => {
    if (marks) return marks;
    try {
      marks = marksOf(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      marks = {};
    }
    return marks;
  };
  const save = () => {
    try {
      mkdirSync(join(deps.dataDir, "usage"), { recursive: true, mode: 0o700 });
      writeFileAtomic(file, JSON.stringify(marks), { mode: 0o600 });
    } catch {
      // The marks stay in memory: a notice is repeated after a restart rather than lost.
    }
  };

  /** A customer's caps, each with the bot whose work asks about them. */
  const customerStates = (customer: string | undefined, botId: string | undefined): CapState[] =>
    customerCapStates(deps.customers?.saved(), customer, () => usageTotals(deps.dataDir, now()), now()).map((state) => ({ ...state, botId }));
  /** The cap where a bot or a log reader sees it: a customer's without its tenant ID. */
  const idOf = (state: CapState) => state.scope === "customer" ? `customer:${state.period}:${state.unit}` : state.id;

  const nameOf = (state: CapState, language?: string) =>
    serverLine(language, NAME[`${state.scope}:${state.period}`].line, { bot: state.customer ?? deps.botName(state.botId ?? "") ?? "" });
  /** The cap as a limit without its amount, `whose` or its bot's. */
  const limitOf = (state: CapState, whose = deps.botName(state.botId ?? "") ?? ""): ReachedLimit => ({
    period: state.period, resetsAt: state.resetsAt, ...(state.scope === "server" ? {} : { bot: whose }),
    automationsOnly: state.scope === "customer" || effectiveCaps(deps.caps(), env).stops !== "everything",
  });
  const teamLimit = (state: CapState): ReachedLimit | null => deps.teamLayout?.() ? limitOf(state, state.customer) : null;
  /** Security: a bot repeats what it is told, so a customer's cap is refused without its amount, which the customer may not know. */
  const plainWords = (state: CapState, language?: string): string | null => state.scope === "customer" || deps.teamLayout?.() ? limitLine(limitOf(state), language) : null;
  const refusedWords = (state: CapState, language?: string) => plainWords(state, language) ?? serverLine(language, "server.usageCap.refused",
    { cap: nameOf(state, language), limit: capAmount(state.unit, state.limit), resets: capResets(state.resetsAt) });

  /** Marks the cap's 80% line or reached notice as said for this period; true the first time. */
  const first = (state: CapState, what: "warn" | "reached"): boolean => {
    const all = load();
    const saved = all[state.id];
    const mark = saved && saved.period === state.periodKey && saved.limit === state.limit ? saved : { period: state.periodKey, limit: state.limit };
    if (mark[what] || (what === "warn" && mark.reached)) return false;
    all[state.id] = { ...mark, warn: true, ...(what === "reached" ? { reached: true as const } : {}) };
    for (const [id, old] of Object.entries(all)) if (old.period.length === state.periodKey.length && old.period < state.periodKey) delete all[id];
    save();
    return true;
  };

  const announce = (state: CapState, aboutBotId: string | undefined) => {
    const everything = state.scope !== "customer" && effectiveCaps(deps.caps(), env).stops === "everything";
    const id = state.scope === "customer" ? `${idOf(state)} (bot ${state.botId})` : state.id;
    if (state.reached) {
      if (!first(state, "reached")) return;
      const language = deps.language?.();
      const params = { cap: nameOf(state, language), limit: capAmount(state.unit, state.limit), resets: capResets(state.resetsAt) };
      deps.log(`usage cap reached: ${id} ${capAmount(state.unit, state.used)} of ${capAmount(state.unit, state.limit)}; ${everything ? "all new work" : "unattended work"} waits until ${new Date(state.resetsAt).toISOString()}`);
      const limit = teamLimit(state), words = limit && limitLine(limit, language);
      if (!limit || !deps.tellAdmins?.(limit)) deps.notice(state.botId ?? aboutBotId, serverLine(language, words ? "server.limit.title" : "server.usageCap.noticeTitle"),
        words ?? serverLine(language, everything ? "server.usageCap.noticeEverything" : "server.usageCap.noticeUnattended", params));
      deps.reached?.();
    } else if (state.warn && first(state, "warn")) {
      deps.log(`usage cap at ${state.percent}%: ${id} ${capAmount(state.unit, state.used)} of ${capAmount(state.unit, state.limit)}`);
    }
  };

  const blocking = (botId: string | undefined, personWaiting: boolean, from?: string): CapState | null => {
    const shared = reachedCap(deps.caps(), deps.dataDir, { ...(botId ? { botId } : {}), personWaiting }, now(), env);
    const customer = personWaiting || !botId ? undefined : deps.customers?.of(botId, from);
    const state = blockingCap([...customerStates(customer, botId), ...(shared ? [shared] : [])]);
    if (state) announce(state, botId);
    return state;
  };

  return {
    refusal(botId, personWaiting, language) {
      const state = blocking(botId, personWaiting);
      return state ? refusedWords(state, language) : null;
    },
    assertTurn(botId, personWaiting, language) {
      const state = blocking(botId, personWaiting);
      if (state) throw Object.assign(new Error(refusedWords(state, language)), { status: 409, code: USAGE_CAP_CODE, resetsAt: state.resetsAt, ...(state.scope === "customer" ? { customer: true } : {}) });
    },
    routineSkip(botId, routineId) {
      const state = blocking(botId, false);
      if (!state) return null;
      const why = NAME[`${state.scope}:${state.period}`].part, params = { why, amount: capAmount(state.unit, state.limit), resets: capResets(state.resetsAt) };
      // One row per routine, cap and period: two routines under one cap never share (or misfile) a row.
      return {
        behind: `cap:${routineId}:${idOf(state)}:${state.periodKey}`.replace(/[^\w:-]/g, "-").slice(0, 160), resetsAt: state.resetsAt,
        // A bot can read its automations' runs, so these lines leave a customer's amount out too.
        words: (count) => state.scope === "customer"
          ? count === 1 ? codedLine("error", "routines.server.skippedOne", { why }) : codedLine("error", "routines.server.skippedMany", { count, why })
          : count === 1 ? codedLine("error", "routines.server.capSkippedOne", params) : codedLine("error", "routines.server.capSkippedMany", { count, ...params }),
      };
    },
    runText(botId, trigger, language) {
      return this.refusal(botId, trigger === "manual", language);
    },
    handoff(botId, origin, from) {
      const state = blocking(botId, origin === "user", from);
      if (!state) return null;
      const name = deps.botName(botId) ?? "that bot", limit = state.scope === "customer" ? null : teamLimit(state);
      if (limit) return `Nothing was handed to @${name}, and nobody is waiting on this work. Say this in one line and stop: "${limitLine(limit)}" Do not retry, and do not hand this to another bot to work around the limit.`;
      const what = state.scope === "customer" ? "the usage cap of the customer this work is for" : `${nameOf(state)} (${capAmount(state.unit, state.limit)})`;
      return `Nothing was handed to @${name}: ${what} is reached, and nobody is waiting on this work. `
        + `Work like this starts again by itself after ${capResets(state.resetsAt)}. Say that in one line and stop. Do not retry, and do not hand this to another bot to work around the cap.`;
    },
    booked(botId, customer) {
      for (const state of [...capStates(deps.caps(), deps.dataDir, now(), env, botId), ...customerStates(customer, botId)]) announce(state, botId);
    },
    stopped() {
      const state = deps.teamLayout?.() ? reachedCap(deps.caps(), deps.dataDir, { personWaiting: true }, now(), env) : null;
      return state ? { resetsAt: state.resetsAt } : undefined;
    },
    view() {
      const saved = deps.caps();
      const fromEnv = capsFromEnv(env);
      return {
        stops: effectiveCaps(saved, env).stops, savedStops: saved?.stops ?? "unattended", server: saved?.server ?? {}, bots: saved?.bots ?? {},
        env: { stops: fromEnv.stops !== undefined, server: CAP_FIELDS.map(({ field }) => field).filter((field) => fromEnv.server[field] !== undefined), values: fromEnv },
        caps: capStates(saved, deps.dataDir, now(), env),
      };
    },
    customerCapped: (botId) => customerStates(deps.customers?.of(botId), botId).length > 0,
    customers() {
      const at = now(), saved = deps.customers?.saved() ?? {}, totals = usageTotals(deps.dataDir, at);
      return Object.entries(saved).map(([tenant, limits]) => {
        const reached = blockingCap(customerCapStates(saved, tenant, () => totals, at)), used = totals.customers.get(tenant);
        return {
          tenant, limits, used: Object.fromEntries(CAP_FIELDS.map(({ field, period, unit }) => [field, used?.[period][unit] ?? 0])) as Required<CapLimits>,
          reached: reached !== null, ...(reached ? { resetsAt: reached.resetsAt } : {}),
        };
      });
    },
  };
}
