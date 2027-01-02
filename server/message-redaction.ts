import { redactParams, redactSecrets, redactSecretsInText } from "./redact.ts";
import { scrubbedSkillBatch, scrubbedSkillRequest } from "./skill-request-card.ts";
import type { ProfileRequestChanges } from "../shared/profile-request.ts";
import type { OptionCardData, WireMessage } from "../shared/wire.ts";
import type { SubagentRecord } from "../shared/subagents.ts";

/** Bot-authored text is scrubbed of secrets before it is stored (the transcript replays into every rebuild); what the
 * user typed stays as typed. `botId` names whose text it is, so a Vault value kept to other bots stays out of it. */
export function redactBotAuthored<T extends Omit<WireMessage, "id" | "at"> & { at?: number }>(message: T, botId?: string): T {
  if (message.role !== "bot") return message;
  const clean = (text: string) => redactSecretsInText(text, botId);
  const cleanParams = <P extends Record<string, string | number>>(params: P): P => redactParams(params, botId);
  const out = { ...message };
  if (out.dataResult) out.dataResult = {
    ...out.dataResult,
    title: clean(out.dataResult.title),
    ...(out.dataResult.sql === undefined ? {} : { sql: clean(out.dataResult.sql) }),
  };
  if (typeof out.text === "string") out.text = clean(out.text);
  if (out.subagent) out.subagent = redactSecrets(out.subagent, botId) as SubagentRecord;
  if (out.textParams) out.textParams = cleanParams(out.textParams);
  if (out.compaction) out.compaction = { ...out.compaction, summary: clean(out.compaction.summary) };
  if (out.tool) {
    out.tool = { ...out.tool };
    for (const field of ["name", "summary", "displaySummary", "input", "output", "label", "problem", "spoken"] as const) {
      if (typeof out.tool[field] === "string") out.tool[field] = clean(out.tool[field]);
    }
    if (out.tool.nameParams) out.tool.nameParams = cleanParams(out.tool.nameParams);
    if (out.tool.summaryParams) out.tool.summaryParams = cleanParams(out.tool.summaryParams);
    if (out.tool.whose) out.tool.whose = { person: clean(out.tool.whose.person), app: clean(out.tool.whose.app) };
    if (out.tool.step) {
      out.tool.step = {
        ...out.tool.step,
        target: clean(out.tool.step.target),
        ...(out.tool.step.detail !== undefined ? { detail: clean(out.tool.step.detail) } : {}),
      };
    }
  }
  if (out.routineRun) {
    const routineRun = { ...out.routineRun };
    routineRun.routineName = clean(routineRun.routineName);
    if (routineRun.summary) routineRun.summary = clean(routineRun.summary);
    if (routineRun.error) routineRun.error = clean(routineRun.error);
    out.routineRun = routineRun;
  }
  if (out.goalRun) {
    out.goalRun = {
      ...out.goalRun,
      goal: clean(out.goalRun.goal),
      coordinatorName: clean(out.goalRun.coordinatorName),
      detail: out.goalRun.detail ? clean(out.goalRun.detail) : undefined,
      ...(out.goalRun.detailParams ? { detailParams: cleanParams(out.goalRun.detailParams) } : {}),
    };
  }
  if (out.call?.title) out.call = { ...out.call, title: clean(out.call.title) };
  if (out.call?.spoken) out.call = { ...out.call, spoken: out.call.spoken.map((line) => ({ ...line, text: clean(line.text) })) };
  if (out.card) {
    const card = { ...out.card } as OptionCardData & { summary?: string };
    card.title = clean(card.title);
    if (typeof card.subtitle === "string") card.subtitle = clean(card.subtitle);
    if (card.summaryParams) card.summaryParams = cleanParams(card.summaryParams);
    if (typeof card.summary === "string") card.summary = clean(card.summary);
    if (typeof card.held === "string") card.held = clean(card.held);
    if (typeof card.answeredText === "string") card.answeredText = clean(card.answeredText);
    if (card.commandAllowlist && (
      clean(card.commandAllowlist.command) !== card.commandAllowlist.command ||
      clean(card.commandAllowlist.cwd) !== card.commandAllowlist.cwd
    )) delete card.commandAllowlist;
    if (card.questionRequest) {
      card.questionRequest = {
        ...card.questionRequest,
        questions: card.questionRequest.questions.map((question) => ({
          ...question,
          question: clean(question.question),
          ...(question.header ? { header: clean(question.header) } : {}),
          options: question.options.map((option) => ({
            ...option,
            label: clean(option.label),
            ...(option.description ? { description: clean(option.description) } : {}),
          })),
        })),
      };
    }
    if (card.routineRequest) {
      const operation = card.routineRequest.operation;
      card.routineRequest = {
        ...card.routineRequest,
        operation: operation.action === "create"
          ? {
              ...operation,
              routine: {
                ...operation.routine,
                name: clean(operation.routine.name),
                instructions: clean(operation.routine.instructions),
              },
            }
          : operation.action === "update"
            ? {
                ...operation,
                changes: {
                  ...operation.changes,
                  ...(typeof operation.changes.name === "string"
                    ? { name: clean(operation.changes.name) }
                    : {}),
                  ...(typeof operation.changes.instructions === "string"
                    ? { instructions: clean(operation.changes.instructions) }
                    : {}),
                },
              }
            : { ...operation },
      };
    }
    if (card.skillRequest) card.skillRequest = scrubbedSkillRequest(card.skillRequest);
    if (card.skillBatch) card.skillBatch = scrubbedSkillBatch(card.skillBatch);
    if (card.profileRequest) {
      const scrubChanges = (changes: ProfileRequestChanges): ProfileRequestChanges => {
        const out = { ...changes };
        for (const [key, value] of Object.entries(changes)) {
          if (typeof value === "string") (out as Record<string, string | boolean>)[key] = clean(value);
        }
        return out;
      };
      card.profileRequest = {
        ...card.profileRequest,
        targetName: clean(card.profileRequest.targetName),
        reason: clean(card.profileRequest.reason),
        before: scrubChanges(card.profileRequest.before),
        changes: scrubChanges(card.profileRequest.changes),
      };
    }
    out.card = card;
  }
  if (out.connector) {
    out.connector = {
      ...out.connector,
      label: clean(out.connector.label),
      description: clean(out.connector.description),
      error: out.connector.error ? clean(out.connector.error) : undefined,
    };
  }
  if (out.secret) {
    out.secret = {
      ...out.secret,
      label: clean(out.secret.label),
      description: clean(out.secret.description),
      ...(out.secret.descriptionParts ? { descriptionParts: {
        ...out.secret.descriptionParts,
        reason: clean(out.secret.descriptionParts.reason),
        bot: clean(out.secret.descriptionParts.bot),
      } } : {}),
      ...(out.secret.reason !== undefined ? { reason: clean(out.secret.reason) } : {}),
      error: out.secret.error ? clean(out.secret.error) : undefined,
    };
  }
  if (out.signIn) {
    out.signIn = {
      ...out.signIn,
      reason: out.signIn.reason ? clean(out.signIn.reason) : undefined,
      error: out.signIn.error ? clean(out.signIn.error) : undefined,
    };
  }
  return out;
}
