// The pi coding agent (@earendil-works/pi-coding-agent) over its own stdio JSON-RPC mode
// (`pi --mode rpc`), not ACP. pi is BYOK and reads auth.json from its agent folder itself, so this driver
// holds no key; resumeCursor is pi's `sessionFile` (launched with --session). A conversation's process is kept between
// its turns (pi-warm.ts) and can be started before its first message (prestart).
import { readFileSync } from "node:fs";

import { openStartupModelCatalog, startupRefreshNow, unconfirmedModelCatalog, writeStartupModelCache } from "../startup-model-catalog.ts";
import { describeSpawnFailure, spawnCli, killCliTree } from "../procs.ts";
import { instanceEnvNames } from "../bot-box/env.ts";
import { deletePromptSplitReceipt, writePromptSplitReceipt } from "./prompt-split.ts";
import { COMMAND_SUMMARY_MAX, commandSummary, toolDetailPreview, toolDisplaySummary, toolResultPreview } from "../tool-summary.ts";
import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  SteerOutcome,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { ASK_USER_TOOL, MAX_QUESTION_TEXT, parseAskQuestions, parseChoices, questionAnswersByQuestion } from "../../shared/ask-question.ts";
import { allowsTool, parseToolScope, type ToolScope } from "../../shared/tool-scope.ts";
import { noticeFailure } from "../chat-notices.ts";
import { LISTED_BY_HARNESS } from "./claude-prestart.ts";
import { buildMcpServers, piToolTitle } from "./pi-mcp-servers.ts";
import { piHttpProxy, withOwnPiAgentDir } from "./pi-agent-dir.ts";
import { connectsItself } from "../mcp-gate-config.ts";
import { piModelId } from "./pi-model-id.ts";
import { applyPiLocalCatalog, fetchPiModels, PI_DRIVER_KIND, PI_EFFORT_LEVELS, PI_NEGOTIATE_FRAME, piEnvironment, updatePiModelCatalog } from "./pi-models.ts";
import { planPiLaunch, piScopeReadyPath, type PiLaunch } from "./pi-launch.ts";
import { PiProcess, PiRpcRefusalError, type PiEvent, type PiTurnLink } from "./pi-process.ts";
import { piSendsCommandsAsTyped, piTurnMessage, piUserWords } from "./pi-prompt.ts";
import { createPiCommandCache, leadingPiCommand, loadPiCommands, piCommandsWithin, SLASH_TURN_WAIT_MS } from "./pi-commands.ts";
import type { SessionSlashCommand } from "../../shared/runtime-events.ts";
import { readPiPromptImages } from "./pi-rpc.ts";
import { piMessageUsage, PiRunUsage, type TurnUsage } from "./pi-usage.ts";
import { piWarmProcesses } from "./pi-warm.ts";
import { appendNative } from "./native.ts";
import { RuntimeNoticeError, runtimeErrorText } from "./runtime-notice-error.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { PRESTART_IDLE_MS } from "./session-idle.ts";
import { customAmong } from "./team-tools.ts";
export { decodePiFrame, PiRpcChunks, piLineReader } from "./pi-rpc.ts";
export { parsePiCatalog } from "./pi-catalog.ts";
export { applyPiLocalCatalog, ensurePiInjectModel, fetchPiModels, piThinkingLevel, preferPiInjectRows, splitPiModel, updatePiModelCatalog } from "./pi-models.ts";

const DRIVER_KIND = PI_DRIVER_KIND;
/** How long to wait after a finished turn_end for agent_end, which some runtimes never send. */
const PI_AGENT_END_GRACE_MS = 60_000;
/** A new process answers its first request only once it has loaded the extension and its MCP servers; the turn waits
 *  for that however long it takes, and says so in the chat after this long. */
const PI_SESSION_SLOW_MS = 20_000;
/** How long a process started ahead may take to start up before it is given up. */
const PRESTART_OPEN_MS = 30_000;

/** Whether the turn mounts a server whose tools the harness lists. This computer's tools come from its own driver. */
const listedByHarness = (turn: SendTurnInput): boolean => Object.keys(buildMcpServers(turn) ?? {})
  .some((name) => LISTED_BY_HARNESS.has(name) && !(name === "computer" && turn.integrations?.localComputer?.scope === "local-computer"));

/** Why a process ended before it took the turn's prompt, from pi's own error line (an unknown model, an unreadable
 * session) when it wrote one. */
