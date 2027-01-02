// The shared ACP (JSON-RPC 2.0 over stdio) driver; per-CLI quirks live in an AcpSupport.
// ACP has no turn/completed: the session/prompt result (stopReason + usage) is the completion.
// session/load replays history as ordinary session/update notifications, so nothing emits before
// the prompt is sent and `_meta.isReplay` updates are dropped. Permissions fail closed: only an
// `allow`-kind option approves, and option order is never a security contract.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { readAcpImageBlocks, withoutReplayImages } from "./image-input.ts";
import { join } from "node:path";
import { acpClientFileCapabilities } from "./client-file-request.ts"; import { loadUntilReplayQuiet, restoreAcpSession } from "./load-replay.ts";
import { createHash } from "node:crypto";

import { PROVIDER_CREDENTIAL_ENV, stripControlPlaneEnv, stripCredentialEnv, WORKSPACE_CREDENTIAL_ENV } from "../../config.ts";
import { openStartupModelCatalog, startupRefreshNow } from "../../startup-model-catalog.ts";
import { acpModelCatalog } from "./model-catalog.ts"; import { createTargetedModelVariantDiscovery } from "./targeted-model-variant-discovery.ts";
import { acpDiscoveryProblem } from "./custom-model-catalog.ts";
import { skipSubscriptionAuthForLocalInject } from "../local-inject.ts";
import { DeviceAuthController, deviceAuthInstanceSurface } from "../device-auth.ts";
import { AcpBrowserAuth, acpBrowserAuthInstanceSurface } from "./browser-auth.ts";
import { deletePromptSplitReceipt, type PendingPromptSplitReceipt } from "../prompt-split.ts"; import { persistPromptSplitReceipt, readPromptTokens } from "./post-turn.ts";
import { liveSessionKey, sessionSystem, turnPrompt } from "./session-system.ts";
import { boxAudienceKey, killCliTree, sharedBoxScope, spawnCli } from "../../procs.ts"; import { stopEngineTree, stopEngineTrees } from "../../engine-stop.ts";
import { applyOneShotEnv, oneShotTurnModel, runAcpOneShot } from "./background-text.ts";
import { acpCapabilities } from "./capabilities.ts"; import { ACP_MEDIA_MAX_BYTES, readAcpMediaLinks } from "./media-links.ts";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { formatQuietLimit, lastSeenPhrase, LIMIT_WORDS, promptIdleTimeoutMs } from "./quiet-status.ts"; import { startAcpQuietWatch } from "./quiet-watch.ts"; import { offeredModels } from "./config-options.ts"; import { modelRefused, roomForReadBeside, startupRefresh } from "./startup-refresh.ts"; import { stderrFailureOf } from "./harness-failure.ts"; import { timed, turnStartClock, type TurnStartClock } from "../../perf/turn-starts.ts";
import { acpMissingSession, acpVendorMessage, retryTransient, transientEntityNotFoundBackoff } from "./rpc-error.ts"; import { busyOf } from "../../harness/probe-hold.ts"; import { sessionNewRetried } from "./busy-start.ts";
import { promptTokenUsage } from "./prompt-usage.ts";
import { deliverAcpImageSteer, turnAnswers, turnSteering } from "./steer.ts"; import { createAcpCompactSession } from "./compact.ts"; import { createAcpSessionCommandsTracker } from "./session-commands.ts";
import { pickSessionModel, SessionModelControls } from "./session-model-controls.ts";
import { readCurrentSessionModeId, readSessionModes, withSessionMode } from "./session-modes.ts";
import { probeAcpVersion } from "./version-probe.ts"; import { engineHomes } from "../../engine-homes/engine-homes.ts"; import { apiKeyAccount } from "./api-key-account.ts";

import type {
  DriverCreateInput,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  ProviderErrorCode,
  TextGenerationOptions,
  TurnImageInput,
} from "../../contracts.ts";
import { newEventId, newId, TurnNotStartedError } from "../../contracts.ts";
import { augmentedPath } from "../../env-path.ts";
import { supportsApprovalMode } from "../../../shared/approval-mode.ts";

import { appendNative } from "../native.ts";
import { acpElicitationCapability } from "./elicitation.ts";
import { AcpToolTracker } from "./tool-items.ts"; import { ownScreenMounts } from "../../mcp-tool-images.ts";
import { AcpRetryPreparation, raceAbort, runBeforeSpawn, type AcpTurnOwner } from "./retry-preparation.ts";
import type { AcpHost } from "./host.ts"; import { withSkillReads } from "../skill-reads.ts"; import { ACP_CLIENT_INFO, LiveSwitchRefused } from "./driver-hooks.ts";
import { decodeAcpConfig } from "./config-decode.ts"; import { ToolCallDetails } from "./tool-call-details.ts";
import { endTurn, trackAssistantWords, type AcpAskFinish, type AcpSession, type AcpTurn } from "./turn-state.ts"; import { createAcpTurnObserver, settleAcpTurnObserver } from "./turn-observer.ts";
import { recoveryPromptFor } from "../../resume-recovery.ts";
import { noticeFailure } from "../../chat-notices.ts";
import { armIdleClose, engineIdleMs, sessionIdlePolicy, stopIdleClose } from "../session-idle.ts";
import { startupFailureRecoverable } from "./startup-recovery.ts";
import { engineFailure, engineFailureKind, httpStatusOf } from "../engine-errors.ts";
import { acpLimitFacts, acpRuntimeFailure, acpStopFailure, acpUsageLimit } from "./failure-words.ts";
import { toolCallLoopContinued, toolCallLoopFollowUp, toolCallLoopSteerFailure, toolCallLoopStopped } from "./tool-call-loop.ts";
import { narrowsNativeTools, parseToolScope } from "../../../shared/tool-scope.ts"; import { assertToolScopeSupported, TOOL_SCOPE_SUPPORT } from "../../../shared/tool-scope-support.ts";
import { acpMcpServers } from "../turn-mcp.ts"; import { sessionBearers } from "./session-bearers.ts"; import { acpOwnMcpTransport, acpSessionMcpServers, loopbackUnproxied } from "../own-mcp-http.ts";
import { learnedToolCountLimit, mcpToolBudget, retryUnderToolLimit } from "../../tool-count-limit.ts"; import { instanceEnvNames, spawnAllowEnv } from "../../bot-box/env.ts"; import { withEngineTelemetryChoice } from "../../privacy.ts";
import { learnedTextOnlyTools, learnTextOnlyTools, TEXT_ONLY_PROMPT_NOTE } from "../../mcp-text-only.ts";

import { createAcpSessionPool } from "./session-pool.ts";
import type { AccountErrorCode, AcpConfig, AcpSupport } from "./support.ts";

export type { AccountErrorCode, AcpConfig, AcpSupport } from "./support.ts";

const ACCOUNT_ERROR_CODES: ReadonlySet<ProviderErrorCode> = new Set<AccountErrorCode>([
  "invalid_credentials", "inactive_subscription", "insufficient_funds", "quota_or_region_restriction",
]);
const isAccountError = (code: ProviderErrorCode | undefined): code is AccountErrorCode =>
  code !== undefined && ACCOUNT_ERROR_CODES.has(code);

const envOr = (key: string, fallback: number): number => Number(process.env[key] ?? fallback);
const INIT_TIMEOUT = 300_000;
const SESSION_CONFIG_TIMEOUT = 300_000;
const STEER_REQUEST_TIMEOUT_MS = 15_000;
const NEW_SESSION_TIMEOUT = 300_000;
const LOAD_SESSION_TIMEOUT = 120_000;
const ACP_STUCK_AFTER_MS = 180_000;
/** Closing a session for these leaves its process fit for other threads' sessions; any other reason retires it. */
const HEALTHY_CLOSE = new Set(["idle", "reset", "contract", "stop", "stopAll", "dispose", "approval-unconfirmed", "compact-timeout"]);
/** ACP agents may compact their history silently; re-send the full prompt after this many bare turns. */
const ACP_PROMPT_RE_ANCHOR_TURNS = 8;

