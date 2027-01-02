import { basename } from "node:path";
import { workOrigin } from "../peer-provenance.ts";
import { renderRecall } from "../recall.ts";
import { verifiedSkillRevision } from "../skills.ts";
import { taskRuleReminder } from "../skills-index.ts";
import type { Message } from "../store.ts";
import { inspectOutput, type CheckedFile } from "./task-file.ts";

export type TaskCheck = { botId: string; threadId: string; requestId: string; root?: string; rule: boolean; json: boolean; output?: string };

export function taskCheck(botId: string, threadId: string, requestId: string, text: string, root: string | undefined, json: boolean): TaskCheck | undefined {
  const rule = Boolean(taskRuleReminder(text)) && /\b(?:skill|rules?|procedure|checklist|format|threshold)\b/i.test(text);
  const outputs = new Set(text.slice(0, 4000).match(/(?<![\w./\\-])[\w-]+\.(?:csv|json)\b/gi));
  const output = root && outputs.size === 1 && /\b(?:create|write|save|start|complete|finish|verify|generate|export|update|read)\b/i.test(text)
    ? [...outputs][0] : undefined;
  return rule || json || output ? { botId, threadId, requestId, root, rule, json, output } : undefined;
}

function ruleIssue(check: TaskCheck, messages: readonly Message[]): string | undefined {
  const start = messages.findLastIndex(m => m.id === check.requestId);
  const cards = start < 0 ? [] : messages.slice(start + 1).filter(m => {
    const proposal = m.card?.skillRequest;
    return proposal && !proposal.postTurnReview && proposal.botId === check.botId && proposal.threadId === check.threadId &&
      (proposal.action === "create" || proposal.action === "update");
  });
  if (!cards.length) return "I couldn't verify a saved skill for this request. Don't rely on this rule in future chats yet.";
  const seen = new Set<string>();
  for (const { card } of cards.reverse()) {
    const skill = card!.skillRequest!;
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    if (!card!.answered) return "The rule is pending approval. It isn't active yet.";
    if (card!.answered !== "allow" || !skill.sha256) return "The proposed rule wasn't approved.";
    const saved = verifiedSkillRevision(check.botId, skill.name, skill.stagedId, skill.sha256, skill.referencesSha256);
    if (!saved) return "The installed skill no longer matches the approved revision. Check it before relying on this rule.";
    if (!saved.enabled) return "The skill was saved but is disabled.";
  }
}

export function checkOutcome(check: TaskCheck, reply: string, messages: () => readonly Message[]): { issue?: string; checkedFile?: CheckedFile } {
  if (check.rule && /\b(?:saved|updated|stored|remembered|i['’]ll remember|i will remember|enabled|applied|done|got it)\b/i.test(reply)) {
    const issue = ruleIssue(check, messages());
    if (issue) return { issue };
  }
  let claims: Record<string, unknown> | undefined;
  if (check.json || reply.trimStart().startsWith("{")) {
    try {
      const data: unknown = JSON.parse(reply);
      if (data && typeof data === "object" && !Array.isArray(data)) claims = data as Record<string, unknown>;
    } catch {
      if (check.json) return { issue: "The final reply isn't valid JSON." };
    }
  }
  if (check.output && check.root) {
    let path = typeof claims?.path === "string" ? claims.path : undefined;
    if (path === undefined && !claims) {
      const paths = new Set<string>();
      const mentions = reply.slice(0, 4096).matchAll(/\x60([^\x60\r\n]+\.(?:csv|json))\x60|[^\s"'<>\x60()[\]]+\.(?:csv|json)\b/gi);
      for (const match of mentions) {
        const name = match[1] ?? match[0];
        if (basename(name) === check.output) paths.add(name);
      }
      if (paths.size > 1) paths.delete(check.output);
      if (paths.size > 1) return { issue: "The reply names multiple paths for the requested output." };
      path = paths.values().next().value;
    }
    if (!path && claims && ("content" in claims || "bytes" in claims || "rows" in claims || "sha256" in claims)) {
      const history = messages();
      const index = history.findLastIndex(m => m.id === check.requestId);
      const prior = history.slice(Math.max(0, index - 120), Math.max(0, index)).findLast(m => m.checkedFile || m.compaction?.fresh);
      path = prior?.checkedFile && basename(prior.checkedFile.path) === check.output ? prior.checkedFile.path : check.output;
    }
    if (path && basename(path) === check.output) {
      const result = inspectOutput(check.root, path, claims);
      return { checkedFile: result.file, issue: result.issue };
    }
    if (claims && typeof claims.path === "string") return { issue: "The reported file name differs from the requested output." };
  }
  return {};
}

export function resumeProgress(text: string, requestId: string, root: string | undefined, messages: () => readonly Message[], turnText = ""): string {
  if (!/^\s*(?:please\s+)?(?:resume|continue|pick up where|finish (?:the|that|this)|keep going)\b/i.test(text)) return "";
  const path = messages();
  const end = path.findLastIndex(m => m.id === requestId);
  if (end <= 0) return "";
  const recent = path.slice(Math.max(0, end - 120), end);
  const start = recent.findLastIndex(m => m.role === "user" || m.compaction?.fresh === true);
  const request = recent[start];
  if (!request?.text || request.kind !== "text" || workOrigin(request).kind !== "user" || request.origin !== "client" || request.fromApp || request.via || request.automation) return "";
  return requestProgress(request, root, recent.slice(start + 1), turnText);
}

export function requestProgress(request: Message, root: string | undefined, progress: readonly Message[], turnText = ""): string {
  if (!request.text) return "";
  const steps = progress.flatMap(({ tool }) => tool && !tool.setup && /^[\w.-]{1,64}$/.test(tool.name)
    ? [tool.name + (tool.ok === undefined ? " unconfirmed" : tool.ok ? " succeeded" : " failed")] : []).slice(-8);
  const previous = progress.findLast(m => m.checkedFile)?.checkedFile;
  const info = turnText.includes(request.text) ? [] : ["Prior request: " + request.text.slice(0, 800)];
  if (steps.length) info.push("Recent tool outcomes: " + steps.join(", "));
  if (root && previous) {
    const now = inspectOutput(root, previous.path);
    info.push("Output " + previous.path + ": " + (now.issue ?? (now.file?.sha256 === previous.sha256 ? "unchanged" : "changed since last check")) +
      (now.rows !== undefined ? ", data rows " + now.rows : ""));
  }
  if (!info.length) return "";
  const note = renderRecall([{ source: "conversation", label: "Previous progress in this thread", at: request.at, snippet: info.join("\n"), literal: true }], 2400);
  return note ? "Recheck mutable state before resuming. Use the latest approved rules. Never repeat a side effect with an uncertain result without checking it first.\n" + note.text : "";
}

export function settleTask(check: TaskCheck | undefined, reply: string, messages: () => readonly Message[]): Pick<Message, "text" | "checkedFile" | "turnSucceeded"> {
  if (!check) return {};
  try {
    const { issue, checkedFile } = checkOutcome(check, reply, messages);
    if (!issue) return checkedFile ? { checkedFile } : {};
    return { turnSucceeded: false, text: check.json ? JSON.stringify({ verification_error: issue }) : "Verification failed. " + issue + "\n\nUnverified reply\n" + reply };
  } catch {
    const issue = "The server could not verify this result.";
    return { turnSucceeded: false, text: check.json ? JSON.stringify({ verification_error: issue }) : issue + "\n\nUnverified reply\n" + reply };
  }
}
