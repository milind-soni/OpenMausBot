// GitHub Copilot: the person's own Copilot CLI, run through GitHub's official `@microsoft/copilot-sdk` in an engine
// process of its own (bridge.ts) that speaks ACP, so OpenMausBot's ACP runtime drives it like its other engines.
import type { ModelCatalog, ProviderDriver, ProviderInstance, ProviderSnapshot } from "../../contracts.ts";
import { parseAskQuestions, questionAnswersByQuestion, QUESTION_DISMISS_MESSAGE } from "../../../shared/ask-question.ts";
import { spawnAllowEnv } from "../../bot-box/env.ts";
import { noticeFailure } from "../../chat-notices.ts";
import { describeSpawnFailure } from "../../procs.ts";
import { sendsUnguarded } from "../../provider-tool-allow.ts";
import { reportedConfigValue } from "../acp/applied-config.ts";
import { offeredModels } from "../acp/config-options.ts";
import { createAcpDriver, type AccountErrorCode, type AcpConfig, type AcpSupport } from "../acp/core.ts";
import { AcpDiscoveryRpcError, AcpDiscoveryTimeoutError } from "../acp/custom-model-catalog.ts";
import { AcpReportedFailure } from "../acp/failure-words.ts";
import { engineFailure } from "../engine-errors.ts";
import type { AccountReading } from "./account.ts";
import { BRIDGE_ENV, bridgeArgs, CLI_PROBLEMS, COPILOT_DRIVER, COPILOT_INSTALL, COPILOT_NAME, findCopilot, type Env } from "./cli.ts";
import { savedLogins } from "./home.ts";
import { AccountReadings, canRun, checkAccount, type Outcome } from "./readings.ts";
import { within, type CopilotFailure } from "./sdk.ts";
import type { AccessLevel } from "./session-options.ts";
import { copilotSignIn } from "./sign-in.ts";

const AUTO = "auto";
/** A refresh the person asked for starts from a check no older than this. */
const REFRESH_MS = 5_000;
const USAGE_MS = 30_000;
/** The usage page shows all accounts at once, so a CLI that does not answer may not hold it up for long. */
const USAGE_WAIT_MS = 15_000;
const SIGN_IN_NOTE = `${COPILOT_NAME} is not signed in. Choose Sign in to GitHub in Settings → AI → Providers, on ${COPILOT_NAME}.`;
const tokenNote = (variable: string) =>
  `${COPILOT_NAME} did not accept the GitHub token in ${variable}. Replace it, or remove it to sign in with GitHub instead.`;

/** Copilot's own token counts wherever it is set. */
const OWN_TOKEN = "COPILOT_GITHUB_TOKEN";
/** Set on a server for other programs as well: they count only when somebody set them on this engine. */
const SHARED_TOKENS = ["GH_TOKEN", "GITHUB_TOKEN"];
/** Every token Copilot reads, first one first; any of them beats a sign-in. */
const TOKENS = [OWN_TOKEN, ...SHARED_TOKENS];

/** Names compare case-insensitively because Windows environments do. */
function dropSharedTokens(env: Env, own: Readonly<Record<string, string>>): void {
  const ours = new Set(Object.keys(own).map((name) => name.toUpperCase()));
  for (const name of Object.keys(env)) if (SHARED_TOKENS.includes(name.toUpperCase()) && !ours.has(name.toUpperCase())) delete env[name];
}

/** The variable that holds the token this engine uses in place of a sign-in. */
function tokenVariable(env: Env): string | undefined {
  const set = new Set(Object.keys(env).filter((name) => env[name]?.trim()).map((name) => name.toUpperCase()));
  return TOKENS.find((name) => set.has(name));
}

interface Failed { code?: unknown; data?: { copilot?: unknown; retryAfterSeconds?: unknown; unstarted?: unknown } | null }

/** The engine process's word for what went wrong; a model list that did not come carries it as its code. */
const failureOf = (error: unknown) => ((error as Failed | null)?.data?.copilot ?? (error as Failed | null)?.code) as CopilotFailure | undefined;

/** A rate limit passes within minutes, so it is none of these: they stop the engine until somebody acts. */
const ACCOUNT_ERRORS: Partial<Record<CopilotFailure, AccountErrorCode>> = {
  signed_out: "invalid_credentials",
  login_refused: "invalid_credentials",
  account_refused: "inactive_subscription",
  usage_limit: "quota_or_region_restriction",
};