function launchFailure(proc: PiProcess): Error {
  if (/model .* not found/i.test(proc.stderr)) return new RuntimeNoticeError("Pi did not confirm the selected model", "chat.notice.piModelNotConfirmed");
  const said = proc.stderr.split("\n").find((line) => line.startsWith("Error: "));
  return new Error(said ? `pi exited before replying: ${redactSecretsInText(said).slice(7, 300)}` : "pi process exited before replying");
}

export interface PiConfig {
  cli: string;
  /** Full-auto: never ask before an action. Host control is unavailable in this mode. */
  fullAuto: boolean;
}

function decodeConfig(raw: unknown): PiConfig {
  if (raw === null || raw === undefined) return { cli: "pi", fullAuto: false };
  if (typeof raw !== "object") throw new Error("pi config must be an object");
  const obj = raw as { cli?: unknown; fullAuto?: unknown };
  if (obj.cli !== undefined && typeof obj.cli !== "string") throw new Error("pi config `cli` must be a string");
  if (obj.fullAuto !== undefined && typeof obj.fullAuto !== "boolean") throw new Error("pi config `fullAuto` must be a boolean");
  return {
    cli: obj.cli && obj.cli.trim() ? obj.cli.trim() : "pi",
    fullAuto: obj.fullAuto === true,
  };
}

