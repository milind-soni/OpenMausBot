import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { ASK_USER_QUESTION_TOOL, formatQuestionAnswers, QUESTION_DISMISS_MESSAGE, type AskQuestion, type ProtocolAskQuestion } from "../../shared/ask-question.ts";
import { EVENTS_DIR, ensureDirs } from "../config.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { claudeAsks, claudeCanUseTool } from "../drivers/claude-asks.ts";
import { codexQuestionReply } from "../drivers/codex-questions.ts";
import { addHeldWordScrubber, HELD_SECRET_MASK } from "../redact.ts";
import { EventBus } from "./bus.ts";
import { requestForPolicy } from "./event-redaction.ts";
import { createQuestionAnswerMap } from "./question-answer-map.ts";

const openedEvent = (over: Partial<Extract<RuntimeEvent, { type: "request.opened" }>>): RuntimeEvent =>
  ({
    eventId: "ev-q-1",
    provider: "claude",
    threadId: "t-q-map",
    createdAt: new Date().toISOString(),
    type: "request.opened",
    requestId: "req-1",
    requestType: "question",
    tool: ASK_USER_QUESTION_TOOL,
    summary: "Question",
    ...over,
  }) as RuntimeEvent;

describe("createQuestionAnswerMap", () => {
  beforeEach(() => {
    ensureDirs();
  });

  afterEach(() => {
    for (const id of ["t-claude-redacted", "t-codex-redacted", "t-ambig"]) {
      rmSync(join(EVENTS_DIR, `${id}.ndjson`), { force: true });
    }
  });
  it("translates redacted question text and option labels back to native text for Claude AskUserQuestion", async () => {
    onTestFinished(addHeldWordScrubber((text) => text.replaceAll("production", HELD_SECRET_MASK)));
    const bus = new EventBus(undefined, undefined, undefined, () => "bot-1");
    const answerMap = createQuestionAnswerMap();
    const seen: Array<Extract<RuntimeEvent, { type: "request.opened" }>> = [];
    bus.subscribe((event) => {
      if (event.type === "request.opened") {
        seen.push(event);
        answerMap.record(event.threadId, event.requestId!, event, requestForPolicy(event));
      }
    });

    const nativeQuestion = "Rotate token=abc123def456ghi789 in production now?";
    const nativeOption = "Use sk-" + "a".repeat(24);
    const asks = claudeAsks({
      onAsk: (ask) => {
        const questions = ask.input.questions as AskQuestion[];
        bus.publish(openedEvent({
          threadId: "t-claude-redacted",
          requestId: ask.id,
          summary: nativeQuestion,
          questions,
        }));
      },
      onResolve: () => {},
    });
    const canUse = claudeCanUseTool(asks);
    const resultPromise = canUse(
      ASK_USER_QUESTION_TOOL,
      {
        questions: [{
          question: nativeQuestion,
          options: [{ label: nativeOption }, { label: "Skip" }],
        }],
      },
      { signal: new AbortController().signal, toolUseID: "tu-redacted-1", requestId: "req-claude-1" },
    );

    await bus.flush();
    expect(seen).toHaveLength(1);
    const delivered = seen[0]!;
    expect(delivered.questions?.[0]?.question).toBe(`Rotate token=«redacted 18 chars» in ${HELD_SECRET_MASK} now?`);
    expect(delivered.questions?.[0]?.options[0]?.label).toBe("Use «redacted 27 chars»");
    const disk = readFileSync(join(EVENTS_DIR, "t-claude-redacted.ndjson"), "utf8");
    expect(disk).not.toContain("abc123def456ghi789");
    expect(disk).not.toContain(nativeOption);

    const cardReply = formatQuestionAnswers(delivered.questions!, [[delivered.questions![0]!.options[0]!.label]]);
    const translated = answerMap.translate("t-claude-redacted", delivered.requestId!, cardReply);
    expect(translated).not.toBeNull();
    expect(asks.answer(delivered.requestId!, "answer", translated!)).toBe(true);

    const result = await resultPromise;
    expect(result).toMatchObject({
      behavior: "allow",
      updatedInput: {
        answers: {
          [nativeQuestion]: nativeOption,
        },
      },
    });
  });

  it("translates redacted questions and structured multi-select answers for Codex requestUserInput", async () => {
    const bus = new EventBus(undefined, undefined, undefined, () => "bot-1");
    const answerMap = createQuestionAnswerMap();
    const seen: Array<Extract<RuntimeEvent, { type: "request.opened" }>> = [];
    bus.subscribe((event) => {
      if (event.type === "request.opened") {
        seen.push(event);
        answerMap.record(event.threadId, event.requestId!, event, requestForPolicy(event));
      }
    });

    const nativeOptionA = "Rotate sk-" + "m".repeat(24);
    const protocolQuestions: ProtocolAskQuestion[] = [{
      id: "q-codex-1",
      question: {
        question: "Which tokens from token=abc123def456ghi789 should rotate?",
        multiSelect: true,
        options: [{ label: nativeOptionA }, { label: "Staging" }],
      },
    }];

    bus.publish(openedEvent({
      provider: "codex",
      threadId: "t-codex-redacted",
      requestId: "req-codex-1",
      questions: protocolQuestions.map((entry) => entry.question),
    }));
    await bus.flush();
    const delivered = seen[0]!;
    const cardReply = formatQuestionAnswers(delivered.questions!, [{
      picked: [delivered.questions![0]!.options[0]!.label, "Staging"],
      custom: "after deploy",
    }]);
    const translated = answerMap.translate("t-codex-redacted", "req-codex-1", cardReply);
    expect(translated).not.toBeNull();
    expect(codexQuestionReply("answer", translated!, "user", protocolQuestions)).toEqual({
      answers: {
        "q-codex-1": { answers: [`${nativeOptionA}, Staging, after deploy`] },
      },
    });
  });

  it("rejects ambiguous redacted option and question collisions while allowing non-colliding choices and dismiss", async () => {
    const bus = new EventBus(undefined, undefined, undefined, () => "bot-1");
    const answerMap = createQuestionAnswerMap();
    const seen: Array<Extract<RuntimeEvent, { type: "request.opened" }>> = [];
    bus.subscribe((event) => {
      if (event.type === "request.opened") {
        seen.push(event);
        answerMap.record(event.threadId, event.requestId!, event, requestForPolicy(event));
      }
    });

    bus.publish(openedEvent({
      threadId: "t-ambig",
      requestId: "req-ambig-opt",
      questions: [{
        question: "Pick a key",
        options: [
          { label: "sk-" + "a".repeat(32) },
          { label: "sk-" + "b".repeat(32) },
          { label: "Cancel" },
        ],
      }],
    }));
    bus.publish(openedEvent({
      threadId: "t-ambig",
      requestId: "req-ambig-q",
      questions: [
        { question: "Use sk-" + "c".repeat(32) + "?", options: [{ label: "Yes" }] },
        { question: "Use sk-" + "d".repeat(32) + "?", options: [{ label: "No" }] },
      ],
    }));
    await bus.flush();

    const optEvent = seen[0]!;
    const collidingLabel = optEvent.questions![0]!.options[0]!.label;
    expect(answerMap.translate("t-ambig", "req-ambig-opt", formatQuestionAnswers(optEvent.questions!, [[collidingLabel]]))).toBeNull();
    expect(answerMap.translate("t-ambig", "req-ambig-opt", collidingLabel)).toBeNull();
    expect(answerMap.translate("t-ambig", "req-ambig-opt", formatQuestionAnswers(optEvent.questions!, [["Cancel"]]))).toContain("A: Cancel");
    expect(answerMap.translate("t-ambig", "req-ambig-opt", QUESTION_DISMISS_MESSAGE)).toBe(QUESTION_DISMISS_MESSAGE);

    const qEvent = seen[1]!;
    expect(answerMap.translate("t-ambig", "req-ambig-q", formatQuestionAnswers([qEvent.questions![0]!], [["Yes"]]))).toBeNull();

    answerMap.clearThread("t-ambig");
    expect(answerMap.translate("t-ambig", "req-ambig-opt", collidingLabel)).toBe(collidingLabel);
  });
});
