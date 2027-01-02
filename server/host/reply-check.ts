import { createHash } from "node:crypto";
import { narrowsNativeTools } from "../../shared/tool-scope.ts";
import type { HostTurnResult } from "../coordinator.ts";
import type { Decider } from "../decider/index.ts";
import { requestProgress, settleTask, type TaskCheck } from "../harness/task-outcome.ts";
import { supportsReadOnlyFollowup } from "../runtime/capabilities.ts";
import { requestNeedsInput } from "../guarded-requests.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { redactSecretsInText } from "../redact.ts";
import type { Assignment, RunResult, TurnEvidence } from "../runtime/types.ts";
import type { SideJobs } from "../side-jobs.ts";
import type { Message, Store } from "../store.ts";
import { trackedRequestCompletion } from "./direct-request-result.ts";
import { decideReply, resumeNote, verifyReply } from "./resume-request.ts";
import { toolReceipt } from "./result-check.ts";

interface Host {
  snapshot(root: Assignment): { scope: unknown; path: Message[]; check?: TaskCheck } | undefined;
  text(root: Assignment, prompt: string, signal: AbortSignal): Promise<string | undefined>;
  decider?: Pick<Decider, "choose">;
  settle(thread: string, source: string, turn: string): boolean;
}

const uncertain = /\b(?:sending|delivery pending|(?:delivery|outcome|status)[ _]unknown|unknown (?:delivery|outcome))\b|(?:发送|投递|提交|支付|执行).{0,12}(?:未知|不确定|未确认)|发送中|投递中/iu;
const blocked = /access denied|permission denied|not authorized|missing (?:data|input)|needs input:|please (?:confirm|provide|authorize)|请确认|请提供|无法协助|权限不足|需要授权|数据不足|信息不足|[?？]$/iu;
const action = /^(?:(?:please |can you |could you )?(?:send|pay|post|publish|deploy|restart|submit|delete|run|fix|install)\b|(?:帮我|请|直接)?(?:把.{1,40})?(?:发送|发给|支付|下单|重启|发布|提交|部署|删除|运行|执行|修复))/iu;
const claim = /\b(?:sent|paid|posted|published|deployed|restarted|submitted|deleted|installed|fixed|repaired|uploaded)\b|已(?:经)?(?:发送|支付|发布|部署|重启|提交|删除|安装|修复|上传)|file:\/\/|!\[|\battachment:/iu;
const stop = /\b(?:do not|don['’]t) (?:continue|retry)|^stop[.!]?$|不要(?:继续|重试)|不用继续|取消任务/iu;
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const stalled = (text: string): RunResult => ({ kind: "failed", outcome: "stalled", text });

function verificationError(reply: string) {
  try { return reply.trimStart().startsWith("{") && typeof JSON.parse(reply)?.verification_error === "string"; } catch { return false; }
}

function reasonFor(text: string, evidence?: TurnEvidence) {
  if (/diagnos(?:ed|is only).{0,40}(?:pending|not fixed|not resolved)|只完成了诊断|尚未修复|仍未解决|只定位到/iu.test(text)) return "diagnosis";
  if (uncertain.test(text) || /\b(?:i (?:couldn['’]t|cannot|can't|was unable to)|timed? out|service unavailable|something went wrong|failed to|try again later|error:)|未能完成|无法完成|暂时无法|报错了|失败了|超时了|无法继续|工具不可用|服务不可用/iu.test(text)) return "error";
  if (/^(?:let me |i(?:['’]ll| will|['’]m going to) (?:check|look|try|work|calculate|verify|investigate|keep|start|continue)\b|working on it|one moment|我(?:现在|马上|这就)?(?:先|去|来|正在|继续)|正在(?:处理|查询|检查|分析|计算)|请稍等)[^.!?。\n！？]{0,160}[.!。！…]*$/iu.test(text)) return "progress";
  if (evidence?.errors?.length || (evidence?.okToolCalls ?? 0) < (evidence?.toolCalls ?? 0)) return "tool";
}

function capture(root: Assignment, host: Host) {
  const snapshot = host.snapshot(root), source = snapshot?.path.findLast(row => row.role === "user");
  if (!snapshot || !source?.text || source.id !== root.sourceMessageId || source.kind !== "text" ||
      source.automated || source.steered || source.peerAsk || source.relayed || source.via || source.fromApp ||
      source.requestCancelled || source.aside || source.peopleOnly || source.attachments?.length) return;
  const check = root.evidence?.replyCheck?.taskCheck ?? snapshot.check;
  if (check && (check.requestId !== source.id || check.botId !== root.assignee.botId || check.threadId !== root.assignee.destination.threadId)) return;
  const rows = snapshot.path.slice(snapshot.path.indexOf(source) + 1).filter(row => row.kind !== "digest");
  if (rows.some(row => row.card || row.threadPost || row.peopleOnly || row.attachments?.length || requestNeedsInput(row) ||
    (row.turnId && row.requestMessageId !== source.id))) return;
  const reply = rows.findLast(row => row.role === "bot" && row.kind === "text");
  if (!reply?.text || !reply.turnId || reply.from || reply.roomRequest || (reply.turnSucceeded === false &&
      (!check || !(verificationError(reply.text) || reply.text.startsWith("Verification failed.")))) ||
      (root.evidence?.replyCheck && (!reply.turnTerminal || reply.turnSucceeded === undefined)) ||
      rows.at(-1)?.turnId !== reply.turnId || reply.requestMessageId !== source.id) return;
  const scope = digest([root.id, root.level, root.assignee, snapshot.scope, source.id, source.text]);
  const assessment = settleTask(check, reply.text, () => snapshot.path);
  const issue = assessment.turnSucceeded === false || verificationError(reply.text) || reply.turnSucceeded === false;
  const key = (count = rows.length) => digest([scope, rows.slice(0, count).map(row =>
    [row.id, row.turnId, row === reply && !reply.turnTerminal ? assessment.text ?? row.text : row.text, row.tool])]);
  const failedTools = new Set(rows.flatMap(({ tool }) => tool?.itemId && (tool.ok === false || toolReceipt(tool) === "failed")
    ? [digest([tool.name, tool.input ?? null])] : []));
  return { key, source, rows, failedTools, issue, failed: issue || failedTools.size > 0, check, turn: reply.turnId, request: source.text, previous: reply.text };
}

export function createReplyCheck(host: Host) {
  function select(root: Assignment, answer: string, selectedAt = Date.now()): RunResult | undefined {
    if (!root.sourceMessageId || root.goalRunId || root.restarts || root.level === "custom" || root.assignee.destination.groupId ||
        root.origin.kind !== "person" || root.origin.source !== "chat" || root.requester.kind !== "person") return;
    const context = capture(root, host);
    if (!context?.source.requestPending || context.previous.trim() !== answer.trim() || stop.test(context.request)) return;
    const reason = context.failed ? "tool" : reasonFor(answer.trim(), root.evidence);
    if (context.rows.some(row => row.tool?.itemId && ["blocked", "pending", "uncertain", "partial"].includes(toolReceipt(row.tool) ?? ""))) {
      return stalled("Check the previous outcome or required input before continuing.");
    }
    if (!reason && !/missing (data|input)|权限不足|数据不足/iu.test(answer)) return;
    const unsafe = (line: string) => uncertain.test(line) || blocked.test(line);
    if (root.evidence?.outward?.length || root.evidence?.filesChanged?.length || unsafe(answer) ||
        root.evidence?.errors?.some(unsafe) || context.rows.some(({ tool }) => tool?.itemId &&
          (tool.ok === undefined || unsafe(tool.output ?? "") || /(?:send|post|publish|delete|write|pay|submit|deploy)/iu.test(tool.name)))) {
      return stalled("Check the previous outcome or required input before continuing.");
    }
    if (!reason || action.test(context.request.trim()) || context.request.length + answer.length > 12000) return stalled("Needs input or action.");
    return { kind: "continue", note: `Check the unfinished reply (${reason}).`, text: answer,
      evidence: { ...root.evidence, replyCheck: { key: context.key(), attempt: root.executions + 1, reason, selectedAt, ...(context.check ? { taskCheck: context.check } : {}) } } };
  }

  function receipt(root: Assignment) {
    const context = capture(root, host), check = root.evidence?.replyCheck;
    if (!context || context.issue || !check || context.source.requestPending !== false || root.executions !== check.attempt) return;
    const index = context.rows.findIndex(row => row.turnId === context.turn);
    if (context.key() === check.key || (index > 0 && context.key(index) === check.key)) return context.previous;
  }

  async function finish(root: Assignment, signal: AbortSignal, allowed: () => boolean, now: () => number,
    resume: (note: string) => Promise<HostTurnResult>): Promise<RunResult> {
    const check = root.evidence!.replyCheck!, current = () => !signal.aborted && allowed() ? capture(root, host) : undefined;
    const text = (prompt: string) => host.text(root, prompt, signal);
    try {
      const context = current();
      if (!context?.source.requestPending || context.key() !== check.key || now() - check.selectedAt > 600_000) return stalled("Stale request.");
      const decision = check.dueAt ? "CONTINUE" : await decideReply(check.reason, context.request, context.previous, signal, text, host.decider);
      const live = current();
      if (!live?.source.requestPending || live.key() !== check.key) return stalled("The original request changed.");
      if (decision === "WAIT") return { kind: "continue", note: "Wait briefly before one read-only continuation.", text: context.previous,
        evidence: { replyCheck: { ...check, dueAt: now() + 15_000, attempt: root.executions + 1 } } };
      if (decision !== "CONTINUE" && decision !== "DONE") return stalled("The request needs more input or action.");
      const result = decision === "CONTINUE" ? await resume(resumeNote + "\n" + requestProgress(context.source, context.check?.root, context.rows)) : undefined;
      const next = current();
      if (!next?.source.requestPending || next.key(context.rows.length) !== check.key || claim.test(next.previous) || uncertain.test(next.previous) ||
          (result && (next.turn === context.turn || next.previous.trim() !== result.text.trim() ||
            reasonFor(next.previous) || blocked.test(next.previous)))) return stalled("The continuation made no verified progress.");
      const rows = result ? next.rows.slice(context.rows.length) : next.rows;
      const fresh = new Set(rows.flatMap(({ tool, turnId }) => turnId === next.turn && tool?.itemId && tool.ok === true &&
        (!toolReceipt(tool) || toolReceipt(tool) === "verified") ? [digest([tool.name, tool.input ?? null])] : []));
      if (context.failed && (!result || !fresh.size || [...context.failedTools].some(name => !fresh.has(name)))) return stalled("Missing a matching tool result.");
      const key = next.key();
      if (next.issue || !await verifyReply(context.request, context.previous, rows, result, text) || current()?.key() !== key ||
          !trackedRequestCompletion([next.source, ...next.rows], new Set(), { messageId: next.source.id, turnId: next.turn }) ||
          !host.settle(root.assignee.destination.threadId, next.source.id, next.turn)) return stalled("Could not verify the answer.");
      return { kind: "completed", text: next.previous, evidence: { ...result?.evidence, replyCheck: check } };
    } catch { return stalled("The answer check was interrupted or unavailable."); }
  }
  return { select, finish, receipt };
}

export type ReplyCheck = ReturnType<typeof createReplyCheck>;

export function createLocalReplyCheck({ store, registry, sideJobs, decider, owner, allowed }: {
  decider: Decider; store: Store; registry: ProviderRegistry; sideJobs(): SideJobs;
  owner(thread: string): { stopped?: boolean; messageId?: string; turnId: string | null; taskCheck?: TaskCheck } | undefined;
  allowed(botId: string, threadId: string): boolean;
}) {
  const enabled = new Set(process.env.OMB_FINISH_REQUESTS?.split(",").map(id => id.trim()).filter(id => id && !id.startsWith("routine:")));
  if (!enabled.size) return;
  return createReplyCheck({
    decider,
    snapshot({ assignee: { botId, destination: { threadId } }, sourceMessageId }) {
      if (!enabled.has(botId) || !allowed(botId, threadId)) return;
      const request = owner(threadId);
      if (request && (request.stopped || request.messageId !== sourceMessageId)) return;
      const bot = store.projectBotForTask(botId, threadId), task = store.taskByThread(botId, threadId);
      const instance = bot && registry.get(bot.modelSelection.instanceId);
      if (!bot || bot.checkWork || bot.approvalMode === "custom" || !task || (bot.taskRouting && !task.modelSelection) || task.closedBy || task.archivedAt ||
          task.outside || task.botApi || narrowsNativeTools(bot.toolScope) || !instance?.enabled || !supportsReadOnlyFollowup(instance.driverKind)) return;
      return { path: store.activePath(threadId), check: request?.taskCheck, scope: [bot.modelSelection, bot.taskRouting, bot.taskRoutingTiers, bot.approvalMode, bot.toolScope,
        bot.toolsOff, bot.mcpServers, task.modelSelection, task.approvalMode, task.projectId, task.cwd ?? bot.cwd] };
    },
    async text({ assignee: { botId, destination: { threadId } } }, prompt, signal) {
      const bot = store.projectBotForTask(botId, threadId);
      if (!bot || redactSecretsInText(prompt, botId) !== prompt) return;
      const writer = sideJobs().text("reply-check", botId, { threadId, ownOnly: true, modelSelection: bot.modelSelection });
      return writer?.generateText(prompt, { signal, timeoutMs: 20000, maxOutputTokens: 32 });
    },
    settle(thread, messageId, turnId) {
      const request = owner(thread);
      if (request && (request.stopped || request.messageId !== messageId)) return false;
      if (!store.patchMessage(thread, messageId, { requestPending: false })) return false;
      if (request) request.turnId = turnId;
      return true;
    },
  });
}
