// Before this fix, saving any provider setting wrote the built-in "ChatGPT plan" entry without its sign-in mode, so it
// ran as a second copy of the first Codex account: the same Codex login, home and chats, with the same usage shown under
// two names. The entry now gets its own ChatGPT sign-in back (instance-fleets.ts). Bots that were on it move once to the
// first Codex account, the login they really ran on, with their chats' resume points, so none of them is signed out; so do
// the default AI for new bots and the Automatic recovery backup.
// A row that still holds its own ChatGPT sign-in keeps its bots: it comes back signed in. Writing the sign-in mode into
// the saved entry marks the move as done; it never runs again.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config.ts";
import { isEngineDisabled } from "./disabled-engines.ts";
import type { InstanceConfig, InstanceConfigMap, ModelSelection } from "./contracts.ts";
import { chatgptAccountDirectory, chatgptAccountHome } from "./drivers/codex-account-home.ts";
import { ChatGptPlanAuthController } from "./drivers/chatgpt-plan-auth.ts";
import { chatgptPlanLostSignIn, DEFAULT_FLEET } from "./instance-fleets.ts";

export interface ChatGptPlanRestore {
  /** Bots moved to the first Codex account. */
  moved: number;
  /** The saved entry now records its sign-in mode. */
  saved: boolean;
}

const fieldsOf = (config: unknown): Record<string, unknown> =>
  typeof config === "object" && config !== null && !Array.isArray(config) ? config as Record<string, unknown> : {};

/** The first Codex account runs on the same login and Codex home the stripped ChatGPT plan entry used. */
function sameCodexLogin(codex: InstanceConfig | undefined, chatgpt: InstanceConfig): boolean {
  const fields = fieldsOf(codex?.config);
  return codex?.driver === "codex" && codex.enabled !== false && !fields.authMode && !fields.managed && !fields.endpoint
    && (codex.environment?.CODEX_HOME ?? "") === (chatgpt.environment?.CODEX_HOME ?? "");
}

/** The ChatGPT plan row still holds its own sign-in from before it was stripped: by browser on this computer, or Codex's
 * device login in its own home on a hosted server. Its bots then go back to it rather than to a Codex login they may lack. */
export function chatgptPlanStillSignedIn(dataDir?: string): boolean {
  return new ChatGptPlanAuthController({ directory: chatgptAccountDirectory("chatgpt", dataDir) }).signedIn()
    || existsSync(join(chatgptAccountHome("chatgpt", dataDir), "auth.json"));
}

export function restoreChatGptPlanSignIn(deps: {
  cfg: AppConfig;
  /** Moves every bot, task and resume point from one instance id to another; returns how many bots changed. */
  rename(ids: ReadonlyMap<string, string>): number;
  save(patch: Pick<AppConfig, "instances" | "defaultModelSelection" | "automaticRecovery">): void;
  log?(line: string): void;
  planSignedIn?(): boolean;
}): ChatGptPlanRestore {
  if (isEngineDisabled("codex", deps.cfg)) return { moved: 0, saved: false };
  const saved = deps.cfg.instances?.chatgpt;
  if (!saved || !chatgptPlanLostSignIn(saved)) return { moved: 0, saved: false };
  const codex = deps.cfg.instances?.codex;
  const moves = Boolean(codex && sameCodexLogin(codex, saved)) && !(deps.planSignedIn ?? chatgptPlanStillSignedIn)();
  const moved = moves ? deps.rename(new Map([["chatgpt", "codex"]])) : 0;
  const onCodex = (selection: ModelSelection | undefined) => moves && selection?.instanceId === "chatgpt" ? { ...selection, instanceId: "codex" } : undefined;
  const defaultModelSelection = onCodex(deps.cfg.defaultModelSelection);
  const backup = onCodex(deps.cfg.automaticRecovery?.backup);
  const instances: InstanceConfigMap = {
    chatgpt: { ...saved, config: { ...fieldsOf(saved.config), ...fieldsOf(DEFAULT_FLEET.chatgpt.config) } },
    // Bots now run on it, so a first Codex account hidden as the duplicate of this one is listed again.
    ...((moved || defaultModelSelection) && codex?.hidden ? { codex: { ...codex, hidden: false } } : {}),
  };
  const automaticRecovery = backup && deps.cfg.automaticRecovery ? { ...deps.cfg.automaticRecovery, backup } : undefined;
  try {
    deps.save({ instances, ...(defaultModelSelection ? { defaultModelSelection } : {}), ...(automaticRecovery ? { automaticRecovery } : {}) });
  } catch (error) {
    deps.log?.(`chatgpt plan: could not save its sign-in mode: ${error instanceof Error ? error.message : String(error)}`);
    return { moved, saved: false };
  }
  deps.cfg.instances = { ...deps.cfg.instances, ...instances };
  if (defaultModelSelection) {
    deps.cfg.defaultModelSelection = defaultModelSelection;
    if (deps.cfg.newBotDefaults?.profile.modelSelection?.instanceId === "chatgpt") {
      deps.cfg.newBotDefaults = { ...deps.cfg.newBotDefaults, profile: { ...deps.cfg.newBotDefaults.profile, modelSelection: defaultModelSelection } };
    }
  }
  if (automaticRecovery) deps.cfg.automaticRecovery = automaticRecovery;
  deps.log?.(`chatgpt plan: restored its own sign-in${moved ? `; moved ${moved} bot(s) to the Codex account they ran on` : ""}`);
  return { moved, saved: true };
}
