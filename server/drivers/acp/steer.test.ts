import { describe, expect, it } from "vitest";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { grokAcceptsUnadvertisedImages } from "./grok.ts";
import { acpPromptSteering, acpRequestSteering, acpTurnSteering, advertisedCommands, deliverAcpImageSteer, turnSteering, type AcpCommandSteer as AcpSteerSupport, type AcpImageBlock, type AcpSteerIo } from "./steer.ts";

const support: AcpSteerSupport = {
  command: "steer",
  answer: (chunk) => chunk.startsWith("ok:") ? "accepted" : chunk.startsWith("no:") ? "refused" : null,
};

/** A steering whose sends the test answers by hand. */
function fixture() {
  let running = true;
  const sent: Array<{ text: string; answer: () => void; fail: () => void }> = [];
  const steering = acpTurnSteering(support, () => running, (text) => new Promise<void>((resolve, reject) => {
    sent.push({ text, answer: resolve, fail: () => reject(new Error("rpc error")) });
  }));
  return { steering, sent, stop: () => { running = false; } };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("acpTurnSteering", () => {
  it("sends the agent's command with the trimmed text and reports what the agent answered", async () => {
    const { steering, sent } = fixture();
    const outcome = steering.steer("  use pytest\n");
    await tick();
    expect(sent.map((one) => one.text)).toEqual(["/steer use pytest"]);
    expect(steering.swallow("ok: queued")).toBe(true);
    expect(await outcome).toBe("steered");
    sent[0]!.answer();
  });

  it("swallows only an answer, and only while a steer is out", async () => {
    const { steering, sent } = fixture();
    expect(steering.swallow("ok: queued")).toBe(false);
    void steering.steer("x");
    await tick();
    expect(steering.swallow("working on it")).toBe(false);
    expect(steering.swallow("no: busy")).toBe(true);
    sent[0]!.answer();
    await tick();
    expect(steering.swallow("ok: queued")).toBe(false);
  });

  it("reports an answer that comes once the turn can no longer take it as indeterminate", async () => {
    const { steering, stop } = fixture();
    const outcome = steering.steer("x");
    await tick();
    stop();
    steering.swallow("ok: queued");
    expect(await outcome).toBe("indeterminate");
  });

  it("refuses an empty steer, or one once the turn's own prompt is answered, without sending it", async () => {
    const { steering, sent } = fixture();
    expect(await steering.steer("   ")).toBe("refused");
    expect(steering.promptAnswered()).toBeNull();
    expect(await steering.steer("late")).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("holds the answered turn until a steer still out ends, reporting it as indeterminate", async () => {
    const { steering, sent } = fixture();
    const outcome = steering.steer("x");
    await tick();
    const held = steering.promptAnswered();
    expect(held).not.toBeNull();
    expect(await outcome).toBe("indeterminate");
    let ended = false;
    void held!.then(() => { ended = true; });
    await tick();
    expect(ended).toBe(false);
    sent[0]!.answer();
    await tick();
    expect(ended).toBe(true);
  });

  it("refuses a steer the agent answers with an error while the turn runs, and is unsure of one after it", async () => {
    const first = fixture();
    const refused = first.steering.steer("x");
    await tick();
    first.sent[0]!.fail();
    expect(await refused).toBe("refused");

    const second = fixture();
    const unsure = second.steering.steer("x");
    await tick();
    second.stop();
    second.sent[0]!.fail();
    expect(await unsure).toBe("indeterminate");
  });

  it("sends one steer at a time, so each answer belongs to the steer that is out", async () => {
    const { steering, sent } = fixture();
    const first = steering.steer("one");
    const second = steering.steer("two");
    await tick();
    expect(sent.map((one) => one.text)).toEqual(["/steer one"]);
    steering.swallow("no: busy");
    sent[0]!.answer();
    expect(await first).toBe("refused");
    await tick();
    expect(sent.map((one) => one.text)).toEqual(["/steer one", "/steer two"]);
    steering.swallow("ok: queued");
    expect(await second).toBe("steered");
  });
});

describe("advertisedCommands", () => {
  it("reads the names an available_commands_update lists", () => {
    expect(advertisedCommands({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "steer" }, { name: 3 }, null, { name: "queue" }] }))
      .toEqual(new Set(["steer", "queue"]));
    expect(advertisedCommands({ sessionUpdate: "agent_message_chunk" })).toBeNull();
    expect(advertisedCommands({ sessionUpdate: "available_commands_update" })).toBeNull();
    expect(advertisedCommands(null)).toBeNull();
  });
});

describe("acpRequestSteering", () => {
  const rpcError = Object.assign(new Error("unsupported"), { code: -32603 });

  it.each(["steered", "injected"])("steers with the trimmed text when the agent reports %s", async (outcome) => {
    const sent: string[] = [];
    const steering = acpRequestSteering(() => true, async (text) => { sent.push(text); return { outcome }; });
    expect(await steering.steer("  use pytest  ")).toBe("steered");
    expect(sent).toEqual(["use pytest"]);
    expect(steering.promptAnswered()).toBeNull();
  });

  it("refuses promptRequired, a JSON-RPC error, empty text and a turn that is not running, and is unsure after a timeout", async () => {
    expect(await acpRequestSteering(() => true, async () => ({ outcome: "promptRequired" })).steer("x")).toBe("refused");
    expect(await acpRequestSteering(() => true, async () => { throw rpcError; }).steer("x")).toBe("refused");
    expect(await acpRequestSteering(() => true, async () => { throw new Error("session/x timed out"); }).steer("x")).toBe("indeterminate");
    expect(await acpRequestSteering(() => true, async () => ({})).steer("  ")).toBe("refused");
    let sent = false;
    expect(await acpRequestSteering(() => false, async () => { sent = true; return {}; }).steer("x")).toBe("refused");
    expect(sent).toBe(false);
  });
});

describe("acpPromptSteering", () => {
  it("forwards image blocks with the trimmed text", async () => {
    const sent: unknown[] = [];
    const block: AcpImageBlock = { type: "image", data: "abc", mimeType: "image/png" };
    const steering = acpPromptSteering(() => true, async (text, images) => { sent.push([text, images]); return {}; });
    expect(await steering.steer(" look ", [block])).toBe("steered");
    expect(sent).toEqual([["look", [block]]]);
  });

  it("reports a steer as steered once sent, and keeps its reply for the end of the run", async () => {
    let answer: (reply: unknown) => void = () => {};
    const steering = acpPromptSteering(() => true, () => new Promise((resolve) => { answer = resolve; }));
    expect(await steering.steer(" more ")).toBe("steered");
    const ended = steering.promptAnswered();
    expect(ended).not.toBeNull();
    answer({ stopReason: "end_turn" });
    await ended;
    expect(steering.replies).toEqual([{ stopReason: "end_turn" }]);
  });

  it("takes another steer while a steered prompt is still running, and waits for every one", async () => {
    const answers: Array<(reply: unknown) => void> = [];
    const steering = acpPromptSteering(() => true, () => new Promise((resolve) => { answers.push(resolve); }));
    expect(await steering.steer("one")).toBe("steered");
    const ended = steering.promptAnswered();
    expect(await steering.steer("two")).toBe("steered");
    let settled = false;
    void ended!.then(() => { settled = true; });
    answers[0]({ stopReason: "end_turn", answer: 1 });
    await Promise.resolve();
    expect(settled).toBe(false);
    answers[1]({ stopReason: "end_turn", answer: 2 });
    await ended;
    expect(steering.replies).toEqual([{ stopReason: "end_turn", answer: 1 }, { stopReason: "end_turn", answer: 2 }]);
    expect(await steering.steer("late")).toBe("refused");
  });

  it("refuses after the turn's own prompt is answered, and keeps a failed steer's error", async () => {
    const failing = acpPromptSteering(() => true, () => Promise.reject(new Error("boom")));
    expect(failing.steered).toBe(false);
    expect(await failing.steer("x")).toBe("steered");
    expect(failing.steered).toBe(true);
    await failing.promptAnswered();
    expect(failing.failure).toBeInstanceOf(Error);
    expect(await failing.steer("late")).toBe("refused");
    const closed = acpPromptSteering(() => false, async () => ({}));
    expect(await closed.steer("x")).toBe("refused");
    expect(closed.steered).toBe(false);
  });

  it("tracks steered only after a non-refused steer for request and command steering", async () => {
    const refusedReq = acpRequestSteering(() => true, async () => ({ outcome: "promptRequired" }));
    expect(await refusedReq.steer("x")).toBe("refused");
    expect(refusedReq.steered).toBe(false);
    const acceptedReq = acpRequestSteering(() => true, async () => ({ outcome: "steered" }));
    expect(await acceptedReq.steer("x")).toBe("steered");
    expect(acceptedReq.steered).toBe(true);
    const { steering: cmd, sent } = fixture();
    expect(cmd.steered).toBe(false);
    const refused = cmd.steer("one");
    await tick();
    expect(cmd.steered).toBe(true);
    cmd.swallow("no: busy");
    sent[0]!.answer();
    expect(await refused).toBe("refused");
    await tick();
    expect(cmd.steered).toBe(false);
    const accepted = cmd.steer("two");
    await tick();
    cmd.swallow("ok: queued");
    sent[1]!.answer();
    expect(await accepted).toBe("steered");
    await tick();
    expect(cmd.steered).toBe(true);
  });
});

describe("a prompt steer gated by the release initialize reports", () => {
  const io = (initializeResult: unknown, env: Record<string, string> = {}): AcpSteerIo & { sent: string[] } => {
    const sent: string[] = [];
    return { sent, open: () => true, commands: () => undefined, initializeResult: () => initializeResult, env, prompt: async (text) => { sent.push(text); return {}; }, extension: async () => ({}) };
  };
  const supported = (initializeResult: unknown) => (initializeResult as { agentInfo?: { version?: string } }).agentInfo?.version === "1.5.0";

  it("steers when `supported` says so, before `enabled` or the capability are asked", async () => {
    const steering = io({ agentInfo: { version: "1.5.0" } }, { OPT_IN: "0" });
    expect(await turnSteering({ kind: "prompt", supported, enabled: (env) => env.OPT_IN === "1" }, steering).steer("more")).toBe("steered");
    expect(steering.sent).toEqual(["more"]);
    const older = io({ agentInfo: { version: "1.4.9" }, agentCapabilities: { _meta: { midTurn: true } } }, { OPT_IN: "1" });
    expect(await turnSteering({ kind: "prompt", supported, capability: "midTurn", enabled: () => true }, older).steer("more")).toBe("refused");
    expect(older.sent).toEqual([]);
  });
});

describe("deliverAcpImageSteer", () => {
  const prompt = { kind: "prompt" as const, supported: () => true };
  const advertised = { agentCapabilities: { promptCapabilities: { image: true } } };

  const sessionFor = (initResult?: unknown) => {
    const sent: unknown[] = [];
    const steering = acpPromptSteering(() => true, async (text, images) => { sent.push([text, images]); return {}; });
    return { sent, session: { current: { steering }, initResult }, support: { images: true, steer: prompt } };
  };

  it("sends image bytes when the session advertises ACP image input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-steer-image-"));
    try {
      const path = join(dir, "shot.png");
      writeFileSync(path, "png-bytes");
      const { sent, session, support } = sessionFor(advertised);
      expect(await deliverAcpImageSteer(support, session, "look", [{ path, mime: "image/png" }])).toBe("steered");
      expect(sent).toEqual([["look", [{ type: "image", data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" }]]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses image bytes when the session does not advertise ACP image input", async () => {
    const { sent, session, support } = sessionFor({});
    expect(await deliverAcpImageSteer(support, session, "look", [{ path: join(tmpdir(), "omb-steer-missing.png"), mime: "image/png" }])).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("refuses an unreadable image the session would have taken as bytes", async () => {
    const { sent, session, support } = sessionFor(advertised);
    expect(await deliverAcpImageSteer(support, session, "look", [{ path: join(tmpdir(), "omb-steer-gone.png"), mime: "image/png" }])).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("refuses when no turn is steering", async () => {
    expect(await deliverAcpImageSteer({ images: true, steer: prompt }, undefined, "look")).toBe("refused");
  });

  const grokSession = (promptCapabilities: { image?: boolean } | undefined) => ({
    _meta: { grokShell: true, agentVersion: "1.0.41" },
    agentCapabilities: promptCapabilities === undefined ? {} : { promptCapabilities },
  });

  it.each([
    ["image: false", grokSession({ image: false })],
    ["no image capability", grokSession(undefined)],
  ])("refuses image bytes for a Grok 1.0 session with %s", async (_label, initResult) => {
    expect(grokAcceptsUnadvertisedImages(initResult)).toBe(true);
    const { sent, session, support } = sessionFor(initResult);
    expect(await deliverAcpImageSteer(support, session, "look", [{ path: join(tmpdir(), "omb-steer-grok.png"), mime: "image/png" }])).toBe("refused");
    expect(sent).toEqual([]);
  });
});