const SUPPORT: Omit<AcpSupport, "isAuthenticated"> = {
  driverKind: COPILOT_DRIVER,
  displayName: COPILOT_NAME,
  models: { default: AUTO, options: [{ id: AUTO, label: "Auto" }] },
  defaultCli: "copilot",
  nativeSource: "copilot.acp",
  images: true,
  loginNote: SIGN_IN_NOTE,
  credentialEnv: [OWN_TOKEN],
  install: {
    command: { darwin: COPILOT_INSTALL, linux: COPILOT_INSTALL, win32: COPILOT_INSTALL },
    needsNode: true,
    docsUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
    signInCommand: "copilot login",
  },
  spawnArgs: () => [],
  // Every fleet has this instance, and any `copilot` on PATH would otherwise be started as the server comes up: the
  // models come from the last run and are read again when the engine is picked.
  resolveModelsOnCreate: false,
  selectModel: { configId: "model" },
  modelVariants: true,
  /** For a model the account no longer has. */
  fallbackModel(sessionConfig, catalogDefault) {
    const offered = offeredModels(sessionConfig, "model");
    return [catalogDefault, AUTO].find((id) => offered.includes(id)) ?? offered[0] ?? null;
  },
  shareProcess: true,
  ownMcpOverHttp: "advertised",
  steer: {
    kind: "prompt",
    capability: "copilot.steer",
    folded: (reply) => (reply as { _meta?: { copilot?: { steered?: unknown } } } | null)?._meta?.copilot?.steered === true,
  },
  questionRequests: {
    "_copilot/ask": {
      parse(params) {
        const questions = parseAskQuestions(params);
        return questions && {
          questions,
          answered: (message) => message === QUESTION_DISMISS_MESSAGE ? null : { answers: questionAnswersByQuestion(message, questions), text: message },
        };
      },
      // Copilot goes on without the answer.
      cancelled: {},
    },
  },
  askTool: "ask_user",
  engineTools: 21,
  sessionSystemPrompt: () => true,
  sessionSetupParams: (_initialized, system): Record<string, unknown> => system ? { _meta: { copilot: { system } } } : {},
  chatNotice({ method, params }) {
    const message = method === "_copilot/notice" ? (params as { message?: unknown }).message : null;
    return typeof message === "string" ? message : null;
  },
  pickAuthMethod: () => null,
  authFailure: "continue",
  classifyError: (error) => ACCOUNT_ERRORS[failureOf(error)!],
  sessionScopedApproval: true,
  /** At Approve for me the yes of Copilot's own reviewer stands, except for what only a person may allow. */
  allowsAlone(_instanceId, turn, { title, rawInput, _meta }) {
    return (turn.approvalModeNow?.() ?? turn.approvalMode) === "auto"
      && (_meta as { copilot?: { reviewed?: unknown } } | undefined)?.copilot?.reviewed === true
      && (rawInput as { dangerouslyDisableSandbox?: unknown } | undefined)?.dangerouslyDisableSandbox !== true
      && !sendsUnguarded(String(title));
  },
  async configureSession({ request, sessionId, config, turn, configOptions, applied }) {
    const set = async (configId: string, value: string) => reportedConfigValue(
      (await request("session/set_config_option", { sessionId, configId, value }))?.configOptions, configId);
    const { approvalMode } = turn;
    const access: AccessLevel = config.fullAuto || approvalMode === "full" ? "full" : approvalMode === "edits" || approvalMode === "auto" ? approvalMode : "ask";
    if (!applied?.holds("mode", access, reportedConfigValue(configOptions, "mode"))) {
      const now = await set("mode", access);
      // A company may keep Copilot from reviewing its own requests. The chat then says that it asks about each one.
      if (now !== access && !(access === "auto" && now === "ask")) throw new Error(`${COPILOT_NAME} did not switch to the access level of this chat.`);
      applied?.accepted("mode", access);
    }
    const pictures = turn.noEngineImages ? "off" : "on";
    const has = reportedConfigValue(configOptions, "pictures");
    if (has !== undefined && has !== pictures && await set("pictures", pictures) !== pictures) throw new Error(`${COPILOT_NAME} did not turn its picture tool ${pictures}.`);
  },
};

