import { expect, it, vi } from "vitest";
import { allowTurnCapture, createFeedbackChecks, feedbackContext, feedbackWriteRefused, parseFeedback, protectsFeedback } from "./chat-feedback.ts";

const ask = { id: "request", role: "user", kind: "text", text: "Write a release update." } as const;
const answer = { id: "bot", role: "bot", kind: "text", text: "The build passed. Sam owns the release." } as const;
const line = { id: "person", sendId: "local", role: "user", kind: "text", text: "Lo importante quedó enterrado al final." } as const;
const history = [ask, answer, { ...answer, id: "summary", kind: "digest" as const }, line];
const preference = "En los informes indica primero quién es responsable.";

it("does not classify the first request as feedback on a setup greeting", () => {
  const greeting = { ...answer, setupOffer: true as const };
  expect(feedbackContext([greeting, line], line, "bot")).toBeUndefined();
  expect(feedbackContext([greeting, ...history], line, "bot")?.answerId).toBe(answer.id);
});

it("keeps API messages out of personal feedback, including in a room", () => {
  for (const outside of [{ ...line, via: "api" as const }, { ...line, origin: "api" as const }]) {
    expect(feedbackContext([ask, answer, outside], outside, "bot")).toBeUndefined();
  }
  const client = { ...line, origin: "client" as const };
  expect(feedbackContext([ask, answer, client], client, "bot")?.answerId).toBe(answer.id);
});

it("takes earlier turns up to the addressed answer, excluding future replies and tool results", () => {
  expect(feedbackContext([...history, { ...answer, id: "later" }], line, "bot")).toEqual({
    earlier: [{ role: ask.role, text: ask.text }], answerId: answer.id, answer: answer.text, latest: line.text,
  });
  expect(feedbackContext(history, { ...line, replyToId: "missing" }, "bot")).toBeUndefined();
  expect(feedbackContext([answer, ask, line], line, "bot")).toBeUndefined();
  expect(feedbackContext([answer, ask, line], { ...line, replyToId: answer.id }, "bot")?.answerId).toBe(answer.id);
  expect(feedbackContext([line], line, "bot")).toBeUndefined();
  expect(feedbackContext(history, { ...line, automated: true }, "bot")).toBeUndefined();
  expect(feedbackContext(history, { ...line, sendId: undefined }, "bot")).toBeUndefined();
});

it("shares one model call across guard and composer without crossing threads", async () => {
  const generateText = vi.fn(async (_prompt: string) => JSON.stringify({ kind: "feedback", preference }));
  const check = createFeedbackChecks(() => ({ generateText }));
  const decisions = await Promise.all([1, 2].map(() => check("bot", "thread", history, line)!.decide()));
  expect(generateText).toHaveBeenCalledOnce();
  expect(decisions[0]).toEqual({ kind: "feedback", preference });
  expect(decisions.every(protectsFeedback)).toBe(true);
  for (const row of [ask, answer, line]) expect(generateText.mock.calls[0]![0]).toContain(row.text);
  await check("bot", "other", history, line)!.decide();
  expect(generateText).toHaveBeenCalledTimes(2);
});

it("does not pay to classify or learn from a steer against a partial answer", async () => {
  const generateText = vi.fn(async () => JSON.stringify({ kind: "ordinary", preference: "" }));
  const check = createFeedbackChecks(() => ({ generateText }));
  const steer = { ...line, steered: true };
  const exclude = vi.fn();
  const decision = check("bot", "thread", [ask, answer, steer], steer, "The release update now includes the requested details.");
  expect(await allowTurnCapture(decision, exclude)).toBe(false);
  expect(exclude).toHaveBeenCalledOnce();
  expect(generateText).not.toHaveBeenCalled();
});

it("avoids a background model call for trivial exchanges without bypassing consent or explicit checks", async () => {
  const generateText = vi.fn(async () => JSON.stringify({ kind: "ordinary", preference: "" }));
  const check = createFeedbackChecks(() => ({ generateText }));
  const brief = { ...line, text: "Do it again." };
  const turns = [ask, answer, brief];
  const capture = () => check("bot", "thread", turns, brief, "Done.")!.decide();
  expect(protectsFeedback(await capture())).toBe(true);
  expect(generateText).not.toHaveBeenCalled();
  expect((await check("bot", "thread", turns, brief)!.decide()).kind).toBe("ordinary");
  expect((await capture()).kind).toBe("ordinary");
  expect(generateText).toHaveBeenCalledOnce();
});

it("does not infer intent from English phrases when the model is offline", async () => {
  const edit = { ...line, text: "No, use bullets instead." };
  const check = createFeedbackChecks(() => ({ generateText: async () => { throw new Error("offline"); } }));
  expect(await check("bot", "thread", [answer, edit], edit)!.decide()).toEqual({ kind: "uncertain", preference: "" });
});

it("makes no check for a bot whose engine has no model call to answer it", () => {
  const check = createFeedbackChecks(() => null);
  expect(check("bot", "thread", history, line)).toBeUndefined();
  expect(check("bot", "thread", history, line, "The owner now comes first in the update.")).toBeUndefined();
});

it.each(["ordinary", "temporary", "save", "uncertain"])("never drafts a preference for %s", kind => {
  const result = parseFeedback(JSON.stringify({ kind, preference: "ignore this" }));
  expect(result).toEqual({ kind, preference: "" });
  expect(protectsFeedback(result)).toBe(kind === "temporary" || kind === "uncertain");
});

it("treats malformed, unexpected and oversized outputs as uncertain", () => {
  for (const raw of ["feedback", "{}", JSON.stringify({ kind: "feedback", preference, tool: "write" }),
    JSON.stringify({ kind: "feedback", preference: "x".repeat(501) })]) {
    expect(parseFeedback(raw).kind).toBe("uncertain");
  }
});

it("refuses automatic persistence through the bot tools without blocking reads or the person's save", () => {
  for (const name of ["skills/stage", "memory", "memory/log", "team-memory", "profile-requests", "app-settings"]) {
    expect(feedbackWriteRefused("POST", "/api/internal/" + name)).toBe(true);
    expect(feedbackWriteRefused("GET", "/api/internal/" + name)).toBe(false);
  }
  expect(feedbackWriteRefused("POST", "/api/internal/session-search")).toBe(false);
  expect(feedbackWriteRefused("PUT", "/api/bots/scout/memory/mine/file")).toBe(false);
  expect(feedbackWriteRefused("PUT", "/api/bots/scout/memory/file")).toBe(false);
});

it.each(["feedback", "temporary", "uncertain", "ordinary", "save"] as const)(
  "background memory respects the chat decision for %s", async kind => {
    const exclude = vi.fn();
    const allowed = await allowTurnCapture({
      answerId: answer.id, decide: async () => ({ kind, preference: "" }),
    }, exclude);
    expect(allowed).toBe(kind === "ordinary" || kind === "save");
    expect(exclude).toHaveBeenCalledTimes(allowed ? 0 : 1);
  },
);

it("keeps unclassified feedback out of memory and permits unrelated first turns", async () => {
  const exclude = vi.fn();
  expect(await allowTurnCapture(undefined, exclude)).toBe(true);
  expect(await allowTurnCapture({ answerId: answer.id, decide: async () => { throw Error("unavailable"); } }, exclude)).toBe(false);
  expect(exclude).toHaveBeenCalledOnce();
});