export function createAcpDriver(support: AcpSupport): ProviderDriver<AcpConfig> {
  if (support.sessionScopedApproval && !support.configureSession) {
    throw new Error(`${support.displayName}: sessionScopedApproval needs configureSession to apply each turn's mode`);
  }
  const DRIVER_KIND = support.driverKind;
  const SOURCE = support.nativeSource;
  const decodeConfig = decodeAcpConfig(support.defaultCli);

  return {
    driverKind: DRIVER_KIND,
    metadata: {
      displayName: support.displayName,
      supportsMultipleInstances: true,
      access: support.access ?? "subscription", ...(support.cliVersion ? { cliVersion: support.cliVersion } : {}),
    },
    install: support.install,
    models: support.models,
    decodeConfig,
    defaultConfig: () => decodeConfig({}),

    async create(input: DriverCreateInput<AcpConfig>): Promise<ProviderInstance> {
      const { instanceId, config } = input;
      const childEnv = (activeConfig = config) => {
        const env: Record<string, string | undefined> = {
          ...process.env,
          ...input.environment,
          PATH: augmentedPath(),
        };
        const allowedCredentials = new Set(support.credentialEnv ?? []);
        // Foreign provider keys would flip billing off the CLI's login, and workspace credentials are
        // the harness's: only credentialEnv passes.
        stripCredentialEnv(env, [...PROVIDER_CREDENTIAL_ENV, ...WORKSPACE_CREDENTIAL_ENV], allowedCredentials);
        stripControlPlaneEnv(env);
        support.transformEnv?.(env, activeConfig, instanceId, input.environment);
        return withEngineTelemetryChoice(env);
      };
      const modelContext = support.modelCatalogContext;
      const catalog = acpModelCatalog({
        instanceId,
        prepare: modelContext && (() => { const env = childEnv(); return { env, context: modelContext(env) }; }),
        fixed: support.models,
        startFromSaved: Boolean(support.resolveModels) && support.resolveModelsOnCreate === false, withdrawn: support.withdrawnModels,
        resolve: support.resolveModels && ((fresh, env = childEnv()) => support.resolveModels!(env, config, instanceId, fresh, spawnAllowEnv(input.environment, env, support.credentialEnv))),
        explain: (error) => acpDiscoveryProblem(error, support.classifyError) });
      const refreshModels = (fresh?: boolean) => catalog.refresh(fresh); const targetedVariants = createTargetedModelVariantDiscovery({ resolve: support.resolveModelVariants, environment: () => childEnv(), config, instanceId, catalog, agentDefault: support.selectModel?.agentDefault });
      let startupModelRefresh: Promise<void> | null = null, startupSaved = false;
      if (support.resolveModels && support.resolveModelsOnCreate !== false) {
        startupModelRefresh = (await openStartupModelCatalog({
          instanceId,
          use: (saved) => { catalog.models = support.restoreModelCatalog?.(saved) ?? saved; startupSaved = true; },
          current: () => catalog.startupModels,
          refresh: refreshModels,
          modelConfigMtimeMs: () => support.modelConfigMtimeMs?.(childEnv()),
        }))?.pending ?? null;
      } else if (support.resolveModelsOnCreate !== false) await refreshModels();
      const startup = startupRefresh({ enabled: support.modelListStandsIn === true, room: roomForReadBeside, pending: startupModelRefresh, saved: () => startupSaved, catalog: () => catalog.models, normalize: support.normalizeSessionSelection });
      const deviceSignIn = support.deviceSignIn ? new DeviceAuthController(support.deviceSignIn, { cli: config.cli, environment: () => childEnv(), onAuthenticated: refreshModels }) : null;
      const browserSignIn = support.browserSignIn ? new AcpBrowserAuth(support.browserSignIn, { cli: config.cli, engine: DRIVER_KIND, environment: () => childEnv(), onAuthenticated: refreshModels }) : null;
      const listeners = new Set<RuntimeEventListener>();
      let disposing = false;
      const requireRunning = () => {
        if (disposing) throw new Error(`${support.displayName} is shutting down`);
      };
      const active = new Map<string, AcpTurnOwner>();
      const sessions = new Map<string, AcpSession>();
    // Retain every closing Qwen child until its tree is gone: closing drops the pool entry, not its native writer lease.
      const retiring = new Map<string, Set<ReturnType<typeof spawnCli>>>();
      // Other agents get 5 s to leave on their own after EOF, as before, then their tree is stopped; no turn waits for them,
      // dispose does.
      const leaving = new Set<ReturnType<typeof spawnCli>>();
      const retireChild = async (threadId: string, child: ReturnType<typeof spawnCli>): Promise<boolean> => {
        let children = retiring.get(threadId);
        if (!children) retiring.set(threadId, children = new Set());
        children.add(child);
        const stopped = await stopEngineTree(child, 0, 5_000);
        if (stopped) {
          children.delete(child);
          if (!children.size && retiring.get(threadId) === children) retiring.delete(threadId);
        }
        return stopped;
      };
      const sessionIdle = sessionIdlePolicy("ACP", process.env, undefined, support.coldStartCost); let manualCompaction = false;

      const backgroundEnds = new Map<string, Promise<void>>(), endBackground = (threadId: string, session: AcpSession) => support.backgroundWork && !backgroundEnds.has(threadId) && session.child.exitCode === null
        && backgroundEnds.set(threadId, support.backgroundWork.end(session, (m, p, t) => session.host.request(null, m, p, t)).then(async (ended) => { if (ended === false) await endUncancelled(threadId, session); }).finally(() => backgroundEnds.delete(threadId)));
      const closeSession = (threadId: string, why: string) => {
        const session = sessions.get(threadId);
        if (!session || session.closing) return;
        session.closing = true;
        if (session.current) for (const finish of Array.from(session.current.asks.values())) finish("cancel", "system");
        stopIdleClose(`${instanceId}\0${threadId}`, session.idleTimer);
        appendNative(threadId, { dir: "out", source: SOURCE, msg: { close: why } });
        sessions.delete(threadId);
        const { host, sessionId } = session;
        if (!HEALTHY_CLOSE.has(why)) host.draining = true;
        session.acp.close();
        if (host.links.size) {
          host.retired += 1;
          recycleWhenIdle(host);
          if (sessionId && host.initResult?.agentCapabilities?.sessionCapabilities?.close) {
            session.closeConfirmed = host.request(null, "session/close", { sessionId }, why === "cancel-timeout" ? 5_000 : 30_000).then(() => true, () => false);
          }
          return;
        }
        host.draining = true;
        // EOF is no guaranteed exit: Qwen is tracked before another turn can resume its history.
        if (support.restartOnMcpChange) void retireChild(threadId, session.child);
        else void (leaving.add(session.child), stopEngineTree(session.child, 5_000, 5_000).then((stopped) => stopped && leaving.delete(session.child)));
      };
      // A session that ignores session/cancel goes on working, and EOF on stdin does not stop it either. Only a confirmed
      // session/close or the end of its process stops it, and ending a shared process ends the other sessions' turns too.
      const endUncancelled = async (threadId: string, session: AcpSession): Promise<boolean> => {
        const { host } = session;
        closeSession(threadId, "cancel-timeout");
        if (host.links.size && await session.closeConfirmed) return true;
        for (const link of host.links) {
          const other = sessions.get(link.threadId);
          if (other?.host !== host) continue;
          const running = other.current;
          closeSession(link.threadId, "cancel-timeout");
          if (running) {
            emit({ ...base(link.threadId, running.turnId), type: "runtime.error", ...noticeFailure("chat.notice.acpRestarted", { provider: support.displayName }) });
            settle(link.threadId, other, false, "exit_before_result");
          }
        }
        if (await killCliTree(host.child)) return true;
        if (session.current) emit({ ...base(threadId, session.current.turnId), type: "runtime.error",
          ...noticeFailure("chat.notice.acpStopFailed", { provider: support.displayName }) });
        return false;
      };
      // A shared process holding closed sessions gives their memory back only by exiting: once none of its sessions has
      // run a turn for a while, it ends and each thread's next turn loads its session in a new one.
      const hostBusy = (host: AcpHost) => [...host.links].some((link) => { const held = sessions.get(link.threadId); return Boolean(held?.current || held?.compacting); });
      const recycleWhenIdle = (host: AcpHost) => {
        if (!host.retired || host.recycle || hostBusy(host)) return;
        host.recycle = setTimeout(() => {
          if (!hostBusy(host)) {
            host.draining = true;
            for (const link of host.links) closeSession(link.threadId, "recycle");
          }
          host.recycle = null;
        }, envOr("OMB_ACP_SHARED_RECYCLE_MS", 60_000)); // shared: a process several conversations used, recycled once none is left
        host.recycle.unref?.();
      };
      const armIdle = (threadId: string) => {
        const session = sessions.get(threadId);
        if (!session) return;
        if (session.idleTimer) clearTimeout(session.idleTimer);
        session.idleTimer = armIdleClose(`${instanceId}\0${threadId}`, engineIdleMs(threadId, sessionIdle), { close: () => closeSession(threadId, "idle"), threadId, policy: sessionIdle, // per-chat
          idle: () => sessions.get(threadId) === session && !session.closing && !session.current });
      };
    // Session allows the driver keeps when the agent offered no `allow_always`: exact operations per
    // thread, for the native session's life. A generic title with no input is never remembered.
      const sessionAllows = new Map<string, Set<string>>();
      /** Native sessions whose saved history the agent can no longer send (a reported `acpSessionBroken`): never resumed. */
      const brokenSessions = new Set<string>(); const bearers = sessionBearers(support.freshSessionOnBearerChange === true);

      /** Each turn's start timings, by turn id, until its turn.completed writes the line (perf/turn-starts.ts). */
      const clocks = new Map<string, TurnStartClock>();
      const finishClock = (turnId: string | undefined, outcome: string) => { const clock = turnId ? clocks.get(turnId) : undefined; if (clock) { clocks.delete(turnId!); clock.finish(outcome, Date.now()); } };
      const emit = (event: RuntimeEvent) => {
        if (event.type === "turn.completed") finishClock(event.turnId, event.stopReason ?? (event.ok ? "end_turn" : "failed"));
        for (const listener of listeners) listener(event);
      };

      const base = (threadId: string, turnId?: string) => ({
        eventId: newEventId(),
        provider: DRIVER_KIND,
        threadId,
        ...(turnId !== undefined ? { turnId } : {}),
        createdAt: new Date().toISOString(),
      });
      const sessionCommands = createAcpSessionCommandsTracker((threadId, commands, turnId) => emit({ ...base(threadId, turnId), type: "session.commands", commands }));
      const startQuietWatch = (threadId: string, session: AcpSession, current: AcpTurn) => startAcpQuietWatch({ support, session, current, stuckAfterMs: ACP_STUCK_AFTER_MS,
        notice: (message, text) => emit({ ...base(threadId, current.turnId), type: "runtime.notice", message, text }) });

      const settle = (threadId: string, session: AcpSession, ok: boolean, stopReason: string | null) => {
        const current = session.current;
        if (!current || current.state.settled) return;
        current.state.settled = true;
        current.acknowledge();
        current.stopQuietWatch?.();
        if (current.interruptTimer) clearTimeout(current.interruptTimer);
        for (const finish of Array.from(current.asks.values())) finish("cancel", "system");
        session.acp.failAll(new Error("turn settled"));
      // Detach before the final events: a listener may start the next turn synchronously.
        session.current = null; session.settledAt = Date.now();
        active.delete(threadId); if (current.state.stopped) endBackground(threadId, session);
        const end = endTurn(current, ok, stopReason, support.displayName, support.signInLost && (() => support.signInLost!(session.env)));
        const unsent = !current.state.promptSent ? { unsent: true as const } : {}; settleAcpTurnObserver(current.observer, end);
        if (end.error) emit({ ...base(threadId, current.turnId), type: "runtime.error", ...end.error, ...unsent });
        emit({ ...base(threadId, current.turnId), type: "turn.completed", ok: end.ok, stopReason: end.stopReason, cost: null, ...(!end.ok ? unsent : {}) });
        if (session.child.exitCode === null && !session.closing && !session.dead) {
          armIdle(threadId);
          recycleWhenIdle(session.host);
        } else if (session.dead && sessions.get(threadId) === session) {
          sessions.delete(threadId); sessionCommands.clear(threadId, current.turnId);
        }
      };

      const { openSession, sharedHost, drainHosts, signIn } = createAcpSessionPool({
        support, input, sessions, active, clocks, sessionAllows, sessionCommands, emit, base, endBackground, settle,
        noteManualCompaction: () => { manualCompaction = true; },
      });

      const sendTurn = async (turn: SendTurnInput, retry?: AcpRetryPreparation, freshHost = false) => {
        const retryOf = retry?.turnId, requireAvailable = () => { requireRunning(); retry?.check(); };
        requireAvailable();
        // A saved list that offers this turn's model stands in while the startup read runs (startup-refresh.ts).
        const standIn = startup.standsIn(turn), startedAt = Date.now();
        if (startupModelRefresh && !standIn) { await startupRefreshNow(startupModelRefresh); requireAvailable(); }
        const modelsWaitedMs = Date.now() - startedAt;
        await backgroundEnds.get(turn.threadId); requireAvailable();
        const parsedScope = parseToolScope(turn.toolScope);
        if (!parsedScope.ok) throw new Error(parsedScope.error);
        turn = { ...turn, toolScope: parsedScope.scope }; if (TOOL_SCOPE_SUPPORT[DRIVER_KIND as keyof typeof TOOL_SCOPE_SUPPORT] === "none") assertToolScopeSupported(DRIVER_KIND, turn.toolScope);
        if (narrowsNativeTools(turn.toolScope) && !support.toolScopeSessionParams) {
          throw new Error(`${support.displayName}: native tool selection is not supported by this engine. Keep native:* in the selection or choose a supported engine.`);
        }
        const { threadId } = turn;
        if (active.has(threadId) && active.get(threadId) !== retry) throw new Error("a turn is already running on this thread");
        const turnConfig = turn.approvalMode === undefined
          ? config
          : { ...config, fullAuto: turn.approvalMode === "full" && supportsApprovalMode(DRIVER_KIND, "full") };
        const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
        if (controlsHost && (turnConfig.fullAuto || support.localComputerFullAccessOnly) && turn.approvalMode !== "full") {
          throw new Error("local computer control requires interactive provider approvals");
        }
        const turnId = retryOf ?? newId();
        const clock = (retryOf !== undefined ? clocks.get(turnId) : undefined) ?? turnStartClock(DRIVER_KIND, startedAt);
        if (clocks.has(turnId)) clock.retried(); else clocks.set(turnId, clock);
        clock.waited("models", modelsWaitedMs);
        const cwd = turn.cwd ?? turnConfig.workspace ?? homedir();
        const env = childEnv(turnConfig);
        if (
          support.requireAuthenticationBeforeSpawn
          && !skipSubscriptionAuthForLocalInject(turn.model)
        ) {
          const authenticated = await support.isAuthenticated(env, turnConfig, instanceId, instanceEnvNames(input.environment, env));
          requireAvailable();
          if (!authenticated) {
            if (retry) { retry.fail(support.loginNote, "auth_required", { setup: true, unsent: true }); return { turnId }; }
            emit({ ...base(threadId, turnId), type: "turn.started" });
            emit({ ...base(threadId, turnId), type: "runtime.error", message: support.loginNote, setup: true, unsent: true });
            emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "auth_required", cost: null, unsent: true });
            return { turnId };
          }
        }
        const resolvedModel = support.resolveTurnModel?.(turn.model, env, catalog.models);
        const toolLimitKey = JSON.stringify([instanceId, resolvedModel ?? null]);
        const textOnlyModel = learnedTextOnlyTools(toolLimitKey);
        const ownMcp = textOnlyModel ? "stdio" as const : acpOwnMcpTransport(support), mcpServers = acpMcpServers(turn, { http: loopbackUnproxied(env, ownMcp !== "stdio") && ownMcp === "http", engine: support.driverKind,
          toolBudget: mcpToolBudget(learnedToolCountLimit(toolLimitKey), support.engineTools ?? 32), ...(textOnlyModel ? { textOnlyTools: true } : {}) });
        support.applyTurnEnv?.(env, {
          model: resolvedModel, requestedModel: turn.model, fullAuto: turnConfig.fullAuto === true, botId: turn.botId, cwd, toolScope: turn.toolScope,
          threadId, mcpServers, ...(turn.noEngineImages ? { noEngineImages: true } : {}),
        });
        let cliTurn =
          resolvedModel !== undefined && resolvedModel !== turn.model
            ? { ...turn, model: resolvedModel }
            : turn;
        let launch: { command: string; args?: string[]; ephemeralArgs?: (signal?: AbortSignal) => Promise<string[]>; env?: Record<string, string | undefined>; ro?: readonly string[]; rw?: readonly string[] };
        try {
          launch = withSkillReads(support.resolveCommand
            ? await support.resolveCommand(env, turnConfig, instanceId, turn)
            : { command: turnConfig.cli }, turn.skillReadRoots);
        } catch (error) {
          requireAvailable();
          if (retry) { retry.fail(error, "setup_required", { setup: true, unsent: true }); return { turnId }; }
          emit({ ...base(threadId, turnId), type: "turn.started" });
          emit({ ...base(threadId, turnId), type: "runtime.error", message: error instanceof Error ? error.message : String(error), setup: true, unsent: true });
          emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "setup_required", cost: null, unsent: true });
          return { turnId };
        }

        requireAvailable();
        const spawnArgs = support.spawnArgs(turnConfig, cliTurn);
        const spawnEnv = launch.env ?? env;
      // The child env is part of the spawn contract, hashed so secrets never sit in the key.
        const envFingerprint = createHash("sha256").update(JSON.stringify(spawnEnv)).digest("hex").slice(0, 16);
        const inheritedScopeFingerprint = narrowsNativeTools(turn.toolScope) && support.toolScopeCacheKey
          ? createHash("sha256").update(support.toolScopeCacheKey({ config: turnConfig, env, cwd })).digest("hex") : null;
        const processContract = [launch.command, launch.args ?? [], support.spawnContractArgs?.(turnConfig, cliTurn) ?? spawnArgs,
          support.sessionScopedApproval ? null : turnConfig.fullAuto === true, envFingerprint,
          support.spawnFingerprint?.(spawnEnv, turnConfig) ?? null, launch.ro ?? [], launch.rw ?? [], boxAudienceKey(cwd)];
        const contractKey = JSON.stringify([...processContract, cwd, turn.toolScope ?? null, inheritedScopeFingerprint]);
        const launchModel = support.sessionModelEnv && cliTurn.model && /^[\w.:/-]{1,200}$/u.test(cliTurn.model)
          && catalog.accountModels?.has(cliTurn.model) && !standIn ? cliTurn.model : undefined;
        const launchEnv = support.sessionModelEnv && launchModel
          ? { ...spawnEnv, [support.sessionModelEnv]: launchModel }
          : spawnEnv;
        let launchedThisTurn = false, ownProcess = false; // ownProcess: this turn started the process, not only a session in one that already ran
        // The folder and the tool selection ride session/new, so threads differing only there can share a process (in the bot box, only one bot's); never two audiences of a Team Cloud, whose engine homes differ.
        const hostKey = support.shareProcess && inheritedScopeFingerprint === null ? JSON.stringify([...processContract, launchModel ?? null, engineHomes.scope(), sharedBoxScope(cwd)]) : null;
        const launchSession = (extra: string[] = []) => {
          const opened = openSession(threadId, launch, [...(launch.args ?? []), ...extra, ...spawnArgs], launchEnv, cwd, contractKey, hostKey, freshHost);
          opened.launchModel = launchModel; opened.effort = cliTurn.effort;
          launchedThisTurn = true; ownProcess = opened.host.opened === 1; if (ownProcess) clock.spawned(Date.now());
          return opened;
        };
        const sessionKey = JSON.stringify([mcpServers, turn.toolScope ?? null, inheritedScopeFingerprint]);

        if (turn.sessionReset) {
          closeSession(threadId, "reset");
          sessionAllows.delete(threadId); sessionCommands.clear(threadId, turnId, { force: true });
        }
        const pooled = sessions.get(threadId);
        let session: AcpSession;
        if (pooled && !pooled.dead && !pooled.closing && pooled.contractKey === contractKey && !stderrFailureOf(pooled.host)
            && (!support.restartOnMcpChange || pooled.sessionKey === liveSessionKey(sessionKey, sessionSystem(support, pooled.initResult, instanceId, turn)))) {
          stopIdleClose(`${instanceId}\0${threadId}`, pooled.idleTimer); // busy again: no longer idle
          pooled.idleTimer = null;
          session = pooled;
        } else {
          if (pooled) {
            if (pooled.dead) sessions.delete(threadId); else closeSession(threadId, "contract");
            sessionCommands.clear(threadId, turnId);
          }
          const joining = freshHost ? null : sharedHost(hostKey, threadId, cwd);
          const admittingAt = Date.now();
          await turn.engineAdmission?.(joining ? "session" : "process", joining?.child.pid);
          clock.waited("room", Date.now() - admittingAt); const extra = joining || !launch.ephemeralArgs ? [] : await runBeforeSpawn(active, threadId, turnId, retry, launch.ephemeralArgs, () => { throw new TurnNotStartedError(turnId, "turn stopped"); }).catch((error) => { if (retryOf === undefined) finishClock(turnId, "not-started"); throw error; });
          requireAvailable();
          if (active.has(threadId) && active.get(threadId) !== retry) throw new Error("a turn is already running on this thread");
          session = launchSession(extra);
          sessions.set(threadId, session);
        }
      // `session` rebinds when the establishment retry respawns the child: never capture its connection.
        const request = (
          method: string,
          params: unknown,
          timeoutMs?: number,
          receive?: (result: any) => void,
          idleMs?: number,
          idleMessage?: string | (() => string),
        ): Promise<any> =>
          timed(clock, method, signIn.refused(session.host) ?? session.acp.request(method, params, timeoutMs, receive, idleMs, idleMessage));

        const state: AcpTurn["state"] = { settled: false, promptSent: false, text: "", textMessageId: null, producedItem: false, repliedText: false, startupActivity: false, stopped: false, toolsSinceShown: false, thoughtSinceTool: false, usagePeak: null, usageLast: null, usageCompacted: false, failedChunk: null, cancelling: false };
        let acknowledge = () => {};
        let rejectStartup = (_error: TurnNotStartedError) => {};
        const startupAck = turn.startupRecovery ? new Promise<{ turnId: string }>((resolve, reject) => {
          acknowledge = () => resolve({ turnId });
          rejectStartup = reject;
        }) : null;
        const asks = new Map<string, AcpAskFinish>();
        let reportedModel = turn.model; const stopAbort = new AbortController();
        let variant = turn.variant;
        let staleProcess = false, modelsMissing = false; // modelsMissing: the session listed no models, as Antigravity can just after a cold start
      // Still set if configuring throws: the pooled session may keep an earlier turn's looser mode.
        let approvalUnconfirmed = false, expectedModeId: string | undefined;
        const modelControls = new SessionModelControls({
          selection: support.selectModel, variants: support.modelVariants === true, displayName: support.displayName,
          model: () => cliTurn.model, reportedModel: () => reportedModel,
          state: () => session.sessionConfigResult, store: (result) => { session.sessionConfigResult = result; },
          report: (model, variants) => emit({ ...base(threadId, turnId), type: "session.model-variants", model, variants }),
        });
        const receiveModelVariants = (result: any, replace = false) => { if (replace) session.appliedConfig.clear(); modelControls.receive(result, replace); };
        const requestedVariantOption = () => modelControls.variant(variant);

        const flushAssistantText = () => {
          const raw = state.text;
          state.text = "";
          const text = stripLeakedSystemHarnessMessages(raw);
          if (!text.trim()) return;
          trackAssistantWords(state);
          emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
        };
        const isRevoked = () => state.stopped || state.settled || session.closing;
        const current: AcpTurn = {
          turnId,
          turn: cliTurn,
          turnConfig,
          controlsHost,
          state,
          acknowledge,
          asks,
          runningTools: new Set(),
          unkeyedToolIds: [],
          endedToolIds: new Set(), ownScreenToolIds: new Set(), ownScreen: ownScreenMounts(mcpServers.map((server) => server.name)), toolDetails: new ToolCallDetails(), toolItems: new AcpToolTracker(process.platform === "linux" || process.platform === "darwin"),
          interruptTimer: null, stopQuietWatch: null,
          observer: createAcpTurnObserver(support.turnObserver, { instanceId, env, turn: cliTurn, sessionId: () => session.sessionId, emit: (event) => emit({ ...base(threadId, turnId), ...event }) }),
          flushAssistantText,
          revoked: isRevoked,
          receiveModelVariants,
          steering: support.steer && turnSteering(support.steer, {
            open: () => state.promptSent && !isRevoked(),
            commands: () => session.commands,
            initializeResult: () => session.initResult, env,
            prompt: (text, images) => request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text }, ...(images ?? [])] }, undefined, undefined, promptIdleTimeoutMs()),
            extension: (method, text, images) => request(method, { sessionId: session.sessionId, prompt: [{ type: "text", text }, ...(images ?? [])] }, STEER_REQUEST_TIMEOUT_MS),
          }),
        };

        const drainAsks = () => {
          for (const finish of Array.from(current.asks.values())) finish("cancel", "system");
        };
        const interrupt = () => {
          state.stopped = true; stopAbort.abort();
          drainAsks();
          if (session.sessionId) {
            session.acp.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: session.sessionId, ...(support.cancelMeta ? { _meta: support.cancelMeta } : {}) } });
            if (current.interruptTimer) clearTimeout(current.interruptTimer);
            current.interruptTimer = setTimeout(() => {
              state.cancelling = true;
              void endUncancelled(threadId, session).then((ended) => settle(threadId, session, ended, ended ? "cancelled" : "stop_failed"));
            }, 5_000);
            current.interruptTimer.unref?.();
          } else {
            closeSession(threadId, "stop");
          }
        };
        const owner: AcpTurnOwner = {
          stop: () => { state.stopped = true; stopAbort.abort(); drainAsks(); closeSession(threadId, "stop"); },
          interrupt,
          stopped: isRevoked,
          turnId,
          asks,
        };
        if (retry) retry.take(owner); else active.set(threadId, owner);
        if (retryOf === undefined) emit({ ...base(threadId, turnId), type: "turn.started" });
        session.current = current;
        const retryTurn = (next: SendTurnInput, ready?: Promise<void>, close?: string, cancelReady?: () => void, nextFreshHost = false) => {
          acknowledge(); state.settled = true; session.current = null; current.stopQuietWatch?.(); settleAcpTurnObserver(current.observer, { ok: false, stopReason: "retry" });
          if (current.interruptTimer) clearTimeout(current.interruptTimer);
          const preparing = new AcpRetryPreparation(active, threadId, turnId,
            () => { cancelReady?.(); if (sessions.get(threadId) === session) closeSession(threadId, "retry-preparation"); },
            ({ message, setup, unsent, ...end }) => {
              const flags = { ...(setup ? { setup } : {}), ...(unsent ? { unsent } : {}) };
              if (message !== undefined) emit({ ...base(threadId, turnId), type: "runtime.error", message, ...flags });
              emit({ ...base(threadId, turnId), type: "turn.completed", ...end, ...flags, cost: null });
            });
          if (close) {
            if (close === "stale-models" || close === "models-missing") drainHosts(session.host.key);
            closeSession(threadId, close);
          }
          return preparing.run(async () => { await ready; preparing.check(); return sendTurn(next, preparing, nextFreshHost); });
        };

        (async () => {
          let pendingSplitReceipt: PendingPromptSplitReceipt | null = null; let continuationSplitKey: string | null = null;
          try {
            const handshake = async (): Promise<boolean> => {
              for (const child of retiring.get(threadId) ?? []) {
                const stopped = await retireChild(threadId, child);
                if (state.settled || session.closing) throw new Error("session closed");
                if (!stopped) {
                  closeSession(threadId, "replace-failed");
                  throw new Error(`${support.displayName} could not close its previous tool session. Try again.`);
                }
              }
              if (state.settled || session.closing) throw new Error("session closed");
              if (!session.initResult) {
                session.initResult = await session.host.once("initialize", () => request(
                  "initialize",
                  {
                    protocolVersion: 1, ...(support.initializeMeta ? { _meta: support.initializeMeta } : {}),
                    clientInfo: ACP_CLIENT_INFO,
                    clientCapabilities: {
                      fs: acpClientFileCapabilities(support.clientFileSystem), terminal: false,
                      ...acpElicitationCapability(support.elicitation),
                      ...(support.clientCapabilitiesMeta ? { _meta: support.clientCapabilitiesMeta } : {}),
                    },
                  },
                  INIT_TIMEOUT,
                ));
              }
              if (!skipSubscriptionAuthForLocalInject(turn.model) && !session.authenticated && !support.skipsAuthenticate?.(instanceId)) {
                const methods = Array.isArray(session.initResult?.authMethods) ? session.initResult.authMethods : [];
                const methodId = support.pickAuthMethod(methods, spawnEnv), skip = methodId && support.skipAuthenticateWhenAuthenticated === true && await support.isAuthenticated(spawnEnv, turnConfig, instanceId, instanceEnvNames(input.environment, spawnEnv));
                if (skip) session.authenticated = true;
                else if (methodId) {
                  const meta = support.authMeta?.(spawnEnv, instanceId);
                  try {
                    await session.host.once("authenticate", () => retryTransient(request, "authenticate", { methodId, ...(meta ? { _meta: meta } : {}) }, INIT_TIMEOUT));
                    session.authenticated = true;
                  } catch (error) {
                    const failed = signIn.authenticateFailed(error, support.authFailure); if (failed) throw failed;
                  }
                } else if (support.authFailure === "fail") {
                  throw new Error(support.loginNote);
                }
              }
              const images = turn.images ?? [];
              const accepts = session.initResult?.agentCapabilities?.promptCapabilities?.image === true ||
                support.acceptsUnadvertisedImages?.(session.initResult) === true;
              const replayOnly = support.allowReplayImageFallback && images.every(image => image.source === "replay");
              if (images.length && support.images === true && !accepts && !replayOnly) {
                throw new Error(
                  `${support.displayName} is configured for image attachments, but this installed runtime does not advertise ACP image input. Update the ${support.displayName} CLI or send the message without an image.`,
                );
              }
              return accepts;
            };
            let runtimeAcceptsImages = await handshake();
            let init = session.initResult;
            const heldSystem = () => sessionSystem(support, init, instanceId, turn);

            await backgroundEnds.get(threadId); const cursor = turn.sessionReset ? null : support.backgroundWork ? support.backgroundWork.resumeCursor(turn.resumeCursor, session.sessionId, session) : typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
            let promptTurn = turn; if (toolCallLoopContinued(turn)) promptTurn = { ...turn, system: undefined, systemStable: undefined, systemVolatile: undefined };
            let rebuiltFromReplay = false; const staleBearer = bearers.changed(threadId, cursor, mcpServers);
            for (;;) {
              const liveSessionId = session.sessionId;
              if (liveSessionId !== null && session.sessionKey === liveSessionKey(sessionKey, heldSystem()) && (cursor === null || cursor === liveSessionId)) {
                break;
              }
              const selectionParams = narrowsNativeTools(turn.toolScope)
                ? support.toolScopeSessionParams!(turn, init, mcpServers.length > 0, { config: turnConfig, env, cwd }) : {};
              const sessionMcp = support.mcpServersFromLaunch ? [] : acpSessionMcpServers(mcpServers, ownMcp, init, support.takesUnadvertisedHttpMcp, support.sessionToolBudget, { botId: turn.botId, selection: JSON.stringify(turn.toolScope), lazy: support.lazyMcpServers?.(init) });
              let loaded = false;
              if (cursor && !brokenSessions.has(cursor) && !staleBearer && (!support.closeBeforeLiveLoad || liveSessionId !== cursor || await request("session/close", { sessionId: cursor }, 30_000).then(() => { session.sessionId = session.sessionKey = null; return true; }, () => false))) {
                try {
                  await loadUntilReplayQuiet({
                    link: session.acp, sessionId: cursor, quietMs: support.loadReplayQuietMs?.(turn), replayed: () => session.sessionConfigResult ?? {},
                    send: (receive) => restoreAcpSession(support, init, (method) => request(method,
                      { sessionId: cursor, cwd, mcpServers: sessionMcp, ...selectionParams, ...support.sessionSetupParams?.(init, heldSystem(), sessionMcp) },
                      support.sessionSetupTimeoutMs ?? LOAD_SESSION_TIMEOUT, receive)),
                    receive: (result) => {
                      if (result) {
                        loaded = true;
                        session.sessionId = cursor;
                        session.sessionKey = liveSessionKey(sessionKey, heldSystem());
                        receiveModelVariants(result, true);
                      }
                    },
                  });
                } catch (error) {
                  const classification = support.classifyError?.(error);
                  const missingSession = acpMissingSession(error, cursor);
                  const liveReloadRefused = liveSessionId === cursor && !support.closeBeforeLiveLoad
                    && (error as any)?.code === -32000 && /\balready active\b/i.test(acpVendorMessage(error) ?? "");
                  if (classification === "invalid_credentials" || classification === "inactive_subscription"
                      || (!missingSession && ((error as any)?.code === -32602 || (support.strictResumeErrors && !liveReloadRefused)))) throw error;
                }
              }
              if (loaded) break;
              if (cursor && liveSessionId === cursor) {
                session.current = null;
                closeSession(threadId, "reestablish");
                try { if (state.settled || state.stopped) throw new Error("turn stopped"); const reArgs = launch.ephemeralArgs ? await raceAbort(launch.ephemeralArgs, stopAbort.signal) : []; if (state.settled || state.stopped) throw new Error("turn stopped"); session = launchSession(reArgs); } catch (error) { session.current = current; throw error; }
                sessions.set(threadId, session);
                session.current = current;
                runtimeAcceptsImages = await handshake();
                init = session.initResult;
                continue;
              }
              sessionAllows.delete(threadId); sessionCommands.clear(threadId, turnId, { session });
              if (cursor) {
                if (toolCallLoopContinued(turn) || !turn.recoveryText?.trim()) throw new Error(toolCallLoopContinued(turn) ? `${support.displayName} session could not be resumed, so the stopped turn was not continued` : `${support.displayName} session could not be resumed and the turn carries no recovery text to rebuild from`);
                const recovery = recoveryPromptFor({
                  recoveryText: turn.recoveryText,
                  currentText: turn.text,
                  failure: "before-accept",
                });
                promptTurn = { ...turn, text: recovery.text };
                rebuiltFromReplay = recovery.replayed;
              }
              await sessionNewRetried(() => request("session/new", { cwd, mcpServers: sessionMcp, ...selectionParams, ...support.sessionSetupParams?.(init, heldSystem(), sessionMcp) }, support.sessionSetupTimeoutMs ?? NEW_SESSION_TIMEOUT, (result) => {
                session.sessionId = typeof result?.sessionId === "string" ? result.sessionId : null;
                session.sessionKey = liveSessionKey(sessionKey, heldSystem());
                receiveModelVariants(result, true);
              }), () => session.child.exitCode === null && !session.closing && !session.dead, undefined, threadId); // a busy machine: once more, then plain words
              break;
            }
            const sessionId = session.sessionId;
            if (sessionId === null) throw new Error("session/new returned no sessionId"); bearers.opened(threadId, sessionId, mcpServers);
            let selectedModel: string | null = null;
            let sessionStarted = false;
            const emitSessionStarted = () => {
              if (sessionStarted) return;
              sessionStarted = true;
              emit({
                ...base(threadId, turnId),
                type: "session.started",
                sessionId,
                model: selectedModel ?? init?._meta?.modelState?.currentModelId ?? cliTurn.model ?? null,
                ...(rebuiltFromReplay ? { rebuilt: true } : {}),
              });
            };

            try {
              if (support.selectModel) {
                selectedModel = modelControls.modelOf(session.sessionConfigResult);
                // Committed before the setter runs: a failed switch still reports the session and respawns a stale process.
                const pick = pickSessionModel(support, {
                  configId: support.selectModel.configId, session, requested: turn, turn: cliTurn, variant, reportedModel,
                  catalog: catalog.models, ownProcess,
                });
                if (pick.accountModels) catalog.accountModels = pick.accountModels;
                staleProcess = pick.staleProcess; modelsMissing = !offeredModels(session.sessionConfigResult, support.selectModel.configId).length;
                if (pick.notice) emit({ ...base(threadId, turnId), type: "runtime.notice", message: pick.notice, text: pick.noticeText });
                ({ turn: cliTurn, variant, reportedModel } = pick);
                current.turn = cliTurn;
                selectedModel = await modelControls.select((m, p, t, r) => (session.appliedConfig.clear(), request(m, p, t, r)), sessionId, INIT_TIMEOUT);
              }

              if (support.configureSession) {
                approvalUnconfirmed = support.sessionScopedApproval === true;
                await support.configureSession({
                  request: async (method, params, timeoutMs) => {
                    const modeVersion = session.modeVersion;
                    const result = await request(method, params, timeoutMs ?? SESSION_CONFIG_TIMEOUT).catch((error) => { session.appliedConfig.clear(); throw error; });
                    if (method === "session/set_model" && params && typeof params === "object" && "modelId" in params && typeof params.modelId === "string") session.sessionConfigResult = { ...session.sessionConfigResult, models: { ...session.sessionConfigResult?.models, currentModelId: params.modelId } };
                    if (method === "session/set_mode" && params && typeof params === "object" && "modeId" in params && session.modeVersion === modeVersion) session.sessionConfigResult = { ...withSessionMode(session.sessionConfigResult, params.modeId), notifiedModeId: undefined };
                    if (method === "session/set_config_option" && Array.isArray(result?.configOptions)) session.sessionConfigResult = { ...session.sessionConfigResult, configOptions: result.configOptions, ...(session.modeVersion === modeVersion ? { notifiedModeId: undefined } : {}) };
                    return result;
                  },
                  sessionId, instanceId, child: session.child, signal: stopAbort.signal,
                  env: spawnEnv,
                  config: turnConfig,
                  turn: cliTurn,
                  sessionModels: Array.isArray(session.sessionConfigResult?.models?.availableModels) ? session.sessionConfigResult.models.availableModels : [],
                  currentModelId: session.sessionConfigResult?.models?.currentModelId, currentEffort: session.effort, effortApplied: (effort) => { session.effort = effort; }, applied: session.appliedConfig,
                  configOptions: Array.isArray(session.sessionConfigResult?.configOptions) ? session.sessionConfigResult.configOptions : [],
                  sessionModes: readSessionModes(session.sessionConfigResult) ?? undefined,
                  currentModeId: readCurrentSessionModeId(session.sessionConfigResult),
                  expectMode: (modeId) => { expectedModeId = modeId; },
                  notice: (message) => {
                    if (session.fallbackNotice === message) return;
                    session.fallbackNotice = message;
                    emit({ ...base(threadId, turnId), type: "runtime.notice", message });
                  },
                });
                approvalUnconfirmed = false; if (session.sessionConfigResult?.notifiedModeId && Array.isArray(session.sessionConfigResult?.configOptions) && !session.sessionConfigResult.configOptions.some((o: any) => (o?.id === "mode" || o?.category === "mode") && o?.currentValue === session.sessionConfigResult.notifiedModeId)) session.appliedConfig.clear();
                // initialize's currentModelId is the CLI default, not this turn's model.
                if (!selectedModel && cliTurn.model) selectedModel = cliTurn.model;
              }
              const option = variant === undefined ? null : requestedVariantOption();
              if (option && variant !== undefined && !session.appliedConfig.holds(option.configId, variant, option.currentValue)) {
                await request("session/set_config_option", { sessionId, configId: option.configId, value: variant }, SESSION_CONFIG_TIMEOUT, receiveModelVariants)
                  .catch((error) => { session.appliedConfig.clear(); throw error; });
                if (requestedVariantOption().currentValue !== variant) throw (session.appliedConfig.clear(), new Error(`${support.displayName} did not apply variant ${variant}`));
                session.appliedConfig.accepted(option.configId, variant);
              }
            } catch (error) {
              // session.started is the only place the resume cursor is recorded.
              emitSessionStarted();
              if (error instanceof LiveSwitchRefused && !launchedThisTurn && retryOf === undefined && !state.stopped && !session.closing) {
                return void retryTurn({ ...turn, startupRecovery: undefined, sessionReset: undefined, resumeCursor: sessionId }, undefined, "contract");
              }
              throw error;
            }
            emitSessionStarted();
            if (!runtimeAcceptsImages && support.allowReplayImageFallback && turn.images?.length) {
              promptTurn = withoutReplayImages(promptTurn);
            }
            const { input: promptInput, note: contextNote, split } = turnPrompt(DRIVER_KIND, { threadId, sessionId }, toolCallLoopContinued(turn) ? promptTurn : turn, promptTurn, heldSystem(), ACP_PROMPT_RE_ANCHOR_TURNS);
            if (split) { state.usagePeak = split.previous?.peakUsed ?? split.previous?.lastUsed ?? null; pendingSplitReceipt = split; }
            else if (toolCallLoopContinued(turn)) continuationSplitKey = JSON.stringify([threadId, sessionId]); // the continuation sends no system notes, but a compaction during it still makes the stored receipt stale
            const text = support.buildPromptText
              ? support.buildPromptText(promptInput)
              : promptInput.system
                ? `${promptInput.system}\n\n${promptInput.text}`
                : promptInput.text;
            const imageBlocks = support.images === true && runtimeAcceptsImages
              ? await readAcpImageBlocks(turn.images ?? [])
              : []; const media = await readAcpMediaLinks(support.mediaLinks === true && !turn.guestConfined ? turn.text : "", imageBlocks.reduce((sum, block) => sum + Math.floor(block.data.length * 3 / 4), 0), ACP_MEDIA_MAX_BYTES, cwd);
            if (support.modelVariants && !modelControls.confirms(cliTurn.model)) {
              throw new Error(`${support.displayName} changed model before the prompt`);
            }
            if (variant !== undefined && requestedVariantOption().currentValue !== variant) {
              throw new Error(`${support.displayName} changed variant before the prompt`);
            } const promptOutcome = await support.promptOutcome?.(instanceId, sessionId, selectedModel ?? modelControls.modelOf(session.sessionConfigResult) ?? cliTurn.model ?? undefined), promptTokens = await support.promptTokens?.(session.env, sessionId);
            if (state.settled || state.stopped || session.closing) throw new Error("turn stopped");
            if (session.dead) return;
            if (expectedModeId !== undefined && readCurrentSessionModeId(session.sessionConfigResult) !== expectedModeId) {
              session.appliedConfig.clear();
              throw new Error(`${support.displayName} changed mode before the prompt`);
            }
            modelControls.reportRetainedVariants();
            state.promptSent = true; clock.promptSent(Date.now());
            if (!support.promptUnreachedModel) acknowledge();
            const promptIdleMs = promptIdleTimeoutMs();
            const quiet = startQuietWatch(threadId, session, current);
            const result = await request(
              "session/prompt",
              { sessionId, prompt: [{ type: "text", text: text + media.note }, ...imageBlocks, ...media.blocks, ...(contextNote ? [{ type: "text", text: contextNote }] : []), ...(textOnlyModel ? [{ type: "text", text: TEXT_ONLY_PROMPT_NOTE }] : []), ...(support.promptNote ? [{ type: "text", text: support.promptNote }] : [])] },
              undefined,
              undefined,
              promptIdleMs,
              () => {
                const last = quiet.lastState();
                return `${support.displayName} sent nothing for ${formatQuietLimit(promptIdleMs)} with no tool running, so the turn was stopped as stuck` +
                  `${last ? ` (last seen: ${lastSeenPhrase(last, support.quietConnection)})` : ""}. Send the message again to retry.`;
              },
              );
            const harnessFailed = stderrFailureOf(session.host); if (harnessFailed) throw harnessFailed;
            const steersOut = current.steering?.promptAnswered();
            if (steersOut && !state.stopped) { current.flushAssistantText(); await steersOut; }
            const failure = state.failedChunk?.failure;
            persistPromptSplitReceipt({ driverKind: DRIVER_KIND, threadId, source: SOURCE, failure, pendingSplitReceipt, continuationSplitKey, usage: { compacted: state.usageCompacted, last: state.usageLast, peak: state.usagePeak } });
            const answers = turnAnswers(support.steer, result, current.steering?.replies);
            if (current.steering?.failure !== undefined && !state.stopped) throw current.steering.failure;
            const runOf = (answer: unknown) => support.steer && "run" in support.steer ? support.steer.run?.(answer) : undefined;
            for (const [index, answer] of answers.entries()) {
              const run = runOf(answer);
              if (run !== undefined && answers.slice(index + 1).some((later) => runOf(later) === run)) continue;
              const tokens = promptTokenUsage(answer);
              if (tokens) emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", ...tokens });
            }
            // Recorded tokens land last before the turn settles: a later context-only usage_update would zero them.
            const final = answers.at(-1), reason = final?.stopReason, reported = await promptOutcome?.(final), recorded = promptTokens ? await readPromptTokens(promptTokens, final, threadId, SOURCE) : null;
            if (recorded && !state.settled) emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", ...recorded, ...(state.usageLast === null ? {} : { contextTokens: undefined }) });
            if (reported) throw reported;
            if (failure && reason === "end_turn") { flushAssistantText(); throw new Error(failure); }
            if (reason === "end_turn") settle(threadId, session, true, null);
            else if (reason === "cancelled" || state.stopped) settle(threadId, session, true, "cancelled");
            else {
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                ...acpStopFailure(final, support.displayName),
              });
              settle(threadId, session, false, reason ?? "failed");
            }
          } catch (raw) { let e = signIn.asked(raw) ?? support.reportedFailure?.(raw) ?? raw;
            if (pendingSplitReceipt && state.promptSent && state.usageCompacted) deletePromptSplitReceipt(DRIVER_KIND, pendingSplitReceipt.key); if (continuationSplitKey && state.promptSent && state.usageCompacted) deletePromptSplitReceipt(DRIVER_KIND, continuationSplitKey);
            if (!state.settled && !state.cancelling) {
              let loopStop = toolCallLoopStopped(e);
              if (loopStop && !state.stopped && session.sessionId && session.child.exitCode === null && !session.closing) { const steerFailure = await toolCallLoopSteerFailure(current.steering, () => asks.size > 0); if (state.settled || session.current !== current) return; if (steerFailure !== undefined && !state.stopped) { e = steerFailure; loopStop = toolCallLoopStopped(e); } else if (!state.stopped && !toolCallLoopContinued(turn) && !asks.size) { flushAssistantText(); return void retryTurn(toolCallLoopFollowUp(turn, session.sessionId)); } }
              const untouched = retryOf === undefined && !state.producedItem && !state.text && !current.runningTools.size && !asks.size && !state.stopped && !session.closing;
              if (untouched && (standIn || modelsMissing || staleProcess) && !state.promptSent && modelRefused(e)) { // a stale saved list: read it, then once more; a process older than the list, or a cold one that listed no models: respawn once
                return void retryTurn({ ...turn, startupRecovery: undefined }, standIn ? startup.done() : undefined, modelsMissing && !standIn ? "models-missing" : "stale-models", undefined, true);
              }
              if (untouched && retryUnderToolLimit(e, { key: toolLimitKey, model: resolvedModel, engine: DRIVER_KIND,
                retry: () => retryTurn({ ...turn, startupRecovery: undefined, sessionReset: undefined, resumeCursor: session.sessionId ?? turn.resumeCursor }),
                failed: () => {} })) return;
              const message = e instanceof Error ? e.message : String(e);
              // A text-only model's image refusal poisons its session (the image is in its history) and teaches the model's key (mcp-text-only.ts).
              if (engineFailureKind(message) === "image_content") { learnTextOnlyTools(toolLimitKey); for (const id of [session.sessionId, turn.resumeCursor]) if (typeof id === "string" && id) brokenSessions.add(id); }
              const code = support.classifyError?.(e) ?? (engineFailureKind(message) === "credits" ? "insufficient_funds" : undefined);
              const needsAuth = code === "invalid_credentials" || code === "inactive_subscription"
                || code === "insufficient_funds" || message === support.loginNote;
              const accountError = isAccountError(code);
              const transientBackoff = state.promptSent && untouched && !state.startupActivity && !current.steering?.steered && !needsAuth && !accountError ? transientEntityNotFoundBackoff(e, message) : null;
              if (transientBackoff) return void retryTurn({ ...turn, startupRecovery: undefined, sessionReset: undefined, resumeCursor: turn.sessionReset ? undefined : turn.resumeCursor }, transientBackoff.promise.then(() => undefined), "rpc-failure", transientBackoff.cancel);
              if (turn.startupRecovery && startupFailureRecoverable(e, message, code, { approvalUnconfirmed, promptSent: state.promptSent, promptUnreachedModel: support.promptUnreachedModel?.(e) === true })
                  && !needsAuth && !accountError && !state.startupActivity && !state.producedItem && !state.text
                  && !state.stopped && !session.closing && !asks.size && !current.runningTools.size) {
                // Quiesce first: the close must not publish a completion before the harness recovers.
                state.settled = true;
                session.current = null; current.stopQuietWatch?.();
                if (current.interruptTimer) clearTimeout(current.interruptTimer);
                closeSession(threadId, "startup-recovery");
                const stopped = session.host.links.size > 0 || await killCliTree(session.child).catch(() => false);
                if (current.interruptTimer) clearTimeout(current.interruptTimer);
                active.delete(threadId);
                if (stopped && !state.stopped) {
                  finishClock(turnId, "not-started"); rejectStartup(new TurnNotStartedError(turnId, message));
                  return;
                }
                acknowledge();
                if (!state.stopped) emit({ ...base(threadId, turnId), type: "runtime.error", ...(engineFailure(support.displayName, message) ?? { message }) });
                emit({ ...base(threadId, turnId), type: "turn.completed", ok: state.stopped,
                  stopReason: state.stopped ? "cancelled" : "rpc_error", cost: null });
                return;
              }
              // After the person's Stop, a request the stop cut short is not an error.
              if (!state.stopped) emit({
                ...base(threadId, turnId), type: "runtime.error",
                ...acpRuntimeFailure(e, support.displayName, accountError ? { message: support.describeAccountError?.(code, cliTurn.model), text: support.accountErrorText?.(code) } : undefined),
                ...(needsAuth ? { setup: true } : {}), ...((code === "inactive_subscription" || code === "insufficient_funds") && httpStatusOf(message) !== 401 ? { accountRefused: true as const } : {}), ...((e as any)?.acpPromptStall === true ? { stalled: true } : {}),
                ...acpLimitFacts({ error: e, message, code, words: LIMIT_WORDS, scope: (resolve) => modelControls.usageLimit(resolve), limitFacts: support.limitFacts }), // waited out, or the engine gave up: another AI can carry on
                ...(!state.promptSent ? { unsent: true as const } : {}),
              });
              // Never replay an accepted prompt (it may have run tools); evict before listeners start the next turn.
              if ((e as any)?.acpSessionBroken === true && session.sessionId) brokenSessions.add(session.sessionId);
              if (signIn.is(e)) closeSession(threadId, "sign-in-required"); else if (!loopStop && !needsAuth && !accountError && ((e as any)?.acpPromptStall === true || (e as any)?.acpUsageLimit === true || (e as any)?.acpSessionFailure === true
                  || code === "upstream_outage") && session.child.exitCode === null && !session.closing) {
                closeSession(threadId, (e as any)?.acpPromptStall === true ? "prompt-stall" : "rpc-failure");
              } else if (approvalUnconfirmed && session.child.exitCode === null && !session.closing) {
                closeSession(threadId, "approval-unconfirmed");
              } else if (staleProcess && !state.promptSent && session.child.exitCode === null && !session.closing) {
                drainHosts(session.host.key);
                closeSession(threadId, "stale-models");
              }
              settle(threadId, session, state.stopped, state.stopped ? "cancelled" : needsAuth ? "auth_required" : acpUsageLimit(e, message, code, LIMIT_WORDS) ? "quota" : "rpc_error");
            }
          }
        })();

        return startupAck ?? { turnId };
      };

      const snapshot = async (): Promise<ProviderSnapshot> => {
        const env = childEnv();
        if (support.snapshot) return support.snapshot(env, config, instanceId);
        const probe = await probeAcpVersion(config, env, support);
        if (!probe.version) return { state: "unavailable", reason: probe.reason, ...(probe.reasonCode ? { reasonCode: probe.reasonCode } : {}), ...(probe.other ? { notEngineCli: true } : {}), ...busyOf(probe) };
        const authenticated = await support.isAuthenticated(env, config, instanceId, instanceEnvNames(input.environment, env)); return { state: "available", version: probe.version, authenticated, ...apiKeyAccount(env, support.credentialEnv, authenticated) };
      };

    /** Memory upkeep's one-shot: a fresh process and session, no MCP servers, an empty folder, every tool/permission refused. */
      const generateMemoryText = async (prompt: string, options: TextGenerationOptions = {}): Promise<string> => {
        if (startupModelRefresh) await startupModelRefresh;
        const turnConfig: AcpConfig = { ...config, fullAuto: false };
        const env = childEnv(turnConfig);
        if (support.requireAuthenticationBeforeSpawn && !(await support.isAuthenticated(env, turnConfig, instanceId, instanceEnvNames(input.environment, env)))) {
          throw new Error(support.loginNote);
        }
        const cwd = mkdtempSync(join(await support.oneShotFolder?.() ?? tmpdir(), "omb-acp-memory-"));
        try {
          const turnModel = oneShotTurnModel(support, env, options, catalog.models);
          const turn = { threadId: `memory-text-${newId()}`, text: prompt, approvalMode: "ask", cwd, ...(turnModel ? { model: turnModel } : {}), ...(options.effort ? { effort: options.effort } : {}), ...(options.variant ? { variant: options.variant } : {}) } as SendTurnInput;
          const model = applyOneShotEnv(support, env, options, catalog.models, { fullAuto: false, cwd, threadId: turn.threadId, mcpServers: [], ...(turnModel ? { model: turnModel } : {}) });
          const launch: { command: string; args?: string[]; env?: Record<string, string | undefined>; ro?: readonly string[]; rw?: readonly string[] } = support.resolveCommand ? await support.resolveCommand(env, turnConfig, instanceId, turn) : { command: turnConfig.cli };
          const spawnEnv = launch.env ?? env;
          return await runAcpOneShot({
            displayName: support.displayName,
            spawn: (...args) => { const child = spawnCli(...args); support.processStarted?.(child, instanceId); return child; }, kill: killCliTree, box: { allowEnv: spawnAllowEnv(input.environment, spawnEnv, support.credentialEnv), ro: launch.ro, rw: launch.rw, engine: DRIVER_KIND },
            command: launch.command,
            argv: [...(launch.args ?? []), ...support.spawnArgs(turnConfig, turn)],
            env: spawnEnv,
            cwd,
            prompt,
            defaultModel: turnModel ?? catalog.models.default, model, ...(turnModel ? { configuredModel: turnModel } : {}), ...(support.modelVariants && options.variant ? { variant: options.variant } : {}),
            pickAuthMethod: (methods) => support.skipsAuthenticate?.(instanceId) ? null : support.pickAuthMethod(methods, spawnEnv, "background"),
            ...(support.authMeta && !support.skipsAuthenticate?.(instanceId) ? { authMeta: support.authMeta(spawnEnv, instanceId) } : {}),
            authRequired: turnModel && skipSubscriptionAuthForLocalInject(options.model ?? options.fallback?.model) ? false : !support.skipsAuthenticate?.(instanceId) && (support.authFailure === "fail-request" ? "if-requested" : support.authFailure === "fail"),
            loginNote: support.loginNote, signInRefused: support.skipsAuthenticate?.(instanceId) && support.signInRequest ? (error) => { const refused = support.signInRequest!.rpcError(error, instanceId); if (refused) support.signInRequest!.required(instanceId); return refused; } : undefined,
            clientCapabilitiesMeta: support.clientCapabilitiesMeta,
            ...(support.configureSession ? {
              configure: ({ request, sessionId, session }) => support.configureSession!({
                request,
                sessionId, instanceId,
                env: spawnEnv,
                config: turnConfig,
                turn: model?.legacy === "configure" ? { ...turn, model: model.id } : turn,
                sessionModels: Array.isArray(session?.models?.availableModels) ? session.models.availableModels : [],
                currentModelId: session?.models?.currentModelId,
                currentModeId: readCurrentSessionModeId(session),
                configOptions: Array.isArray(session?.configOptions) ? session.configOptions : [],
                notice: () => undefined,
              }),
            } : {}),
            options,
          });
        } finally {
          // On Windows the engine can hold the folder a moment after exit.
          try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
        }
      };

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        displayName: input.displayName,
        ...(support.backgroundText === false ? {} : { generateMemoryText }),
        enabled: input.enabled,
        get models() {
          return catalog.models;
        },
        get modelsUnconfirmed() { return catalog.unconfirmed; },
        get modelsUnreadable() { return catalog.unreadable; },
        refreshModels: support.resolveModels ? () => refreshModels(true) : undefined, ...(targetedVariants.discover ? { discoverModelVariants: targetedVariants.discover } : {}),
        ...(startupModelRefresh ? { startupModelRefresh } : {}),
        ...(support.deviceSignIn && deviceSignIn ? deviceAuthInstanceSurface(deviceSignIn, support.deviceSignIn) : {}), ...(support.browserSignIn && browserSignIn ? acpBrowserAuthInstanceSurface(browserSignIn, support.browserSignIn) : {}), ...(support.readPlanUsage ? { readPlanUsage: () => { const env = childEnv(); return support.readPlanUsage!(env, config, instanceId, spawnAllowEnv(input.environment, env, support.credentialEnv)); } } : {}), ...(support.freeOfPlanLimit ? { freeOfPlanLimit: support.freeOfPlanLimit } : {}),
        snapshot,
        adapter: {
          provider: DRIVER_KIND,
          capabilities: { ...acpCapabilities(support), get manualCompaction() { return manualCompaction; } }, compactSession: createAcpCompactSession({ native: () => support.nativeCompaction === true, sessions, active, armIdle: (threadId) => { armIdle(threadId); const held = sessions.get(threadId); if (held) recycleWhenIdle(held.host); }, stopIdle: (threadId) => { const session = sessions.get(threadId); if (session?.idleTimer) { stopIdleClose(`${instanceId}\0${threadId}`, session.idleTimer); session.idleTimer = null; } if (session?.host.recycle) { clearTimeout(session.host.recycle); session.host.recycle = null; } }, forget: (threadId, sessionId) => deletePromptSplitReceipt(DRIVER_KIND, JSON.stringify([threadId, sessionId])), retire: (threadId) => { const held = sessions.get(threadId); closeSession(threadId, "compact-timeout"); return held?.closeConfirmed; } }),
          sendTurn,
          interruptTurn: async (threadId, turnId) => { const owner = active.get(threadId); if (turnId === undefined || owner?.turnId === turnId) owner?.interrupt(); },
          ...(support.steer ? { steer: (threadId: string, text: string, images?: readonly TurnImageInput[]) =>
            deliverAcpImageSteer(support, sessions.get(threadId), text, images) } : {}),
          respondToRequest: async (threadId, requestId, decision) => {
            const turn = active.get(threadId);
            if (!turn || turn.stopped?.()) return "unavailable";
            const finish = turn.asks.get(requestId);
            if (!finish) return "unavailable";
            return finish(decision.behavior, "user", decision.message, decision.always === true);
          },
          hasSession: (threadId) => active.has(threadId),
          enginePid: (threadId) => (active.has(threadId) ? sessions.get(threadId)?.child.pid : undefined),
          stopAll: async () => {
            const stoppingTurns = Array.from(active.values());
            for (const { stop } of stoppingTurns) stop();
            for (const threadId of Array.from(sessions.keys())) closeSession(threadId, "stopAll");
            for (const [threadId, children] of retiring) {
              for (const child of children) void retireChild(threadId, child);
            }
          },
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        dispose: async () => {
          disposing = true; targetedVariants.dispose();
          const disposingSessions = Array.from(sessions), stoppingTurns = Array.from(active.values());
          for (const { stop } of stoppingTurns) stop();
          await deviceSignIn?.dispose(); await browserSignIn?.dispose();
          for (const [threadId, session] of disposingSessions) {
            closeSession(threadId, "dispose");
            settle(threadId, session, true, "cancelled");
          }
          listeners.clear(); clocks.clear();
          // Engines lead sessions of their own, so nothing stops them once this server exits.
          await stopEngineTrees([...disposingSessions.map(([, session]) => session.child), ...[...retiring.values()].flatMap((children) => [...children]), ...leaving]);
        },
      };
    },
  };
}