function catalogOf({ default: usual, options }: NonNullable<AccountReading["models"]>): ModelCatalog {
  return {
    default: usual,
    options: options.map(({ id, label, levels, contextWindow, images, own }) => ({
      id, label, variants: levels,
      ...(contextWindow ? { contextWindow } : {}),
      ...(images ? {} : { imageInput: false as const }),
      ...(own ? { provider: id.split("/")[0] } : {}),
    })),
  };
}

const noCopilotReason = ({ canSignUp }: NonNullable<AccountReading["noCopilot"]>) =>
  `This GitHub account cannot use ${COPILOT_NAME}. ${canSignUp ? "Sign up at https://github.com/features/copilot, then check again." : "Check your plan, or ask your company for access."}`;

/** What Settings shows, from the CLI's version and the last check of the account. */
function statusOf({ account: _assumed, ...snapshot }: ProviderSnapshot, outcome: Outcome | null, token: string | undefined): ProviderSnapshot {
  if (snapshot.state !== "available" || !outcome) return snapshot;
  const { reading, error } = outcome;
  if (!reading) {
    const problem = CLI_PROBLEMS[failureOf(error)!];
    return problem ? { ...snapshot, state: "unavailable", authenticated: false, reason: problem } : snapshot;
  }
  const { signedIn, login, plan, noCopilot } = reading;
  const ready = canRun(outcome);
  return {
    ...snapshot, authenticated: ready,
    ...(signedIn ? { account: { method: token ? "token" : "login", ...(login ? { email: login } : {}), ...(plan ? { plan } : {}) } } : {}),
    ...(ready && (!signedIn || noCopilot) ? { ownModelsOnly: true } : {}),
    ...(!ready && noCopilot ? { paidPlanRequired: token ? "api-key" : "login", authenticationUnavailableReason: noCopilotReason(noCopilot) }
      : !ready && token ? { authenticationUnavailableReason: tokenNote(token) } : {}),
  };
}

/** What a failed turn tells the person. `limits` are the account's, as last read. */
function reportedFailure(error: unknown, limits: AccountReading["limits"]): Error | undefined {
  const failure = failureOf(error);
  const data = (error as Failed).data;
  if (!(error instanceof Error) || typeof data?.copilot !== "string") return undefined;
  // The runtime names its own request after the engine's words.
  const text = error.message.replace(/ \([a-z_/]+\)$/, "");
  // A process whose CLI did not start fails every later turn as well.
  const facts = { data, ...(data.unstarted === true ? { acpSessionFailure: true } : {}) };
  const words = (told: AcpReportedFailure["facts"], usageLimit = false) => Object.assign(new AcpReportedFailure(told, usageLimit), facts);
  switch (failure) {
    case "usage_limit": {
      const seconds = Number(data.retryAfterSeconds);
      const spent = limits.find(({ usedPercent, resetsAt }) => usedPercent >= 100 && resetsAt)?.resetsAt;
      const resetsAt = seconds > 0 ? Date.now() + seconds * 1000 : spent ? Date.parse(spent) : undefined;
      return words({ ...engineFailure(COPILOT_NAME, text, { kind: "usage_limit", status: null, resetsAt })!, ...(resetsAt ? { limitResetsAt: resetsAt } : {}) }, true);
    }
    case "rate_limit": return words(engineFailure(COPILOT_NAME, text, { kind: "rate_limit", status: null })!);
    case "login_refused": return words({ message: text });
    case "account_refused": {
      const ours = noticeFailure("chat.notice.copilotAccountRefused");
      return words(/^GitHub answered \d/.test(text) ? ours : { message: text, shared: ours });
    }
    default: {
      const problem = CLI_PROBLEMS[failure!];
      return problem ? words({ message: problem }) : Object.assign(new Error(text), facts);
    }
  }
}

const described = createAcpDriver({ ...SUPPORT, isAuthenticated: () => true });

