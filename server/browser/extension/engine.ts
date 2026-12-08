// A bot's browser when its profile is My Chrome (MausBot): its tool calls run in the person's own Chrome over the
// browser link MausBot opened to this place.
import { HARNESS_CALL_BUDGET_MS } from "../../harness-budget.ts";
import type { StepContext } from "../../browser-steps.ts";
import { errorResult, shapeResult } from "../shape.ts";
import { parseToolCall, TOOL_LIST } from "../tools.ts";
import type { FillLoginDeps, FillLoginInput, FillLoginOutcome } from "../../login-fill.ts";
import { BotTabs, executeExtensionTool } from "./dispatch.ts";
import { fillLoginInChrome } from "./fill-login.ts";
import type { ExtensionLinks, LinkIdentity, LiveLink } from "./links.ts";

/** The spawn spec's command of a session in the person's Chrome; its first argument is the profile's id. */
export const EXTENSION_ENGINE = "omb-mausbot";

export function extensionTarget(session: string, spec: { command: string; args?: readonly string[] } | undefined): { session: string; profileId: string } | null {
  const profileId = spec?.command === EXTENSION_ENGINE ? spec.args?.[0] : undefined;
  return profileId ? { session, profileId } : null;
}

export function extensionSpec(profileId: string): { command: string; args: string[]; env: Record<string, string> } {
  return { command: EXTENSION_ENGINE, args: [profileId], env: {} };
}

export const NO_TURN = "The person's Chrome is used only within a turn. Start a new turn, then try again.";
export const LOGINS_NOT_SENT = "Saved logins are typed only into the Chrome of this place's owner or an admin. Call request_sign_in so the person signs in themselves.";

type Turn = { botId: string; threadId: string; generation: string };

export interface ExtensionEngineOptions {
  links: Pick<ExtensionLinks, "noteThread">;
  /** The link this turn may use, or the sentence the bot hears instead. */
  choose(turn: Turn): { link: LiveLink } | { refusal: string };
  /**
   * Security: fill_login sends saved secrets in clear to the linked Chrome, which its person fully controls, so only a
   * person who may already view this place's saved logins may receive them.
   */
  mayReceiveLogins(link: LinkIdentity): boolean;
  callBudgetMs?: number;
  now?(): number;
}

export class ExtensionEngine {
  readonly #options: ExtensionEngineOptions;
  /** Each bot's tab names in each Chrome. */
  readonly #tabs = new Map<string, BotTabs>();

  constructor(options: ExtensionEngineOptions) {
    this.#options = options;
  }

  async agentRpc(_session: string, method: "tools/list" | "tools/call", params: unknown, beforeDispatch?: () => void, ctx?: StepContext): Promise<unknown> {
    if (method === "tools/list") return { tools: TOOL_LIST.map((tool) => ({ ...tool })) };
    const call = params as { name?: unknown; arguments?: unknown } | null;
    const parsed = parseToolCall(call?.name, call?.arguments);
    if (!parsed.ok) return errorResult(parsed.error);
    if (!ctx) return errorResult(NO_TURN);
    const chosen = this.#use({ botId: ctx.botId, threadId: ctx.threadId, generation: ctx.generation });
    if ("refusal" in chosen) return errorResult(chosen.refusal);
    beforeDispatch?.();
    const now = this.#options.now ?? Date.now;
    const { link, tabs } = chosen;
    const result = await executeExtensionTool({
      link, botId: ctx.botId, threadId: ctx.threadId, tabs, deadline: now() + (this.#options.callBudgetMs ?? HARNESS_CALL_BUDGET_MS),
      ...(ctx.signal ? { signal: ctx.signal } : {}), now,
    }, parsed.call);
    return shapeResult(result, parsed.call.name);
  }

  /** fill_login for this turn, in the tab in front of the Chrome the turn may use. */
  async fillLogin(turn: Turn, input: FillLoginInput, fill: Pick<FillLoginDeps, "remember" | "emailCode" | "turnActive">): Promise<FillLoginOutcome> {
    const chosen = this.#use(turn);
    if ("refusal" in chosen) return { ok: false, text: chosen.refusal };
    const { link, tabs } = chosen;
    if (!this.#options.mayReceiveLogins(link)) return { ok: false, text: LOGINS_NOT_SENT };
    return fillLoginInChrome(input, {
      link, botId: turn.botId, threadId: turn.threadId, remember: fill.remember,
      ...(fill.emailCode ? { emailCode: fill.emailCode } : {}), ...(fill.turnActive ? { turnActive: fill.turnActive } : {}),
      tab: () => {
        const front = tabs.front ? link.grant(tabs.front) : null;
        if (front && front.botId === turn.botId) return front;
        return link.grants().filter((grant) => grant.botId === turn.botId).at(-1) ?? null;
      },
    });
  }

  #use(turn: Turn): { link: LiveLink; tabs: BotTabs } | { refusal: string } {
    const chosen = this.#options.choose(turn);
    if ("refusal" in chosen) return chosen;
    this.#options.links.noteThread(chosen.link.sessionId, turn.botId, turn.threadId);
    return { link: chosen.link, tabs: this.#tabsOf(chosen.link, turn.botId) };
  }

  #tabsOf(link: LiveLink, botId: string): BotTabs {
    const key = `${link.sessionId}\n${botId}`;
    let tabs = this.#tabs.get(key);
    if (!tabs) { tabs = new BotTabs(); this.#tabs.set(key, tabs); }
    return tabs;
  }
}