const EMPTY: ModelCatalog = { default: "", options: [] };
export const PiDriver: ProviderDriver<PiConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "pi", supportsMultipleInstances: true, access: "custom" },
  install: {
    command: {
      darwin: "npm install -g @earendil-works/pi-coding-agent",
      linux: "npm install -g @earendil-works/pi-coding-agent",
      win32: "npm install -g @earendil-works/pi-coding-agent",
    },
    needsNode: true,
    docsUrl: "https://pi.dev",
  },
  models: EMPTY,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<PiConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    // Made again on every read, so a login or provider the person adds later reaches the model list.
    const catalogEnvironment = () => piEnvironment(withOwnPiAgentDir({ ...process.env, ...input.environment }, instanceId));
    let models = EMPTY;
    const readModels = async () => {
      let base = models, listed = false;
      const catalogEnv = catalogEnvironment();
      try {
        const resolved = await fetchPiModels(config.cli, catalogEnv, instanceEnvNames(input.environment, catalogEnv));
        if (resolved.options.length) [base, listed] = [resolved, true];
      } catch {}
      try {
        const next = await applyPiLocalCatalog(base, catalogEnv);
        if (next.options.length) models = next;
      } catch {
        if (base.options.length) models = base;
      }
      try { if (!listed) unconfirmedModelCatalog(models); writeStartupModelCache(instanceId, models); } catch {}
    };
    const refreshModels = async () => {
      const catalogEnv = catalogEnvironment();
      await updatePiModelCatalog(config.cli, catalogEnv, instanceEnvNames(input.environment, catalogEnv));
      await readModels();
    };
    const startupModelRefresh = (await openStartupModelCatalog({
      instanceId,
      use: (catalog) => { models = catalog; },
      current: () => models,
      refresh: readModels,
    }))?.pending ?? null;

    const listeners = new Set<RuntimeEventListener>();
    const active = new Map<string, {
      stop: () => Promise<void>;
      turnId: string;
      pending: Map<string, (decision: { behavior: "allow" | "deny" | "answer"; message?: string }) => void>;
      pid: () => number | undefined;
      steer?: (text: string) => Promise<SteerOutcome>;
    }>();
    const warm = piWarmProcesses(instanceId);
    /** Processes being started ahead of a message, until they are kept or given up. */
    const spares = new Map<string, Promise<boolean>>();
    let disposing = false;

    const stopAll = async () => {
      const results = await Promise.allSettled([...active.values()].map(({ stop }) => Promise.resolve().then(stop)));
      await warm.closeAll("stopAll");
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    };

    const emit = (event: RuntimeEvent) => {
      for (const l of Array.from(listeners)) l(event);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      providerInstanceId: instanceId,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    const shownCommands = createPiCommandCache();
    const showCommands = (threadId: string, turnId: string, commands: SessionSlashCommand[], options?: { force?: boolean; clearIfMissing?: boolean }) => {
      if (!shownCommands.shouldEmit(threadId, commands, options)) return;
      emit({ ...base(threadId, turnId), type: "session.commands", commands });
    };
    const contextWindowOf = (model: SendTurnInput["model"]) => models.options.find((option) => option.id === model)?.contextWindow;
    const launchFor = (turn: SendTurnInput, toolScope: ToolScope | undefined): PiLaunch => planPiLaunch({
      cli: config.cli, instanceId, env: withOwnPiAgentDir({ ...process.env, ...input.environment }, instanceId), turn, toolScope,
      askUser: toolScope === undefined || allowsTool(toolScope, { kind: "native", name: ASK_USER_TOOL }), contextWindow: contextWindowOf(turn.model),
    });

    /** A new process's one request before its prompt: pi answers it once the extension and its MCP servers are loaded,
     * with the session it opened and the model it runs, which must be the ones it was launched with. */
    const openSession = async (proc: PiProcess, launch: PiLaunch, timeoutMs = Infinity): Promise<void> => {
      try {
        proc.send(PI_NEGOTIATE_FRAME); // vanilla pi refuses the unknown command; no waiter is keyed for the reply
      } catch {}
      const state = await proc.request("get_state", { type: "get_state" }, timeoutMs) as { model?: unknown; sessionFile?: unknown; sessionId?: unknown } | undefined;
      proc.sessionFile = typeof state?.sessionFile === "string" && state.sessionFile ? state.sessionFile : null;
      proc.sessionId = proc.sessionFile ?? (typeof state?.sessionId === "string" ? state.sessionId : null);
      proc.model = piModelId(state?.model);
      if (launch.sessionPath && proc.sessionFile !== launch.sessionPath) throw new PiRpcRefusalError("pi did not open the conversation's session");
      if (launch.chosen && proc.model !== `${launch.chosen.provider}/${launch.chosen.modelId}`) {
        throw new RuntimeNoticeError("Pi did not confirm the selected model", "chat.notice.piModelNotConfirmed");
      }
      loadPiCommands(proc);
    };

    const sendTurn = async (input: SendTurnInput) => {
      let turn = input;
      if (startupModelRefresh) await startupRefreshNow(startupModelRefresh);
      const { threadId } = turn;
      const selection = parseToolScope(turn.toolScope);
      if (!selection.ok) throw new Error(selection.error);
      const toolScope = selection.scope;
      if (active.has(threadId)) throw new Error("a turn is already running on this thread");
      const fullAuto = turn.approvalMode === undefined ? config.fullAuto : false;
      // Host control always routes through the permission card, full-auto or not.
      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      if (controlsHost && fullAuto) {
        throw new Error("local computer control requires the interactive approval broker");
      }
      const turnId = newId();
      const pending = new Map<string, (decision: { behavior: "allow" | "deny" | "answer"; message?: string }) => void>();
      const askTimers = new Set<ReturnType<typeof setTimeout>>();
      let settled = false;
      let completion: Promise<void> | null = null;
      let endStopReason: string | undefined;
      const runUsage = new PiRunUsage();
      let completionOutcome: { ok: boolean; stopReason: string; cost?: number; usage?: TurnUsage } | null = null;
      let endErrorMessage: string | undefined;
      let agentEndTimer: ReturnType<typeof setTimeout> | null = null;
      const images = readPiPromptImages(turn);

      const launch = launchFor(turn, toolScope);
      // A cursor that cannot be resumed here starts a new session, which gets the conversation the harness built for it.
      if (!launch.sessionPath && typeof turn.resumeCursor === "string" && !turn.sessionReset && turn.recoveryText?.trim()) turn = { ...turn, text: turn.recoveryText, userText: undefined };
      await spares.get(threadId);
      const kept = turn.sessionReset ? (await warm.close(threadId, "context reset"), null) : await warm.take(threadId, launch.contract, launch.sessionPath);
      if (turn.sessionReset) showCommands(threadId, turnId, [], { clearIfMissing: turn.sessionCommandsStored === true });
      if (active.has(threadId)) {
        if (kept) void kept.end();
        throw new Error("a turn is already running on this thread");
      }
      // spawn can throw synchronously; it leaves no credential file behind.
      let proc = kept ?? launch.spawn();
      let assistantText = "";
      let compactionObserved = false;
      // Steers correlate by a unique id, so concurrent steers never share or overwrite a waiter.
      let steerSeq = 0, promptAccepted = false, promptAnswered = false, stopRequested = false, cleanEnd = false, relaunched = false, dispatchedSlashCommand = false;
      const send = (obj: Record<string, unknown>) => proc.send(obj);

      const flushAssistantText = () => {
        const text = assistantText;
        assistantText = "";
        if (!text.trim()) return;
        emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
      };

      const settle = (ok: boolean, stopReason?: string | null, usage = runUsage.usage): Promise<void> => {
        if (completion) return completion;
        const outcome = completionOutcome ??= {
          ok, stopReason: stopReason ?? (ok ? "end_turn" : "failed"),
          ...(usage ? { usage } : {}),
          ...(runUsage.cost === undefined ? {} : { cost: runUsage.cost }),
        };
        settled = true;
        if (agentEndTimer) {
          clearTimeout(agentEndTimer);
          agentEndTimer = null;
        }
        for (const timer of askTimers) clearTimeout(timer);
        askTimers.clear();
        pending.clear();
        const ended = proc;
        // Only a run pi itself said was over leaves a process fit for the next turn.
        const keep = outcome.ok && outcome.stopReason === "end_turn" && cleanEnd && !stopRequested && !disposing;
        ended.detach();
        completion = (async () => {
          if (!(keep && warm.keep(threadId, ended)) && !await ended.end()) throw new Error("Pi process termination could not be confirmed");
          ended.rejectWaiters(new Error("pi turn ended"), true);
          active.delete(threadId);
          flushAssistantText();
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            ...outcome,
            ...customAmong(ended?.failedServers ?? [], turn.integrations?.custom),
          });
        })();
        void completion.catch((error: Error) => {
          completion = null;
          emit({ ...base(threadId, turnId), type: "runtime.error", message: error.message });
          // The turn completes once the process it could not stop exits after all.
          ended.attach({ frame: () => {}, error: () => {}, close: () => void settle(false) });
        });
        return completion;
      };

      const finishRun = () => {
        const sr = endStopReason;
        if (sr === "error" || sr === "failed") {
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: String(endErrorMessage ?? "pi turn failed").slice(0, 2_000),
          });
          settle(false, "failed", runUsage.usage);
          return;
        }
        settle(true, sr === "cancelled" || sr === "aborted" ? "cancelled" : "end_turn", runUsage.usage);
      };

      const stop = () => {
        stopRequested = true;
        try {
          send({ type: "abort" });
        } catch {}
        return settle(true, "cancelled");
      };

      // pi queues a steer into the running agent without aborting the step, answers success only after session.steer()
      // accepted it and echoes each frame's id. Before this turn's prompt is accepted a steer would start its own run.
      const steerActiveTurn = async (text: string): Promise<SteerOutcome> => {
        if (!promptAccepted || settled || !proc.alive) return "refused";
        let ack: Promise<unknown>;
        try {
          const id = `steer:${++steerSeq}`;
          ack = proc.request("steer", { type: "steer", id, message: text }, 20_000, id);
        } catch {
          return "refused";
        }
        try {
          await ack;
          return "steered";
        } catch (error) {
          return error instanceof PiRpcRefusalError ? "refused" : "indeterminate";
        }
      };
      active.set(threadId, { stop, turnId, pending, steer: steerActiveTurn, pid: () => proc.child.pid });

      const onEvent = (evt: PiEvent) => {
        if (settled) return;
        switch (evt.type) {
          case "response":
            // The prompt's answer comes before its run's frames; anything of a run before it is a kept process's last run's.
            if (evt.command === "prompt" && evt.success) {
              promptAnswered = true;
              // Pi answers a prompt an extension command or input handler consumed with no run to follow.
              if ((evt.data as { disposition?: unknown } | undefined)?.disposition === "handled") {
                cleanEnd = true;
                finishRun();
              }
            }
            return;
          case "message_update": {
            const e = evt.assistantMessageEvent;
            if (!e) return;
            if (e.type === "text_delta" && typeof e.delta === "string") {
              assistantText += e.delta;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: e.delta });
            } else if (e.type === "thinking_delta" && typeof e.delta === "string") {
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta: e.delta });
            }
            return;
          }
          case "tool_execution_start": {
            flushAssistantText();
            const displaySummary = toolDisplaySummary(evt.args);
            const title = piToolTitle(evt.toolName, evt.args);
            emit({
              ...base(threadId, turnId),
              type: "item.started",
              itemType: "tool",
              itemId: evt.toolCallId,
              title,
              summary: commandSummary(evt.args, title),
              ...(displaySummary !== undefined ? { displaySummary } : {}),
              input: toolDetailPreview(evt.args),
            });
            return;
          }
          case "tool_execution_end": {
            const result = evt.result as { details?: { resultReceipt?: unknown } } | undefined;
            const raw = (["verified", "failed", "blocked", "pending", "uncertain", "partial"] as const).find(value => value === result?.details?.resultReceipt);
            const resultReceipt = evt.isError && (raw === "partial" || raw === "verified") ? "failed" : raw;
            emit({
              ...base(threadId, turnId),
              type: "item.completed",
              itemType: "tool",
              itemId: evt.toolCallId,
              ok: !evt.isError,
              ...(result?.details && Object.hasOwn(result.details, "resultReceipt")
                ? { output: JSON.stringify({ result: toolDetailPreview(evt.result) }), ...(resultReceipt ? { resultReceipt } : {}) }
                : toolResultPreview(evt.result, !evt.isError)),
            });
            return;
          }
          case "extension_ui_request": {
            // pi floods setWidget/setStatus; only select/confirm/input wait for an answer.
            if (evt.method === "select" || evt.method === "confirm" || evt.method === "input") {
              flushAssistantText();
              const reqId = evt.id ?? newId();
              const isSelect = evt.method === "select";
              const isQuestion = isSelect || evt.method === "input";
              const selectOptions: string[] = isSelect && Array.isArray(evt.options)
                ? evt.options.filter((option): option is string => typeof option === "string") : [];
              const labels = selectOptions.map(option => redactSecretsInText(option, turn.botId));
              const title = String(evt.title ?? (isQuestion ? "pi has a question" : "pi wants confirmation"));
              const summary = redactSecretsInText(title, turn.botId).slice(0, isQuestion ? MAX_QUESTION_TEXT : COMMAND_SUMMARY_MAX);
              const question = isSelect
                ? (parseAskQuestions({
                    questions: [{ question: summary, options: labels }],
                  }) ?? [])[0]
                : undefined;
              const choices = question?.options.length ? question.options.map((option) => option.label) : undefined;
              let timer: ReturnType<typeof setTimeout> | undefined;
              // Register BEFORE emitting: the harness may auto-approve inside its synchronous request.opened listener.
              pending.set(reqId, (decision) => {
                if (timer) {
                  clearTimeout(timer);
                  askTimers.delete(timer);
                }
                if (decision.behavior === "deny") send({ type: "extension_ui_response", id: reqId, cancelled: true });
                else if (isQuestion) {
                  const value = question
                    ? questionAnswersByQuestion(decision.message ?? "", [question])[question.question] ?? decision.message ?? ""
                    : decision.message ?? "";
                  // pi expects the original option, not the capped display label; never guess between two.
                  const matched = selectOptions.filter((_, index) => parseChoices([labels[index]], 1)?.[0] === value);
                  send(matched.length > 1
                    ? { type: "extension_ui_response", id: reqId, cancelled: true }
                    : { type: "extension_ui_response", id: reqId, value: matched[0] ?? value });
                }
                else send({ type: "extension_ui_response", id: reqId, confirmed: true });
              });
              if (!isQuestion) {
                timer = setTimeout(() => {
                  if (timer) askTimers.delete(timer);
                  if (!pending.delete(reqId)) return;
                  send({ type: "extension_ui_response", id: reqId, cancelled: true });
                  emit({ ...base(threadId, turnId), requestId: reqId, type: "request.resolved", behavior: "deny", source: "timeout" });
                }, 15 * 60_000);
                askTimers.add(timer);
                timer.unref?.();
              }
              emit({
                ...base(threadId, turnId),
                requestId: reqId,
                type: "request.opened",
                requestType: isQuestion ? "question" : "permission",
                tool: String(evt.title ?? "pi"),
                summary,
                ...(choices ? { choices } : {}),
                ...(question ? { questions: [question] } : {}),
              });
            }
            return;
          }
          case "compaction_start":
          case "compaction_end":
          case "auto_compaction_start":
          case "auto_compaction_end": {
            if (agentEndTimer) clearTimeout(agentEndTimer);
            agentEndTimer = null;
            if (proc.sessionFile) { // pi compaction (manual or automatic) can absorb the turn that carried the standing prompt
              compactionObserved = true;
              deletePromptSplitReceipt("pi", JSON.stringify([threadId, proc.sessionFile]));
            }
            if (evt.type.endsWith("compaction_end") && typeof (evt as { result?: { summary?: unknown } }).result?.summary === "string" && /\S/.test((evt as { result: { summary: string } }).result.summary) && !(evt as { aborted?: boolean }).aborted && !(evt as { errorMessage?: string }).errorMessage) { flushAssistantText(); emit({ ...base(threadId, turnId), type: "context.compacted" }); }
            return;
          }
          case "message_end": {
            if (evt.message?.role !== "assistant") return;
            runUsage.add(evt.message.usage);
            const call = piMessageUsage(evt.message.usage);
            if (!call) return;
            const contextWindow = models.options.find((option) => option.id === turn.model)?.contextWindow;
            emit({
              ...base(threadId, turnId),
              type: "thread.token-usage.updated",
              input: call.input,
              output: call.output,
              ...(call.cachedInput === undefined ? {} : { cachedInput: call.cachedInput }),
              contextTokens: call.contextTokens,
              ...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
            });
            return;
          }
          case "turn_end":
          {
            // A killed child can still flush one buffered frame after the turn settled; a kept one, its last run's.
            if (settled || !promptAnswered) return;
            if (agentEndTimer) clearTimeout(agentEndTimer);
            agentEndTimer = null;
            const sr = evt.message?.stopReason;
            runUsage.endTurn(evt.usage ?? evt.message?.usage);
            // toolUse: pi ran a tool and auto-continues; the next turn_end carries the outcome.
            if (sr === "toolUse" || sr === "tool_use" || sr === "tool_calls") return;
            endStopReason = sr;
            endErrorMessage = evt.message?.errorMessage;
            // pi can schedule maintenance (overflow-recovery compaction) after the final turn_end;
            // only agent_end proves the session is done rewriting itself.
            agentEndTimer = setTimeout(finishRun, PI_AGENT_END_GRACE_MS);
            agentEndTimer.unref?.();
            return;
          }
          case "turn_start":
          case "agent_start": {
            if (agentEndTimer) clearTimeout(agentEndTimer);
            agentEndTimer = null;
            return;
          }
          case "agent_end": {
            // Non-terminal agent_end: upstream pi sets willRetry: true before an automatic retry; the omp
            // fork sets isTerminal: false while maintenance or async delivery is scheduled.
            if (agentEndTimer) clearTimeout(agentEndTimer);
            agentEndTimer = null;
            if (evt.isTerminal === false || evt.willRetry === true || !promptAnswered) return;
            cleanEnd = true;
            finishRun();
            return;
          }
          case "prompt_result":
            // agentInvoked false: omp failed the prompt before the agent ran, so no turn_end or agent_end follows.
            if (evt.agentInvoked !== false || !promptAnswered) return;
            endStopReason = evt.status;
            endErrorMessage = evt.error?.message;
            finishRun();
            return;
          case "agent_settled": {
            // upstream pi's explicit fully-settled guarantee: no retry or queued continuation remains.
            if (!promptAnswered) return;
            cleanEnd = true;
            if (agentEndTimer) {
              clearTimeout(agentEndTimer);
              agentEndTimer = null;
            }
            finishRun();
            return;
          }
          default:
            return;
        }
      };

      /** Sends the turn's prompt on `next`, opening its session first when it is new. `reused`: kept from an earlier turn
       * or started ahead. */
      const begin = async (next: PiProcess, reused: boolean): Promise<void> => {
        proc = next;
        if (settled) {
          if (!reused) void next.end();
          return;
        }
        if (reused && !next.alive && !relaunched) {
          relaunched = true;
          void next.end();
          return begin(launch.spawn(), false);
        }
        next.turns += 1;
        next.attach(link);
        if (!reused) {
          const slow = setTimeout(() => emit({ ...base(threadId, turnId), type: "runtime.notice", ...noticeFailure("chat.notice.piSessionSlow") }), PI_SESSION_SLOW_MS);
          slow.unref?.();
          try {
            await openSession(next, launch);
          } catch (error) {
            if (!settled) {
              emit({ ...base(threadId, turnId), type: "runtime.error", message: String((error as Error).message), text: runtimeErrorText(error) });
              await settle(false);
            }
            return;
          } finally {
            clearTimeout(slow);
          }
          if (settled) return;
        }
        emit({ ...base(threadId, turnId), type: "session.started", sessionId: next.sessionId, model: next.model });
        void next.commands.then((commands) => showCommands(threadId, turnId, commands, {
          force: next.turns === 1 || turn.sessionCommandsStored === false,
          clearIfMissing: turn.sessionCommandsStored === true,
        }));
        const words = piUserWords(turn);
        const command = piSendsCommandsAsTyped(turn) && /^\/\S/.test(words) ? leadingPiCommand(words, await piCommandsWithin(next, SLASH_TURN_WAIT_MS)) : null;
        if (settled) return;

        if (toolScope !== undefined) {
          let ready = false;
          try {
            const receipt = JSON.parse(readFileSync(piScopeReadyPath(next), "utf8")) as { ok?: unknown; toolScope?: unknown };
            ready = receipt.ok === true && JSON.stringify(receipt.toolScope) === JSON.stringify(toolScope);
          } catch { /* Missing or malformed readiness is never a grant. */ }
          if (!ready) {
            const message = "Pi tool selection enforcement is unavailable. Update Pi and check the OpenMausBot extension before retrying.";
            emit({ ...base(threadId, turnId), type: "runtime.error", message });
            settle(false);
            throw new Error(message);
          }
        }

        const { message, pending: pendingReceipt, slashCommand } = piTurnMessage(turn, next.sessionFile, next.roster, command);
        dispatchedSlashCommand = Boolean(slashCommand);
        if (!slashCommand) next.roster = turn.systemRoster ?? "";
        try {
          // pi answers the prompt only after preflight accepts it, and rejects it while a compaction runs.
          const accepted = next.request("prompt", { type: "prompt", message, ...(images.length ? { images } : {}) }, 120_000).then(() => { promptAccepted = true; });
          void accepted.then(
            () => {
              if (!pendingReceipt || compactionObserved) return;
              try {
                writePromptSplitReceipt("pi", pendingReceipt.key, pendingReceipt.receipt);
              } catch {}
            },
            (err: Error) => {
              if (settled || next !== proc) return;
              emit({ ...base(threadId, turnId), type: "runtime.error", message: String(err?.message ?? err).slice(0, 2_000) });
              settle(false);
            },
          );
        } catch (err) {
          emit({ ...base(threadId, turnId), type: "runtime.error", message: String((err as Error)?.message ?? err).slice(0, 2_000) });
          settle(false);
        }
      };

      const link: PiTurnLink = {
        frame: onEvent,
        error: (err) => {
          const fail = describeSpawnFailure(err, config.cli, turn.cwd);
          emit({ ...base(threadId, turnId), type: "runtime.error", message: fail.message, setup: fail.setup });
          settle(false);
        },
        close: () => {
          if (settled) return;
          const ended = proc;
          // A kept process that exited as this turn reached it: the turn starts a new one, once.
          if (ended.turns > 1 || ended.spare) {
            if (!promptAnswered && !stopRequested && !relaunched) {
              relaunched = true;
              ended.detach();
              appendNative(threadId, { dir: "out", source: "pi.session", msg: { relaunch: "kept process exited" } });
              void (async () => begin(launch.spawn(), false))().catch((error: Error) => {
                if (settled) return;
                emit({ ...base(threadId, turnId), type: "runtime.error", message: error.message });
                settle(false);
              });
              return;
            }
          } else if (!promptAnswered) {
            const error = launchFailure(ended);
            emit({ ...base(threadId, turnId), type: "runtime.error", message: error.message, text: runtimeErrorText(error) });
          }
          settle(false);
        },
      };

      emit({ ...base(threadId, turnId), type: "turn.started" });
      await begin(proc, kept !== null);
      return dispatchedSlashCommand ? { turnId, slashCommand: true as const } : { turnId };
    };

    /** Starts a conversation's process before its next message, exactly as a turn with `turn` would, and keeps it for that
     * turn. Not for a launch that mounts a tool server the harness lists only while a turn runs (its tools would be
     * missing), nor one with a tool selection. */
    const prestartTurn = async (turn: SendTurnInput, waitMs: number): Promise<boolean> => {
      const { threadId } = turn;
      if (disposing || active.has(threadId) || warm.peek(threadId) || turn.toolScope !== undefined || listedByHarness(turn)) return false;
      const launch = launchFor(turn, undefined);
      const proc = launch.spawn();
      proc.spare = { at: Date.now(), ms: waitMs };
      proc.attach({ frame: () => {}, error: () => {}, close: () => {} });
      try {
        // Bounded: a turn on this conversation waits for its start.
        await openSession(proc, launch, PRESTART_OPEN_MS);
      } catch {
        void proc.end();
        return false;
      }
      if (disposing || active.has(threadId) || !warm.keep(threadId, proc)) {
        void proc.end();
        return false;
      }
      return true;
    };
    const dropSpare = (threadId: string) => {
      if (warm.peek(threadId)?.turns === 0) void warm.close(threadId, "never used");
    };

    const snapshot = async (): Promise<ProviderSnapshot> => {
      const version = await new Promise<string | null>((resolve) => {
        const child = spawnCli(config.cli, ["--version"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: piEnvironment({ ...process.env, ...input.environment }),
        });
        let out = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (c: string) => (out += c));
        const timer = setTimeout(() => {
          try {
            killCliTree(child);
          } catch {}
          resolve(null);
        }, 8000);
        timer.unref?.();
        child.on("error", () => {
          clearTimeout(timer);
          resolve(null);
        });
        child.on("close", () => {
          clearTimeout(timer);
          resolve(out.trim() || null);
        });
      });
      if (!version) return { state: "unavailable", reason: `\`${config.cli}\` CLI not found`, reasonCode: { code: "cli-not-found", params: { cli: config.cli } } };
      // pi manages its own credentials; there is no sign-in to probe.
      return { state: "available", version, authenticated: true };
    };

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() {
        return models;
      },
      refreshModels,
      ...(startupModelRefresh ? { startupModelRefresh } : {}),
      snapshot,
      adapter: {
        provider: DRIVER_KIND,
        capabilities: {
          sessionModelSwitch: "in-session",
          // pi core has no MCP client of its own.
          agentsMcp: true,
          computerMcp: true,
          composioMcp: true,
          phoneMcp: true,
          customMcp: true,
          browserMcp: true,
          dataMcp: true, emailMcp: true, deviceMcp: true,
          localComputerMcp: true,
          images: true,
          nativeImageInput: true,
          // pi rejects an unsupported level and the turn keeps the engine default.
          effortLevels: PI_EFFORT_LEVELS,
          queueing: true, askTool: { kind: "native", name: "ask_user" },
        },
        connectsUrlMcp: (_name, server) => { const env = { ...process.env, ...input.environment }; return connectsItself(server.url) && connectsItself(server.url, env) && !piHttpProxy(env); },
        sendTurn,
        interruptTurn: async (threadId) => { await active.get(threadId)?.stop(); },
        respondToRequest: async (threadId, requestId, decision) => {
          const entry = active.get(threadId);
          const answer = entry?.pending.get(requestId);
          if (!entry || !answer) return "unavailable";
          entry.pending.delete(requestId);
          answer({ behavior: decision.behavior, message: decision.message });
          emit({
            ...base(threadId, entry.turnId),
            requestId,
            type: "request.resolved",
            behavior: decision.behavior,
            source: "user",
          });
          return decision.behavior === "allow" ? "allowed-once" : decision.behavior === "answer" ? "answered" : "rejected";
        },
        steer: async (threadId, text) => {
          const entry = active.get(threadId);
          return entry?.steer ? await entry.steer(text) : "refused";
        },
        hasSession: (threadId) => active.has(threadId),
        enginePid: (threadId) => active.get(threadId)?.pid(),
        prestart: {
          start: (turn, waitMs) => {
            const launching = prestartTurn(turn, waitMs ?? PRESTART_IDLE_MS).catch(() => false)
              .finally(() => { if (spares.get(turn.threadId) === launching) spares.delete(turn.threadId); });
            spares.set(turn.threadId, launching);
            return launching;
          },
          held: (threadId) => spares.has(threadId) || warm.peek(threadId)?.turns === 0,
          running: (threadId) => spares.has(threadId) || active.has(threadId) || warm.peek(threadId) !== undefined,
          ready: (threadId) => warm.peek(threadId)?.turns === 0,
          drop: (threadId) => {
            dropSpare(threadId);
            void spares.get(threadId)?.then(() => dropSpare(threadId));
          },
        },
        stopAll,
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      dispose: async () => {
        disposing = true;
        try {
          await stopAll();
        } finally {
          listeners.clear();
        }
      },
    };
  },
};