export const CopilotAgentDriver: ProviderDriver<AcpConfig> = {
  ...described,
  async create(input): Promise<ProviderInstance> {
    const { cli } = input.config;
    const environment: Env = { ...process.env, ...input.environment };
    dropSharedTokens(environment, input.environment);
    const token = tokenVariable(environment);
    const readings = new AccountReadings((env) => checkAccount(cli, env, spawnAllowEnv(input.environment, env, SUPPORT.credentialEnv)), savedLogins);
    /** Raised with every sign-in and sign-out: a running CLI stays on the account it started with. */
    let logins = 0;
    const base = await createAcpDriver({
      ...SUPPORT,
      loginNote: token ? tokenNote(token) : SIGN_IN_NOTE,
      ...(token ? {} : { deviceSignIn: copilotSignIn({ cli, readings, changed: () => { logins += 1; } }) }),
      transformEnv: (env, _config, _instanceId, own) => dropSharedTokens(env, own),
      async resolveCommand(env) {
        try {
          return { command: process.execPath, args: bridgeArgs(findCopilot(cli, env)), env: { ...env, ...BRIDGE_ENV } };
        } catch (error) {
          throw new Error(describeSpawnFailure(error as NodeJS.ErrnoException, cli).message);
        }
      },
      spawnFingerprint: (env) => `${logins} ${savedLogins(env)}`,
      async resolveModels(env, _config, _instanceId, fresh) {
        const { reading, error } = await readings.read(env, fresh ? REFRESH_MS : undefined);
        if (reading?.models) return catalogOf(reading.models);
        const { failure, message } = reading?.unlisted ?? { failure: failureOf(error), message: error?.message ?? "" };
        throw failure === "timed_out" ? new AcpDiscoveryTimeoutError(message) : new AcpDiscoveryRpcError(failure, message);
      },
      async isAuthenticated(env) {
        const outcome = await readings.soon(env);
        return !outcome || canRun(outcome);
      },
      signInRequest: {
        stderrLine: () => false,
        rpcError: (error) => (error as Failed | null)?.data?.copilot === "signed_out",
        required: () => readings.forget(),
      },
      reportedFailure(error) {
        const failure = failureOf(error);
        const { limits = [] } = readings.last?.reading ?? {};
        if (failure === "login_refused" || failure === "account_refused" || failure === "usage_limit") readings.forget();
        return reportedFailure(error, limits);
      },
      /** GitHub's limit says nothing about models of the person's own. */
      limitFacts() {
        const models = readings.last?.reading?.models?.options ?? [];
        return models.some(({ own }) => own) ? { limit: "model", limitModels: models.filter(({ own }) => !own).map(({ id }) => id) } : { limit: "engine" };
      },
      async readPlanUsage(env) {
        const { reading, error } = await within(readings.read(env, USAGE_MS), USAGE_WAIT_MS, `${COPILOT_NAME} did not answer in time.`);
        if (!reading) {
          const failure = failureOf(error)!;
          // Without a CLI this app can run there is no account to show; Settings says so on the engine itself.
          if (failure === "missing_cli" || CLI_PROBLEMS[failure]) return null;
          throw error;
        }
        const { signedIn, login, plan, limits } = reading;
        return signedIn && limits.length ? { login, plan, limits } : null;
      },
    }).create(input);
    const { getAuthentication, signOut } = base;
    return {
      ...base,
      get models() { return base.models; },
      get modelsUnconfirmed() { return base.modelsUnconfirmed; },
      get modelsUnreadable() { return base.modelsUnreadable; },
      forgetAuthentication: () => readings.forget(),
      async snapshot({ fresh = false } = {}) {
        if (fresh) readings.forget(REFRESH_MS);
        return statusOf(await base.snapshot(), readings.last, token);
      },
      // Signed in to an account without Copilot: the sign-in ends saying so, not "connected".
      ...(getAuthentication ? { getAuthentication: async (flowId: string) => {
        const status = await getAuthentication(flowId);
        const { last } = readings;
        if (status.phase !== "succeeded" || !last?.reading?.noCopilot || canRun(last)) return status;
        return { ...status, phase: "failed" as const, reason: "plan_required" as const, message: noCopilotReason(last.reading.noCopilot) };
      } } : {}),
      /** Hidden once a check found a login that Copilot does not keep itself. */
      get signOut() {
        if (!signOut || readings.last?.reading?.ownLogin === false) return undefined;
        return async () => {
          await signOut();
          logins += 1;
          readings.forget();
          await base.adapter.stopAll();
          await base.refreshModels?.().catch(() => {});
        };
      },
    };
  },
};
