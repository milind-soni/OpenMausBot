import { MAX_QUESTION_TEXT, parseAskQuestions, parseChoices, questionAnswersByQuestion } from "../../../shared/ask-question.ts";
import { spawnAllowEnv } from "../../bot-box/env.ts";
import { newId, type DriverCreateInput, type RequestOutcome, type RuntimeEvent } from "../../contracts.ts";
import { permissionSummary } from "../../harness/event-redaction.ts";
import { acpReadPaths } from "../../own-file-reads.ts";
import type { TurnStartClock } from "../../perf/turn-starts.ts";
import { describeSpawnFailure, spawnCli } from "../../procs.ts";
import { isOwnScreenToolName } from "../../mcp-tool-images.ts";
import { redactSecretsInText } from "../../redact.ts";
import { COMMAND_SUMMARY_MAX } from "../../tool-summary.ts";
import { acpMayAnswerAlone } from "../auto-approve-gate.ts";
import { deletePromptSplitReceipt } from "../prompt-split.ts";
import { acpAnswersAlone, acpSessionOperationKey, acpShellRequest, permissionLaunchCwd } from "../permission-command.ts";
import { acpToolOutput, acpToolProgress } from "../tool-progress.ts";
import { AppliedConfig } from "./applied-config.ts";
import { acpCompactionUpdate, advertisesCompact, grokCompactCompleted } from "./compact.ts";
import { answerClientFileRequest } from "./client-file-request.ts";
import { SignInRequests } from "./driver-hooks.ts";
import { openAcpElicitation, refuseAcpElicitation } from "./elicitation.ts";
import { exitBeforeResult } from "./exit-report.ts";
import { watchStderrFailure } from "./harness-failure.ts";
import { isHermesReasoningReplay } from "./hermes-replay.ts";
import { AcpHost } from "./host.ts";
import { readNodeVersion } from "./node-version.ts";
import { openQuestionRequest, questionRequestFor } from "./question-requests.ts";
import type { AcpTurnOwner } from "./retry-preparation.ts";
import type { AcpSessionCommandsTracker } from "./session-commands.ts";
import { receiveConfigOptionUpdate } from "./session-model-controls.ts";
import { currentModeUpdateId, withSessionMode } from "./session-modes.ts";
import { readSessionReport } from "./session-reports.ts";
import type { AcpConfig, AcpSupport } from "./support.ts";
import { acpToolEndEvents } from "./tool-items.ts";
import { acpNativeLogMessage } from "./tool-log.ts";
import { observeAcpTurnUpdate } from "./turn-observer.ts";
import {
  receiveText, trackAssistantImage, trackThoughtAfterTool, trackRunningTool, trackSuppressedToolUpdate,
  trackToolEndShown, type AcpSession, type AcpTurn,
} from "./turn-state.ts";

const SHARED_SESSIONS_MAX = 6, SHARED_SESSIONS_LIFETIME = 12;
const DENY_TIMEOUT_NOTE =
  "OpenMausBot: nobody answered this permission request in time. Skip this action and finish what you can without it.";
const QUESTION_NO_MATCH_NOTE =
  "That answer isn't one of the choices this AI can take, so the question was closed and the turn stopped. Ask again and pick one of the options.";

let unkeyedToolSeq = 0;
/** A synthetic id for a `tool_call` without `toolCallId`, paired FIFO with the first terminal update. */
function nextUnkeyedToolId(current: AcpTurn): string {
  const id = `acp-tool-unkeyed-${++unkeyedToolSeq}`;
  current.unkeyedToolIds.push(id);
  return id;
}

interface SessionPoolContext {
  support: AcpSupport;
  input: DriverCreateInput<AcpConfig>;
  sessions: Map<string, AcpSession>;
  active: ReadonlyMap<string, AcpTurnOwner>;
  clocks: ReadonlyMap<string, TurnStartClock>;
  sessionAllows: Map<string, Set<string>>;
  sessionCommands: AcpSessionCommandsTracker;
  emit(event: RuntimeEvent): void;
  base(threadId: string, turnId: string): Pick<RuntimeEvent, "eventId" | "provider" | "threadId" | "turnId" | "createdAt">;
  endBackground(threadId: string, session: AcpSession): void;
  settle(threadId: string, session: AcpSession, ok: boolean, stopReason: string | null): void;
  noteManualCompaction(): void;
}

