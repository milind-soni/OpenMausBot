import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { formatQuestionAnswers } from "../../../shared/ask-question.ts";
import { ensureDirs } from "../../config.ts";
import type { SendTurnInput, TurnImageInput } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { droidFixture } from "../../testing/droid-fixture.ts";
import { recordEvents } from "../../testing/events.ts";
import { encodeInjectId } from "../local-inject.ts";
import { readStartupModelCache } from "../../startup-model-catalog.ts";
import { DroidAgentDriver, droidInjectId } from "./droid.ts";

let fixture: Awaited<ReturnType<typeof droidFixture>>;
afterEach(async () => { await fixture?.dispose(); });

async function start(options?: Parameters<typeof droidFixture>[0]) {
  fixture = await droidFixture(options);
  return fixture;
}

async function turn(input: Partial<SendTurnInput> = {}) {
  const { adapter, events } = fixture;
  const { turnId } = await adapter.sendTurn({ threadId: "main", text: "go", ...input });
  return events.until((e) => e.type === "turn.completed" && e.turnId === turnId);
}

function image(): TurnImageInput {
  const path = join(fixture.home, "sample.png");
  writeFileSync(path, "bytes");
  return { path, mime: "image/png", bytes: 5 };
}

describe("Droid prompts", () => {
  it("advertises AskUser and folds companion text into numbered single and multi-select questions", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object", required: ["q2"],
      properties: {
        q2: { type: "array", title: "Checks?", items: { type: "string", anyOf: [
          { const: "1", title: "Types" }, { const: "2", title: "Lint" },
        ] } },
        q2_other: { type: "string", title: "Other" },
        q1: { type: "string", title: "Color?", enum: ["Blue", "Green"] },
        q1_other: { type: "string", title: "Other" },
      },
    } });
    expect(adapter.capabilities.askTool).toEqual({ kind: "native", name: "AskUser" });
    await adapter.sendTurn({ threadId: "ask", text: "ask", approvalMode: "full" });
    const card = await events.until((event) => event.type === "request.opened");
    expect(calls("initialize")[0].params.clientCapabilities.elicitation).toEqual({ form: {} });
    expect(card).toMatchObject({
      requestType: "question", tool: "AskUser", requiresExplicitApproval: true,
      questions: [{ question: "Color?" }, { question: "Checks?", multiSelect: true }],
    });
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    const message = formatQuestionAnswers(card.questions!, [["Lavender"], ["Lint", "Other check"]]);
    expect(await adapter.respondToRequest("ask", card.requestId, { behavior: "answer", message })).toBe("answered");
    expect(await events.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(calls("answer")[0].result).toEqual({
      action: "accept", content: { q1_other: "Lavender", q2: ["2"], q2_other: "Other check" },
    });
  });

  it("accepts a standard typed MCP form and returns its original field names", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object", required: ["count", "ready"],
      properties: { count: { type: "integer", minimum: 1 }, ready: { type: "boolean" } },
    } });
    await adapter.sendTurn({ threadId: "standard", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    const message = formatQuestionAnswers(card.questions!, [["3"], ["true"]]);
    await adapter.respondToRequest("standard", card.requestId, { behavior: "answer", message });
    await events.until((event) => event.type === "turn.completed");
    expect(calls("answer")[0].result).toEqual({ action: "accept", content: { count: 3, ready: true } });
  });

  it("declines out-of-bounds companion answers", async () => {
    const { adapter, calls, events } = await start({ form: {
      type: "object", properties: {
        q1: { type: "string", oneOf: [{ const: "1", title: "Blue" }] },
        q1_other: { type: "string", maxLength: 3 },
      },
    } });
    await adapter.sendTurn({ threadId: "limits", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    await adapter.respondToRequest("limits", card.requestId, { behavior: "answer", message: "too long" });
    await events.until((event) => event.type === "turn.completed");
    expect(calls("answer")[0].result).toEqual({ action: "decline" });
  });

  it("retains the required choice constant for a free-text Other answer", async () => {
    const { adapter, calls, events } = await start({ form: {
      type: "object", required: ["q1"], properties: {
        q1: { type: "string", title: "Color?", oneOf: [{ const: "1", title: "Blue" }, { const: "2", title: "Other" }] },
        q1_other: { type: "string", title: "Other" },
      },
    } });
    await adapter.sendTurn({ threadId: "other", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    expect(card.questions).toHaveLength(1);
    await adapter.respondToRequest("other", card.requestId, { behavior: "answer", message: "Lavender" });
    await events.until((event) => event.type === "turn.completed");
    expect(calls("answer")[0].result).toEqual({ action: "accept", content: { q1: "2", q1_other: "Lavender" } });
  });

  it("folds four question_N + _other pairs after counting visible questions and sorts numerically", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object",
      properties: {
        question_10: { type: "string", title: "Release", description: "Pick release channel", enum: ["Stable", "Beta"] },
        question_10_other: { type: "string", title: "Other" },
        question_2: { type: "string", title: "Region?", enum: ["US", "EU"] },
        question_2_other: { type: "string", title: "Other" },
        question_1: { type: "string", title: "Target?", enum: ["Web", "CLI"] },
        question_1_other: { type: "string", title: "Other" },
        question_3: { type: "array", title: "Checks?", items: { type: "string", enum: ["Lint", "Types"] } },
        question_3_other: { type: "string", title: "Other" },
      },
    } });
    await adapter.sendTurn({ threadId: "four-q", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    expect(card.questions).toHaveLength(4);
    expect(card.questions!.map((q) => q.question)).toEqual(["Target?", "Region?", "Checks?", "Pick release channel"]);
    expect(card.questions![3].header).toBe("Release");
    const message = formatQuestionAnswers(card.questions!, [["Desktop"], ["EU"], ["Types", "Smoke"], ["Nightly"]]);
    expect(await adapter.respondToRequest("four-q", card.requestId, { behavior: "answer", message })).toBe("answered");
    expect(await events.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(calls("answer")[0].result).toEqual({
      action: "accept",
      content: { question_1_other: "Desktop", question_2: "EU", question_3: ["Types"], question_3_other: "Smoke", question_10_other: "Nightly" },
    });
  });

  it("preserves indexed question text instead of declining when 4 distinct titles share a shortened description or title", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object",
      properties: {
        question_1: { type: "string", title: "Target", description: "Choose one.", enum: ["Web", "CLI"] },
        question_1_other: { type: "string", title: "Other" },
        question_2: { type: "string", title: "Region", description: "Choose one.", enum: ["US", "EU"] },
        question_2_other: { type: "string", title: "Other" },
        question_3: { type: "string", title: "Checks", description: "Choose one.", enum: ["Lint", "Types"] },
        question_3_other: { type: "string", title: "Other" },
        question_4: { type: "string", title: "Release", description: "Choose one.", enum: ["Stable", "Beta"] },
        question_4_other: { type: "string", title: "Other" },
      },
    } });
    await adapter.sendTurn({ threadId: "shared-desc", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    expect(card.questions).toHaveLength(4);
    expect(card.questions!.map((q) => ({ header: q.header, question: q.question }))).toEqual([
      { header: "Target", question: "question_1: Choose one." },
      { header: "Region", question: "question_2: Choose one." },
      { header: "Checks", question: "question_3: Choose one." },
      { header: "Release", question: "question_4: Choose one." },
    ]);
    const message = formatQuestionAnswers(card.questions!, [["Desktop"], ["EU"], ["Types"], ["Beta"]]);
    expect(await adapter.respondToRequest("shared-desc", card.requestId, { behavior: "answer", message })).toBe("answered");
    expect(await events.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(calls("answer")[0].result).toEqual({
      action: "accept",
      content: { question_1_other: "Desktop", question_2: "EU", question_3: "Types", question_4: "Beta" },
    });
  });

  it("preserves indexed keys when 4 questions share the same title without descriptions", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object",
      properties: {
        q1: { type: "string", title: "Choose one.", enum: ["A", "B"] },
        q1_other: { type: "string", title: "Other" },
        q2: { type: "string", title: "Choose one.", enum: ["C", "D"] },
        q2_other: { type: "string", title: "Other" },
        q3: { type: "string", title: "Choose one.", enum: ["E", "F"] },
        q3_other: { type: "string", title: "Other" },
        q4: { type: "string", title: "Choose one.", enum: ["G", "H"] },
        q4_other: { type: "string", title: "Other" },
      },
    } });
    await adapter.sendTurn({ threadId: "shared-title", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    expect(card.questions!.map((q) => ({ header: q.header, question: q.question }))).toEqual([
      { header: "Choose one.", question: "q1" },
      { header: "Choose one.", question: "q2" },
      { header: "Choose one.", question: "q3" },
      { header: "Choose one.", question: "q4" },
    ]);
    const message = formatQuestionAnswers(card.questions!, [["A"], ["Custom"], ["E"], ["H"]]);
    expect(await adapter.respondToRequest("shared-title", card.requestId, { behavior: "answer", message })).toBe("answered");
    expect(await events.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(calls("answer")[0].result).toEqual({
      action: "accept",
      content: { q1: "A", q2_other: "Custom", q3: "E", q4: "H" },
    });
  });

  it("declines forms with more than six visible questions even when companions are present", async () => {
    const properties: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) {
      properties[`question_${i}`] = { type: "string", title: `Q${i}?`, enum: ["A", "B"] };
      if (i <= 5) properties[`question_${i}_other`] = { type: "string", title: "Other" };
    }
    const { events, calls } = await start({ form: { type: "object", properties } });
    expect(await turn({ threadId: "too-many", text: "ask" })).toMatchObject({ ok: true });
    expect(events.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(calls("answer")[0].result).toEqual({ action: "decline" });
  });

  it("does not let free-text Other omit a required primary choice without an Other option", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object", required: ["q1"],
      properties: {
        q1: { type: "string", title: "Color?", enum: ["Blue", "Green"] },
        q1_other: { type: "string", title: "Other" },
      },
    } });
    await adapter.sendTurn({ threadId: "req-no-other", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    expect(card.questions).toHaveLength(2);
    expect(card.questions![0].custom).toBe(false);
    const message = formatQuestionAnswers(card.questions!, [["Blue"], ["Extra note"]]);
    await adapter.respondToRequest("req-no-other", card.requestId, { behavior: "answer", message });
    await events.until((event) => event.type === "turn.completed");
    expect(calls("answer")[0].result).toEqual({ action: "accept", content: { q1: "Blue", q1_other: "Extra note" } });
  });

  it("declines mode:url elicitations with a runtime.notice", async () => {
    const { events, calls } = await start({
      elicit: { mode: "url", url: "https://example.com/auth", message: "Sign in" },
    });
    expect(await turn({ threadId: "url-elicit", text: "ask" })).toMatchObject({ ok: true });
    expect(events.events.some((event) => event.type === "runtime.notice")).toBe(true);
    expect(calls("answer")[0].result).toEqual({ action: "decline" });
  });

  it("folds named companion fields alongside non-indexed typed fields", async () => {
    const { adapter, events, calls } = await start({ form: {
      type: "object",
      properties: {
        framework: { type: "string", title: "Framework", enum: ["vitest", "jest"] },
        framework_other: { type: "string", title: "Other framework" },
        dryRun: { type: "boolean", title: "Dry run?" },
      },
    } });
    await adapter.sendTurn({ threadId: "mixed-named", text: "ask" });
    const card = await events.until((event) => event.type === "request.opened");
    if (card.type !== "request.opened" || !card.requestId) throw new Error("expected a question");
    expect(card.questions!.map((q) => q.question)).toEqual(["Framework", "Dry run?"]);
    const message = formatQuestionAnswers(card.questions!, [["mocha"], ["true"]]);
    expect(await adapter.respondToRequest("mixed-named", card.requestId, { behavior: "answer", message })).toBe("answered");
    await events.until((event) => event.type === "turn.completed");
    expect(calls("answer")[0].result).toEqual({ action: "accept", content: { framework_other: "mocha", dryRun: true } });
  });

  it("sends the original image and a steer with an image as two prompts on the same live session", async () => {
    const { adapter, events, calls } = await start();
    expect(adapter.capabilities).toMatchObject({ nativeImageInput: true, images: true, queueing: true, steerImages: true });
    const images = [image()];
    await adapter.sendTurn({ threadId: "live", text: "hold", images });
    await events.until((event) => event.type === "content.delta" && event.delta === "working");
    expect(await adapter.steer!("live", "  also this  ", images)).toBe("steered");
    expect(await events.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    const block = { type: "image", data: Buffer.from("bytes").toString("base64"), mimeType: "image/png" };
    expect(calls("session/prompt").map((call) => call.params)).toEqual(
      ["hold", "also this"].map((text) => ({ sessionId: "droid-1", prompt: [{ type: "text", text }, block] })),
    );
  });

  it.each(["legacy", "false-steer"])("refuses a second prompt without promptWhileRunning (%s)", async (profile) => {
    const { adapter, events, calls } = await start({ profile });
    await adapter.sendTurn({ threadId: "live", text: "hold" });
    await events.until((event) => event.type === "content.delta");
    expect(await adapter.steer!("live", "later")).toBe("refused");
    await adapter.interruptTurn("live");
    await events.until((event) => event.type === "turn.completed");
    expect(calls("session/prompt")).toHaveLength(1);
  });

  it("refuses image input before prompting legacy CLIs", async () => {
    const { calls } = await start({ profile: "legacy" });
    expect(await turn({ images: [image()] })).toMatchObject({ ok: false, unsent: true });
    expect(calls("session/prompt")).toEqual([]);
  });
});

describe("Droid sessions", () => {
  const harness = "http://127.0.0.1:8799";
  const browser = {
    command: process.execPath, args: ["/app/dist-server/harness-mcp-proxy.js", "browser"],
    env: { OMB_HARNESS_URL: harness, OMB_MCP_TOKEN_BROWSER: "synthetic-browser-capability" },
  };

  it.each([
    { profile: "current", methods: ["session/resume"] },
    { profile: "no-method", methods: ["session/resume", "session/load"] },
    { profile: "legacy", methods: ["session/load"] },
  ])("restores a cursor with negotiated MCP transport ($profile)", async ({ profile, methods }) => {
    const { calls, events } = await start({ profile });
    expect(await turn({ resumeCursor: "saved", model: "second", integrations: { browser } })).toMatchObject({ ok: true });
    const setup = calls().filter((call) => ["session/resume", "session/load", "session/new"].includes(call.method));
    expect(setup.map((call) => call.method)).toEqual(methods);
    for (const { params } of setup) {
      expect(params.sessionId).toBe("saved");
      expect(params.mcpServers).toMatchObject([profile === "legacy"
        ? { name: "browser", command: process.execPath }
        : {
            type: "http",
            name: "browser",
            url: harness + "/api/internal/mcp-http/browser",
            headers: [{ name: "authorization", value: "Bearer synthetic-browser-capability" }],
          }]);
    }
    expect(calls("authenticate")).toEqual([]);
    expect(calls("session/prompt")).toHaveLength(1);
    expect(calls("session/set_model")).toHaveLength(profile === "legacy" ? 1 : 0);
    expect(calls("session/set_config_option")).toHaveLength(profile === "legacy" ? 0 : 1);
    expect(events.events.find((event) => event.type === "session.started")).toMatchObject({ sessionId: "saved", model: "second" });
  });

  it.each([
    { profile: "invalid", stopReason: "rpc_error" },
    { profile: "resume-internal", stopReason: "rpc_error" },
    { profile: "resume-internal-quoted", stopReason: "rpc_error" },
    { profile: "resume-other-session", stopReason: "rpc_error" },
    { profile: "resume-auth", stopReason: "auth_required", setup: true },
  ])("does not rebuild via session/new on genuine resume failure ($profile)", async ({ profile, stopReason, setup }) => {
    const { calls, events } = await start({ profile });
    expect(await turn({ resumeCursor: "saved", recoveryText: "Recovery" })).toMatchObject({
      ok: false, unsent: true, stopReason,
    });
    if (setup) {
      expect(events.events.find((event) => event.type === "runtime.error")).toMatchObject({ setup: true, unsent: true });
    }
    expect(calls().map((call) => call.method)).toEqual(["initialize", "session/resume"]);
  });

  it.each([
    "resume-missing",
    "resume-missing-quoted",
    "resume-missing-generic",
    "resume-missing-conversation",
  ])("rebuilds via session/new when resume reports a recognized missing session (%s)", async (profile) => {
    const { calls, events } = await start({ profile });
    expect(await turn({ resumeCursor: "saved", recoveryText: "Prior context" })).toMatchObject({ ok: true });
    expect(calls().filter((c) => ["session/resume", "session/load", "session/new"].includes(c.method)).map((c) => c.method))
      .toEqual(["session/resume", "session/new"]);
    expect(events.events.find((event) => event.type === "session.started")).toMatchObject({ rebuilt: true });
  });

  it("shares a process across folders, applies approvals per turn, skips unchanged modes and closes just the reset session", async () => {
    const { home, calls } = await start();
    const cwd = join(home, "second");
    mkdirSync(cwd);
    expect(await turn({ approvalMode: "ask", model: "second", variant: "xhigh" })).toMatchObject({ ok: true });
    expect(await turn({ approvalMode: "full", model: "second", variant: "xhigh" })).toMatchObject({ ok: true });
    expect(await turn({ approvalMode: "ask", model: "second" })).toMatchObject({ ok: true });
    expect(await turn({ approvalMode: "ask", model: "second" })).toMatchObject({ ok: true });
    expect(calls("session/set_config_option").map((call) => call.params)).toEqual([
      { sessionId: "droid-1", configId: "model", value: "second" },
      { sessionId: "droid-1", configId: "reasoning_effort", value: "xhigh" },
    ]);
    expect(calls("session/set_mode").map((call) => call.params.modeId)).toEqual(["normal", "auto-high", "normal"]);
    expect(await turn({ threadId: "second", cwd })).toMatchObject({ ok: true });
    expect(await turn({ sessionReset: true })).toMatchObject({ ok: true });
    expect(await turn({ threadId: "second", cwd })).toMatchObject({ ok: true });
    expect(calls("initialize")).toHaveLength(1);
    expect(calls("session/close").map((call) => call.params.sessionId)).toEqual(["droid-1"]);
    expect(calls("session/prompt").map((call) => call.params.sessionId)).toEqual([
      "droid-1", "droid-1", "droid-1", "droid-1", "droid-2", "droid-3", "droid-2",
    ]);
  });

  it("skips repeated session/set_model and session/set_mode on identical legacy turns", async () => {
    const { calls } = await start({ profile: "legacy-once" });
    expect(await turn({ approvalMode: "ask", model: "second" })).toMatchObject({ ok: true });
    expect(await turn({ approvalMode: "ask", model: "second" })).toMatchObject({ ok: true });
    expect(calls("session/set_model")).toHaveLength(1);
    expect(calls("session/set_mode")).toHaveLength(1);
    expect(calls("session/prompt")).toHaveLength(2);
  });

  it("refuses to prompt an Ask turn when current_mode_update contradicts it even without availableModes, then recovers on the pooled session", async () => {
    const { calls, events } = await start({ profile: "contradict-mode-once" });
    expect(await turn({ approvalMode: "ask" })).toMatchObject({ ok: false, unsent: true });
    expect(events.events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: expect.stringContaining("changed mode before the prompt"),
    });
    expect(calls("session/prompt")).toEqual([]);
    expect(await turn({ approvalMode: "ask" })).toMatchObject({ ok: true });
    expect(calls("initialize")).toHaveLength(1);
    expect(calls("session/set_mode").map((call) => call.params.modeId)).toEqual(["normal", "normal"]);
    expect(calls("session/prompt")).toHaveLength(1);
  });

  it("deduplicates session/set_mode across identical turns even when availableModes is absent", async () => {
    const { calls } = await start({ profile: "no-modes" });
    expect(await turn({ approvalMode: "ask" })).toMatchObject({ ok: true });
    expect(await turn({ approvalMode: "ask" })).toMatchObject({ ok: true });
    expect(calls("session/set_mode")).toHaveLength(1);
    expect(calls("session/prompt")).toHaveLength(2);
  });

  it("does not prompt under the previous Full mode if switching back to Ask fails", async () => {
    const { calls } = await start({ profile: "deny-mode" });
    expect(await turn({ approvalMode: "full" })).toMatchObject({ ok: true });
    expect(await turn({ approvalMode: "ask" })).toMatchObject({ ok: false, unsent: true });
    expect(calls("session/prompt")).toHaveLength(1);
  });

  it("keeps concurrent sessions separate when one receives a steer and the other is cancelled", async () => {
    const { home, calls, events, adapter } = await start();
    const cwd = join(home, "other");
    mkdirSync(cwd);
    const run = async (threadId: string, folder: string) => {
      await adapter.sendTurn({ threadId, text: "hold", cwd: folder });
      await events.until((e) => e.type === "content.delta" && e.threadId === threadId);
    };
    await Promise.all([run("a", home), run("b", cwd)]);
    expect(calls("initialize")).toHaveLength(1);
    expect(await adapter.steer!("b", "finish")).toBe("steered");
    await events.until((e) => e.type === "turn.completed" && e.threadId === "b");
    expect(events.events.some((e) => e.type === "turn.completed" && e.threadId === "a")).toBe(false);
    await adapter.interruptTurn("a");
    await events.until((e) => e.type === "turn.completed" && e.threadId === "a");
    expect(calls("session/cancel")[0].params.sessionId).not.toBe(calls("session/prompt").at(-1)!.params.sessionId);
  });

  it("drops pooled login state after signing out and never overrides a Keychain login for a local pick", async () => {
    const { instance, factory, calls } = await start();
    writeFileSync(join(factory, "auth.v2.loginkeychain"), "paired");
    expect(await turn({ model: encodeInjectId("omlx", "qwen") })).toMatchObject({ ok: true });
    await instance.signOut!();
    expect(await turn()).toMatchObject({ ok: true });
    const prompts = calls("session/prompt");
    expect(prompts.map((call) => call.key)).toEqual(["none", "none"]);
    expect(prompts[0].pid).not.toBe(prompts[1].pid);
  });

  it("keeps an explicit provider key for a local pick", async () => {
    const { calls } = await start({ apiKey: "fixture" });
    expect(await turn({ model: encodeInjectId("omlx", "qwen") })).toMatchObject({ ok: true });
    expect(calls("session/prompt")).toMatchObject([{ key: "provider" }]);
  });

  it("isolates a local model's placeholder from ordinary sessions and sends its wire ID once", async () => {
    const { home, factory, calls } = await start();
    const cwd = join(home, "local");
    mkdirSync(cwd);
    const model = encodeInjectId("omlx", "qwen");
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn({ threadId: "local", cwd, model })).toMatchObject({ ok: true });
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn({ threadId: "local", cwd, model })).toMatchObject({ ok: true });
    expect(await turn()).toMatchObject({ ok: true });
    const wire = droidInjectId("omlx", "qwen");
    expect(JSON.parse(readFileSync(join(factory, "settings.json"), "utf8")).customModels).toMatchObject([{ id: wire }]);
    expect(calls("session/set_config_option").map((call) => call.params.value)).toEqual([wire]);
    const prompts = calls("session/prompt");
    expect(prompts.map((call) => call.key)).toEqual(["none", "local", "none", "local", "none"]);
    expect(prompts[1].pid).toBe(prompts[3].pid);
    expect(prompts[2].pid).toBe(prompts[4].pid);
    expect(prompts[1].pid).not.toBe(prompts[2].pid);
    expect(calls("initialize")).toHaveLength(3);
    expect(calls("authenticate")).toEqual([]);
  });

  it("invalidates a pooled process on same-size credential rewrites with identical mtimeNs and on settings.json updates", async () => {
    const { factory, calls } = await start();
    const keychain = join(factory, "auth.v2.loginkeychain");
    writeFileSync(keychain, "old-token");
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    utimesSync(keychain, pinned, pinned);
    const before = statSync(keychain, { bigint: true });
    expect(await turn()).toMatchObject({ ok: true });

    // Same-size rewrite with restored mtime still advances ctimeNs and respawns the pooled process.
    writeFileSync(keychain, "new-token");
    utimesSync(keychain, pinned, pinned);
    const after = statSync(keychain, { bigint: true });
    expect(after.size).toBe(before.size);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(await turn()).toMatchObject({ ok: true });

    writeFileSync(join(factory, "settings.json"), JSON.stringify({
      customModels: [{ id: "custom:chatgpt/gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3 Astra" }],
    }));
    expect(await turn({ model: "custom:chatgpt/gpt-6.3-astra" })).toMatchObject({ ok: true });

    const pids = calls("session/prompt").map((call) => call.pid);
    expect(new Set(pids).size).toBe(3);
  });

  it("invalidates a pooled API-key process when settings.json adds a subscription model", async () => {
    const { instance, factory, calls } = await start({ apiKey: "fixture" });
    expect(await turn()).toMatchObject({ ok: true });
    writeFileSync(join(factory, "settings.json"), JSON.stringify({
      customModels: [{ id: "custom:my-sub", model: "my-sub", displayName: "My Sub" }],
    }));
    await instance.refreshModels!();
    expect(await turn({ model: "custom:my-sub" })).toMatchObject({ ok: true });
    const pids = calls("session/prompt").map((call) => call.pid);
    expect(pids[0]).not.toBe(pids[1]);
  });

  it.each(["legacy", "current"])("honors a required one-shot model without interactive auth or a second setter (%s)", async (profile) => {
    const { instance, calls } = await start({ profile, apiKey: "fixture" });
    await instance.generateMemoryText!("remember", { model: "second", requireModel: true });
    expect(calls("authenticate")).toEqual([]);
    expect(calls("session/prompt")).toMatchObject([{ key: "provider" }]);
    const setters = calls().filter((call) => call.method === "session/set_model" || call.params.configId === "model");
    expect(setters).toHaveLength(1);
    expect(setters[0].params.modelId ?? setters[0].params.value).toBe("second");
  });

  it("honors settings-only custom and injected models in one-shot meeting and memory calls and requires confirmation", async () => {
    const { instance, calls } = await start({
      apiKey: "fixture",
      settings: { customModels: [{ id: "custom:my-byok", model: "my-byok", displayName: "My BYOK" }] },
    });
    const usage: Array<{ model?: string }> = [];
    await instance.generateMemoryText!("meeting", { model: "custom:my-byok", requireModel: true, onUsage: (u) => usage.push(u) });
    await instance.generateMemoryText!("memory", {
      fallback: { model: "custom:my-byok", refused: new Set<string>(), onRefused: () => {} },
      onUsage: (u) => usage.push(u),
    });
    expect(calls("session/set_config_option").map((call) => call.params.value)).toEqual(["custom:my-byok", "custom:my-byok"]);
    expect(usage.map((u) => u.model)).toEqual(["custom:my-byok", "custom:my-byok"]);
    await expect(instance.generateMemoryText!("meeting", { model: "no-such-model", requireModel: true }))
      .rejects.toMatchObject({ code: "model_unavailable" });
    expect(calls("session/prompt")).toHaveLength(2);
  });

  it("honors local injected models in one-shot calls without an API key and fails closed if unconfirmed", async () => {
    const { instance, calls } = await start();
    const wire = droidInjectId("omlx", "qwen");
    const usage: Array<{ model?: string }> = [];
    await instance.generateMemoryText!("meeting", {
      model: encodeInjectId("omlx", "qwen"),
      requireModel: true,
      onUsage: (u) => usage.push(u),
    });
    expect(calls("session/set_config_option").map((call) => call.params.value)).toEqual([wire]);
    expect(calls("session/prompt")).toMatchObject([{ key: "local" }]);
    expect(usage.map((u) => u.model)).toEqual([wire]);

    await fixture.dispose();
    const unconfirmed = await start({
      profile: "unconfirmed-model",
      apiKey: "fixture",
      settings: { customModels: [{ id: "custom:my-byok", model: "my-byok", displayName: "My BYOK" }] },
    });
    await expect(unconfirmed.instance.generateMemoryText!("meeting", { model: "custom:my-byok", requireModel: true }))
      .rejects.toThrow(/did not switch to custom:my-byok/);
    expect(unconfirmed.calls("session/prompt")).toEqual([]);
  });

  it("spawns a fresh process on stale-model retry even when multiple stale pooled processes exist", async () => {
    ensureDirs();
    const home = mkdtempSync(join(tmpdir(), "omb-droid-pool-"));
    const factory = join(home, ".factory");
    const log = join(home, "calls");
    const modelsFile = join(home, "engine-models.txt");
    const custom = "custom:chatgpt/gpt-6.3-astra";
    mkdirSync(factory, { recursive: true });
    writeFileSync(join(factory, "settings.json"), "{}");
    writeFileSync(modelsFile, "first,other");
    const instance = await DroidAgentDriver.create({
      instanceId: basename(home),
      displayName: undefined,
      enabled: true,
      environment: {
        HOME: home,
        USERPROFILE: home,
        FACTORY_HOME_OVERRIDE: home,
        FACTORY_API_KEY: "fixture",
        FAKE_ACP_DUMP: log,
        FAKE_ACP_RPC_APPEND_FILE: `${log}.rpc`,
        FAKE_ACP_MODELS_FILE: modelsFile,
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      },
      config: { cli: join(import.meta.dirname, "../../testing/fake-acp-cli.ts"), workspace: home, fullAuto: false },
    });
    const events = recordEvents(instance.adapter);
    const run = async (threadId: string, model: string, folder: string) => {
      const cwd = join(home, folder);
      mkdirSync(cwd, { recursive: true });
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "go", model, cwd });
      return events.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    };
    try {
      await instance.startupModelRefresh;
      expect(await run("first-thread", "first", "shared")).toMatchObject({ ok: true });
      expect(await run("first-other", "first", "shared")).toMatchObject({ ok: true });

      writeFileSync(modelsFile, `first,other,${custom}`);
      await instance.refreshModels!();
      expect(instance.models.options.some((option) => option.id === custom)).toBe(true);

      expect(await run("new-thread", custom, "new-thread")).toMatchObject({ ok: true });
      expect(await run("next-thread", custom, "next-thread")).toMatchObject({ ok: true });

      const prompts = readFileSync(`${log}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; model: string });
      expect(prompts.map((entry) => entry.model)).toEqual(["first", "first", custom, custom]);
      expect(prompts[0].pid).not.toBe(prompts[1].pid);
      expect(prompts[2].pid).not.toBe(prompts[0].pid);
      expect(prompts[2].pid).not.toBe(prompts[1].pid);
      expect(prompts[3].pid).toBe(prompts[2].pid);
    } finally {
      events.stop();
      await instance.dispose();
      await removeTempDir(home);
    }
  });

  it("retains discovered subscription models and catalog default when a subsequent authenticated ACP discovery fails", async () => {
    ensureDirs();
    const home = mkdtempSync(join(tmpdir(), "omb-droid-refresh-fail-"));
    const factory = join(home, ".factory");
    const modelsFile = join(home, "engine-models.txt");
    const failureFile = join(home, "rpc-failure.json");
    const subscriptionModel = "custom:chatgpt/gpt-6.3-astra";
    mkdirSync(factory, { recursive: true });
    writeFileSync(join(factory, "settings.json"), JSON.stringify({
      sessionDefaultSettings: { model: subscriptionModel },
    }));
    writeFileSync(modelsFile, `first,other,${subscriptionModel}`);
    const instanceId = basename(home);
    const instance = await DroidAgentDriver.create({
      instanceId,
      displayName: undefined,
      enabled: true,
      environment: {
        HOME: home,
        USERPROFILE: home,
        FACTORY_HOME_OVERRIDE: home,
        FACTORY_API_KEY: "fixture",
        AGY_ACP_DEFAULT_MODEL: "",
        FAKE_ACP_MODELS_FILE: modelsFile,
        FAKE_ACP_RPC_FAILURE_METHOD: "session/new",
        FAKE_ACP_RPC_FAILURE_FILE: failureFile,
        OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      },
      config: { cli: join(import.meta.dirname, "../../testing/fake-acp-cli.ts"), workspace: home, fullAuto: false },
    });
    try {
      await instance.startupModelRefresh;
      expect(instance.models.default).toBe(subscriptionModel);
      expect(instance.models.options.some((option) => option.id === subscriptionModel)).toBe(true);

      writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Backend unavailable" }));
      await instance.refreshModels!();

      expect(instance.models.default).toBe(subscriptionModel);
      expect(instance.models.options.some((option) => option.id === subscriptionModel)).toBe(true);
      const cached = readStartupModelCache(instanceId);
      expect(cached?.default).toBe(subscriptionModel);
      expect(cached?.options.some((option) => option.id === subscriptionModel)).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(home);
    }
  });
});