export function createAcpSessionPool(context: SessionPoolContext) {
  const { support, input, sessions, active, clocks, sessionAllows, sessionCommands, emit, base, endBackground, settle, noteManualCompaction } = context;
  const { instanceId } = input;
  const nativeLogMessage = (msg: any): unknown => acpNativeLogMessage(msg, support.sanitizeToolPayload === true);
  const hosts = new Set<AcpHost>(), signIn = new SignInRequests(support, instanceId);
  const refuse = (msg: any, send: (obj: unknown) => void) => {
    if (refuseAcpElicitation(msg, support.elicitation, send)) return;
    const question = questionRequestFor(support.questionRequests, msg.method);
    send(msg.method === "session/request_permission"
      ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
      : question ? { jsonrpc: "2.0", id: msg.id, result: question.cancelled } : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  };
  const sharedHost = (hostKey: string | null, threadId: string, cwd: string): AcpHost | null => {
    if (hostKey === null) return null;
    for (const host of hosts) if (host.key === hostKey && host.accepts(SHARED_SESSIONS_MAX, SHARED_SESSIONS_LIFETIME, threadId, cwd)) return host;
    return null;
  };
  const drainHosts = (hostKey: string | null) => {
    if (hostKey === null) return;
    for (const host of hosts) if (host.key === hostKey) host.draining = true;
  };
  const hostFor = (threadId: string, launch: { command: string; ro?: readonly string[]; rw?: readonly string[] }, argv: string[], env: Record<string, string | undefined>, cwd: string,
    hostKey: string | null, freshHost = false): AcpHost => {
    const running = freshHost ? null : sharedHost(hostKey, threadId, cwd);
    if (running) return running;
    const child = spawnCli(launch.command, argv, { cwd, env, stdio: ["pipe", "pipe", "pipe"], box: { allowEnv: spawnAllowEnv(input.environment, env, support.credentialEnv), botThreads: hostKey !== null, ro: launch.ro, rw: launch.rw, engine: support.driverKind } }, "bot");
    const host = new AcpHost(child, hostKey, { source: support.nativeSource, logMessage: nativeLogMessage, unrouted: refuse, promptCompletion: support.promptCompletion });
    hosts.add(host); signIn.watch(host); if (support.stderrFailure) watchStderrFailure(host, support.stderrFailure);
    child.once("close", () => hosts.delete(host));
    child.once("error", () => hosts.delete(host));
    return host;
  };

  const openSession = (
    threadId: string,
    launch: { command: string; args?: string[]; ro?: readonly string[]; rw?: readonly string[] },
    argv: string[],
    env: Record<string, string | undefined>,
    cwd: string,
    contractKey: string,
    hostKey: string | null,
    freshHost = false,
  ): AcpSession => {
    const commandCwd = permissionLaunchCwd(cwd);
    const host = hostFor(threadId, launch, argv, env, cwd, hostKey, freshHost);
    const acp = host.link(threadId, cwd); const toolCalls = new Map<string, Record<string, any>>();
    const send = (obj: unknown) => acp.send(obj); const nodeVersion = support.minNodeVersion ? readNodeVersion(env) : undefined;

    const isRevoked = (current: AcpTurn) => current.state.stopped || current.state.settled || session.closing;
    const handleServerRequest = (msg: any, current: AcpTurn) => {
      if (isRevoked(current)) return refuse(msg, send);
      current.state.startupActivity = true; if (current.state.promptSent) current.acknowledge();
      if (msg.method === "fs/read_text_file" || msg.method === "fs/write_text_file") {
        void answerClientFileRequest(msg, { send, cwd, enabled: support.clientFileSystem, readRoots: () => support.clientReadRoots?.(current.turn, { instanceId, sessionId: acp.sessionId }) });
        return;
      }
      if (openAcpElicitation(msg, support, current, send, emit, () => base(threadId, current.turnId))) return;
      const question = questionRequestFor(support.questionRequests, msg.method);
      if (question) return openQuestionRequest(msg, question, current, send, emit, () => base(threadId, current.turnId));
      if (msg.method !== "session/request_permission") {
        return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
      }
      const params = support.permissionRequest ? support.permissionRequest(msg.params ?? {}, toolCalls) : msg.params ?? {};
      current.flushAssistantText();
      if (isRevoked(current)) return refuse(msg, send);
      const options: Array<{ optionId?: string; kind?: string; name?: string }> = Array.isArray(params.options) ? params.options : [];
      const optionFor = (want: "allow" | "reject") =>
        options.find((o) => o.kind === `${want}_once` && typeof o.optionId === "string")?.optionId
          ?? options.find((o) => String(o.kind ?? "").startsWith(want) && typeof o.optionId === "string")?.optionId
          ?? null;
      const optionAlways = options.find((o) => o.kind === "allow_always" && typeof o.optionId === "string")?.optionId ?? null;
      const cancelled = { outcome: { outcome: "cancelled" } };
      const missing = (want: string) =>
        emit({
          ...base(threadId, current.turnId),
          type: "runtime.error",
          message: `${support.displayName} offered no "${want}" permission option — cancelling the request instead of guessing`,
        });

      const toolCall = params.toolCall ?? {};
      const isQuestion = String(toolCall.toolCallId ?? "").startsWith("interaction_");
      if (acpMayAnswerAlone({ agentSaysAlone: support.allowsAlone?.(instanceId, current.turn, toolCall, session.sessionConfigResult) === true, fullAuto: current.turnConfig.fullAuto, approvalMode: current.turn.approvalMode, isQuestion, rawInput: toolCall.rawInput })) {
        const allow = optionFor("allow");
        if (!allow) missing("allow");
        return send({ jsonrpc: "2.0", id: msg.id, result: allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled });
      }
      const kind = String(toolCall.kind ?? ""), shown = isQuestion ? toolCall : current.toolDetails.merged(toolCall);
      const operationKey = isQuestion || current.controlsHost ? null : acpSessionOperationKey(toolCall);
      if (operationKey && acpAnswersAlone(toolCall.rawInput) && sessionAllows.get(threadId)?.has(operationKey)) {
        const allow = optionFor("allow");
        if (allow) {
          return send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: allow } } });
        }
      }
      const mcpTitle = !isQuestion && !/^(?:execute|edit|delete|move)$/.test(kind) && typeof toolCall.title === "string" && /^mcp__[\w-]+__[\w.-]+$/.test(toolCall.title) ? toolCall.title : undefined;
      const tool = mcpTitle ?? (kind === "execute" ? "shell" : kind === "edit" ? "edit" : kind || "tool");
      const isShellCommand = !isQuestion && kind === "execute" && !/^mcp(?:__|[.:])/i.test(String(toolCall.title ?? ""));
      const rawSummary = String(shown.rawInput?.command ?? shown.rawInput?.CommandLine ?? shown.title ?? tool);
      const justification = shown.rawInput?.justification;
      const summary = redactSecretsInText(rawSummary, current.turn.botId).slice(0, isQuestion ? MAX_QUESTION_TEXT : COMMAND_SUMMARY_MAX)
        + (!isQuestion && typeof justification === "string" ? `\nReason: ${redactSecretsInText(justification, current.turn.botId).slice(0, 300)}` : "");
      const labels = isQuestion
        ? options.map(({ name }) => typeof name === "string" ? redactSecretsInText(name.trim(), current.turn.botId) : "")
        : [];
      const questionChoices = labels.filter(Boolean);
      const askQuestions = isQuestion && questionChoices.length
        // An ACP question answers with one of its option ids, never free text.
        ? parseAskQuestions({ questions: [{ question: summary, options: questionChoices, custom: false }] }) ?? undefined
        : undefined;
      const requestId = newId();
      const finish = (
        behavior: string,
        source: "user" | "timeout" | "system" = "user",
        message?: string,
        always?: boolean,
      ): RequestOutcome => {
        if (source === "user" && isRevoked(current)) return "unavailable";
        if (!current.asks.delete(requestId)) return "unavailable";
        clearTimeout(timer);
        const want = behavior === "allow" ? "allow" : "reject";
        const forSession = want === "allow" && always === true && !isQuestion && !current.controlsHost;
        const picked = askQuestions
          ? questionAnswersByQuestion(message ?? "", askQuestions)[askQuestions[0]!.question] ?? message
          : message;
        const named = isQuestion && behavior === "answer"
          ? options.filter((option, index) => option.optionId === picked || parseChoices([labels[index]], 1)?.[0] === picked)
          : [];
        const optionId = behavior === "cancel"
          ? null
          : isQuestion
            ? named.length === 1 && typeof named[0].optionId === "string" ? named[0].optionId : null
            : forSession
              ? optionAlways ?? optionFor("allow")
              : optionFor(want);
        if (forSession && !optionAlways && optionId && operationKey) {
          const remembered = sessionAllows.get(threadId) ?? new Set<string>();
          remembered.add(operationKey);
          sessionAllows.set(threadId, remembered);
        }
        if (behavior !== "cancel" && !optionId) {
          if (!isQuestion) missing(want);
          else if (behavior === "answer") {
            emit({ ...base(threadId, current.turnId), type: "runtime.error", message: QUESTION_NO_MATCH_NOTE });
          }
        }
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: optionId ? { outcome: { outcome: "selected", optionId } } : cancelled,
        });
        // ACP means "cancelled" only while cancelling the prompt turn, so an agent may then wait for
        // session/cancel (Antigravity does): end the turn.
        if (!optionId && behavior !== "cancel" && session.current === current) active.get(threadId)?.interrupt();
        emit({
          ...base(threadId, current.turnId),
          type: "request.resolved",
          requestId,
          behavior: optionId && isQuestion ? "answer" : optionId && behavior === "allow" ? "allow" : "deny",
          source: optionId ? source : "system",
          approvalScope: current.controlsHost ? "local-computer" : undefined,
        });
        return !optionId ? "rejected" : isQuestion ? "answered" : behavior === "allow" ? "allowed-once" : "rejected";
      };
      const timer = setTimeout(() => {
        emit({ ...base(threadId, current.turnId), type: "runtime.error", message: DENY_TIMEOUT_NOTE });
        finish("deny", "timeout");
      }, 15 * 60_000);
      timer.unref?.(); current.asks.set(requestId, finish);
      emit({
        ...base(threadId, current.turnId),
        type: "request.opened",
        requestId,
        requestType: isQuestion ? "question" : "permission",
        tool,
        ...(isQuestion ? { summary } : permissionSummary(tool, rawSummary, summary)),
        ...acpShellRequest(isShellCommand, isQuestion ? undefined : toolCall.rawInput, commandCwd), ...(!isQuestion && acpReadPaths(toolCall) ? { reads: acpReadPaths(toolCall) } : {}),
        requiresExplicitApproval: isShellCommand && (
          toolCall.rawInput?.dangerouslyDisableSandbox === true || toolCall.rawInput?.sandbox_permissions === "require_escalated"
        ) || undefined,
        choices: askQuestions?.[0]?.options.map(option => option.label) ?? (isQuestion ? questionChoices : undefined),
        ...(askQuestions ? { questions: askQuestions } : {}),
        approvalScope: current.controlsHost ? "local-computer" : undefined,
        allowSession: !isQuestion && !current.controlsHost ? true : undefined,
      });
    };

    const filterUpdate = support.updateFilter?.(toolCalls);
    const handleNotification = (msg: any) => {
      // Vendor side-channels (grok's `_x.ai/*`) are only teed to the native log, beside a driver's lines for the chat.
      if (grokCompactCompleted(msg)) { if (session.current?.state.promptSent) { session.current.state.usageCompacted = true; if (session.sessionId) deletePromptSplitReceipt(support.driverKind, JSON.stringify([threadId, session.sessionId])); emit({ ...base(threadId, session.current.turnId), type: "context.compacted" }); } return; }
      if (msg.method !== "session/update") { const message = session.current && support.chatNotice?.(msg); if (message) emit({ ...base(threadId, session.current!.turnId), type: "runtime.notice", message }); return; }
      const p = msg.params ?? {};
      if (p._meta?.isReplay === true) return;
      if (acpCompactionUpdate(p.update)) { if (session.current?.state.promptSent) { session.current.state.usageCompacted = true; if (session.sessionId) deletePromptSplitReceipt(support.driverKind, JSON.stringify([threadId, session.sessionId])); emit({ ...base(threadId, session.current.turnId), type: "context.compacted" }); } return; }
      if (sessionCommands.receive(threadId, session, p.sessionId, p.update, session.current?.turnId)) { if (advertisesCompact(session.commands)) noteManualCompaction(); return; }
      const updatedModeId = currentModeUpdateId(p.update); if (updatedModeId && (!p.sessionId || p.sessionId === session.sessionId)) { session.modeVersion += 1; session.appliedConfig.clear(); session.sessionConfigResult = { ...withSessionMode(session.sessionConfigResult, updatedModeId), notifiedModeId: updatedModeId }; return; }
      const current = session.current;
      if (p.update?.sessionUpdate === "config_option_update" && (support.modelVariants || (!current && support.selectModel))) {
        return receiveConfigOptionUpdate(session, p.sessionId, p.update);
      }
      if (current && ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"].includes(p.update?.sessionUpdate)) {
        current.state.startupActivity = true; if (current.state.promptSent) { current.acknowledge(); clocks.get(current.turnId)?.firstUpdate(Date.now()); }
      }
      if (!current || !current.state.promptSent) return void (!current && support.backgroundWork?.wakes(p.update, Date.now() - (session.settledAt ?? 0)) && endBackground(threadId, session));
      const raw = p.update ?? {}; const filtered = filterUpdate ? filterUpdate(raw, typeof p.sessionId === "string" ? p.sessionId : undefined) : raw;
      const u = observeAcpTurnUpdate(current.observer, filtered, typeof p.sessionId === "string" ? p.sessionId : session.sessionId, p);
      trackSuppressedToolUpdate(current, raw, filtered, u, Boolean(support.trackFilteredTools)); if (!u || (u.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string" && current.steering?.swallow(u.content.text))) return;
      const finished = u.status === "completed" || u.status === "failed";
      const toolEnded = (itemId: string | undefined) => {
        for (const event of acpToolEndEvents({ ...u, ...current.toolDetails.merged(u) }, itemId, current.endedToolIds, { ids: current.ownScreenToolIds, servers: current.ownScreen }, support.toolMedia && ((update) => support.toolMedia!(update, { env, cwd })))) {
          trackToolEndShown(current.state);
          emit({ ...base(threadId, current.turnId), ...event });
        }
      };
      switch (u.sessionUpdate) {
        case "agent_message_chunk": {
          const content = u.content;
          const delta = content?.text;
          if (content?.type === "image" && typeof content.data === "string" && content.data) {
            current.flushAssistantText();
            trackAssistantImage(current.state);
            emit({
              ...base(threadId, current.turnId),
              type: "item.completed",
              itemType: "assistant_image",
              data: content.data,
              alt: "Generated image",
            });
          } else if (typeof delta === "string" && delta) {
            const messageId = typeof u.messageId === "string" ? u.messageId : null;
            if (support.resendsReasoningReply && messageId && messageId === current.state.textMessageId
                && isHermesReasoningReplay(delta, current.state.text)) break;
            current.state.textMessageId = messageId;
            const streamed = receiveText(current.state, delta, support.replyFailure);
            const trimmed = current.state.text.trimStart();
            if (streamed && !trimmed.startsWith("<SYSTEM_MESSAGE") &&
                !trimmed.startsWith("The following is a <SYSTEM_MESSAGE") &&
                !trimmed.startsWith("<SYSTEM_NOTIFICATION")) {
              emit({ ...base(threadId, current.turnId), type: "content.delta", streamKind: "assistant_text", delta: streamed });
            }
          }
          break;
        }
        case "agent_thought_chunk": {
          const delta = u.content?.text;
          if (typeof delta === "string" && delta) trackThoughtAfterTool(current.state);
          if (typeof delta === "string" && delta) emit({ ...base(threadId, current.turnId), type: "content.delta", streamKind: "reasoning_text", delta });
          break;
        }
        case "tool_call": {
          if (raw.sessionUpdate === "tool_call") current.flushAssistantText();
          trackRunningTool(current, u, "pending"); current.toolDetails.record(u, true);
          // ACP can send a tool_call already marked completed or failed (e.g. on a denied permission) with no
          // tool_call_update after it.
          const itemId = (typeof u.toolCallId === "string" && u.toolCallId) ? u.toolCallId
            : finished ? `acp-tool-unkeyed-${++unkeyedToolSeq}` : nextUnkeyedToolId(current);
          emit({ ...base(threadId, current.turnId), type: "item.started", itemType: "tool", itemId, ...current.toolItems.start(itemId, u, cwd) });
          if (isOwnScreenToolName(u.title, current.ownScreen)) current.ownScreenToolIds.add(itemId); if (finished) toolEnded(itemId);
          break;
        }
        case "tool_call_update": {
          trackRunningTool(current, u); current.toolDetails.record(u);
          const itemId = (typeof u.toolCallId === "string" && u.toolCallId) ? u.toolCallId : undefined;
          if (itemId && isOwnScreenToolName(u.title, current.ownScreen)) current.ownScreenToolIds.add(itemId);
          const updated = itemId ? current.toolItems.update(itemId, current.toolDetails.merged(u), current.endedToolIds, cwd, u.status) : null;
          if (updated) emit({ ...base(threadId, current.turnId), ...updated });
          if (finished) toolEnded(itemId ?? current.unkeyedToolIds.shift());
          break;
        }
        case "usage_update":
        case "session_info_update":
        case "plan": {
          const report = readSessionReport(u, p._meta, current.state, session);
          if (report.compacted) { current.flushAssistantText(); if (session.sessionId) deletePromptSplitReceipt(support.driverKind, JSON.stringify([threadId, session.sessionId])); emit({ ...base(threadId, current.turnId), type: "context.compacted" }); }
          if (report.context) emit({ ...base(threadId, current.turnId), type: "thread.token-usage.updated", input: 0, output: 0, ...report.context });
          if (!report.step) break;
          current.flushAssistantText();
          const itemId = `plan-${newId()}`;
          emit({ ...base(threadId, current.turnId), type: "item.started", itemType: "tool", itemId, ...report.step });
          emit({ ...base(threadId, current.turnId), type: "item.completed", itemType: "tool", itemId, ok: true });
          break;
        }
      }
      for (const live of [acpToolProgress(u), acpToolOutput(u)]) if (live) emit({ ...base(threadId, current.turnId), ...live });
    };

    const session: AcpSession = {
      child: host.child,
      host,
      acp,
      launch,
      env,
      cwd,
      contractKey,
      sessionKey: null,
      get sessionId() { return acp.sessionId; },
      set sessionId(id: string | null) { acp.sessionId = id; },
      sessionConfigResult: null, modeVersion: 0,
      get initResult() { return host.initResult; },
      set initResult(result: any) { host.initResult = result; },
      get authenticated() { return host.authenticated; },
      set authenticated(done: boolean) { host.authenticated = done; },
      idleTimer: null, appliedConfig: new AppliedConfig(),
      closing: false,
      dead: false,
      get stderr() { return host.stderrTail.text; },
      current: null,
    };
    acp.inbound = {
      request: (msg) => {
        const current = session.current;
        if (!current || isRevoked(current)) refuse(msg, send);
        else handleServerRequest(msg, current);
      },
      notification: handleNotification,
      busy: () => Boolean(session.current?.asks.size || session.current?.runningTools.size),
      error: (e) => {
        session.dead = true;
        const current = session.current;
        if (!current || current.state.cancelling) return;
        emit({ ...base(threadId, current.turnId), type: "runtime.error", ...describeSpawnFailure(e, launch.command, cwd),
          ...(!current.state.promptSent ? { unsent: true as const } : {}) });
        settle(threadId, session, false, "spawn_error");
      },
      exit: function exit(code, signal, found?: string | null) {
        session.dead = true;
        if (nodeVersion && found === undefined) return void nodeVersion.then((version) => exit(code, signal, version ?? null));
        const current = session.current;
        if (current?.state.cancelling) return;
        if (current) {
          if (!current.state.stopped) emit({ ...base(threadId, current.turnId), type: "runtime.error",
            ...exitBeforeResult(support.displayName, code, signal, session.stderr, support.minNodeVersion, found, session.host.startRefused),
            ...(!current.state.promptSent ? { unsent: true as const } : {}) });
          settle(threadId, session, current.state.stopped, current.state.stopped ? "cancelled" : "exit_before_result");
        } else if (sessions.get(threadId) === session) {
          sessions.delete(threadId); sessionCommands.clear(threadId);
        }
      },
    };
    return session;
  };

  return { openSession, sharedHost, drainHosts, signIn };
}
