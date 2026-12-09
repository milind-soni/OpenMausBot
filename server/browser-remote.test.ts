// A session's engine beside its Chrome in the Cloud's browser sandbox, through a fake runner client: what it answers, and
// how an unknown outcome is said (a lost call for a tool call, a tripped read for a page read).
import { describe, expect, it } from "vitest";

import { RelayTimeout } from "./browser-relay.ts";
import { runnerEngine } from "./browser-remote.ts";
import { TransportError } from "./browser-runtime.ts";
import { RunnerBusy, RunnerRefused, RunnerUnreachable, type RunnerClient, type RunnerResult, type RunnerStep } from "./cloud-browser/runner.ts";

function fakeRunner(answer: (steps: readonly RunnerStep[]) => RunnerResult[] | Error) {
  const plans: Array<{ steps: readonly RunnerStep[]; deadlineMs: number | undefined }> = [];
  const client: RunnerClient = {
    hello: async () => ({ protocol: 1, agentBrowser: "0.39.0" }),
    plan: async (steps, options = {}) => {
      plans.push({ steps, deadlineMs: options.deadlineMs });
      const given = answer(steps);
      if (given instanceof Error) throw given;
      return given;
    },
  };
  return { client, plans };
}
const ok = (value: unknown): RunnerResult => ({ ok: true, at: 1, ms: 2, value });

describe("a session's engine in the Cloud's browser sandbox", () => {
  it("sends one tool call as one plan of one step, with its timeout, and answers the engine's own result", async () => {
    const result = { content: [{ type: "text", text: "Clicked" }] };
    const { client, plans } = fakeRunner(() => [ok(result)]);
    expect(await runnerEngine(client).tool("agent_browser_click", { selector: "@e2" }, 7_000)).toEqual(result);
    expect(plans).toEqual([{ steps: [{ kind: "tool", name: "agent_browser_click", arguments: { selector: "@e2" }, timeoutMs: 7_000 }], deadlineMs: 7_000 }]);
  });

  it("calls a tool call lost when whether it ran is unknown, and a plain failure when it surely did not run", async () => {
    const lost = [
      new RunnerUnreachable("socket hang up"),
      new RunnerBusy("busy"),
      [{ ok: false, at: 1, ms: 10_000, error: "timed out", timedOut: true }] as RunnerResult[],
      [{ skipped: "deadline", at: 1 }] as RunnerResult[],
      [{ ok: false, at: 1, ms: 3, error: "the browser engine stopped" }] as RunnerResult[],
    ];
    for (const given of lost) {
      await expect(runnerEngine(fakeRunner(() => given).client).tool("agent_browser_click", {}, 1_000)).rejects.toBeInstanceOf(TransportError);
    }
    const failed = runnerEngine(fakeRunner(() => [{ ok: false, at: 1, ms: 3, error: "Expected refusal" }]).client).tool("agent_browser_click", {}, 1_000);
    await expect(failed).rejects.toThrow("Expected refusal");
    await expect(failed).rejects.not.toBeInstanceOf(TransportError);
    const notRunning = runnerEngine(fakeRunner(() => new RunnerRefused(409, "this profile's browser is not running")).client).tool("agent_browser_click", {}, 1_000);
    await expect(notRunning).rejects.toThrow("The browser is not running. Open the page again.");
    await expect(notRunning).rejects.not.toBeInstanceOf(TransportError);
  });

  it("answers a page read as the home's own daemon does, and trips it (RelayTimeout) when unknown", async () => {
    const daemon = { success: true, data: { connected: true, lifecycle: { launched: true } } };
    const { client, plans } = fakeRunner(() => [ok(daemon)]);
    expect(await runnerEngine(client).command({ action: "stream_status" }, 2_000)).toEqual({ success: true, data: daemon.data, launched: true });
    expect(plans[0]!.steps).toEqual([{ kind: "command", body: { action: "stream_status" }, timeoutMs: 2_000 }]);
    // The daemon's own refusal is an answer, not a lost read.
    const refused = runnerEngine(fakeRunner(() => [{ ok: false, at: 1, ms: 1, value: { success: false, error: "Element not found" } }]).client);
    expect(await refused.command({ action: "isenabled", selector: "@e9" }, 1_000)).toEqual({ success: false, data: null, error: "Element not found", launched: false });
    const thrown = runnerEngine(fakeRunner(() => [{ ok: false, at: 1, ms: 1, error: "fetch failed" }]).client);
    expect(await thrown.command({ action: "console" }, 1_000)).toEqual({ success: false, data: null, error: "fetch failed", launched: false });
    await expect(runnerEngine(fakeRunner(() => new RunnerUnreachable("gone")).client).command({ action: "console" }, 1_000)).rejects.toBeInstanceOf(RelayTimeout);
    // The same command as part of a bot's call (an upload, a hover) is a lost call instead.
    await expect(runnerEngine(fakeRunner(() => new RunnerUnreachable("gone")).client).callCommand({ action: "hover", selector: "@e4" }, 1_000)).rejects.toBeInstanceOf(TransportError);
  });

  it("brings a picture home as bytes, read in the sandbox from the screenshot the engine wrote, and none when there is none", async () => {
    const { client, plans } = fakeRunner(() => [ok({ success: true, data: { path: "/home/user/.agent-browser/tmp/screenshots/s.jpg" } }), ok({ base64: Buffer.from("JPEG").toString("base64"), mime: "image/jpeg" })]);
    expect((await runnerEngine(client).screenshot(70, 12_000)).toString()).toBe("JPEG");
    expect(plans[0]!.steps).toEqual([
      { kind: "command", body: { action: "screenshot", format: "jpeg", quality: 70 }, timeoutMs: 12_000 },
      { kind: "file", from: 0, if: { step: 0, path: "success" } },
    ]);
    await expect(runnerEngine(fakeRunner(() => [ok({ success: false }), { skipped: "if", at: 1 }]).client).screenshot(70, 1_000)).rejects.toThrow("could not be pictured");
    await expect(runnerEngine(fakeRunner(() => new RunnerUnreachable("gone")).client).screenshot(70, 1_000)).rejects.toThrow("in time");
  });

  it("answers fill_login's two reads, and nothing else", async () => {
    const { client, plans } = fakeRunner((steps) => [ok({ success: true, data: (steps[0] as unknown as { body: { action: string } }).body.action === "url" ? { url: "https://login.example.com/" } : { result: "{}" } })]);
    const engine = runnerEngine(client);
    expect(await engine.loginEngine(["get", "url"])).toEqual({ url: "https://login.example.com/" });
    expect(await engine.loginEngine(["eval", "1 + 1"])).toEqual({ result: "{}" });
    expect(await engine.loginEngine(["tab", "list"])).toBeNull();
    expect(plans.map((plan) => (plan.steps[0] as unknown as { body: unknown }).body)).toEqual([{ action: "url" }, { action: "evaluate", script: "1 + 1" }]);
    await expect(runnerEngine(fakeRunner(() => new RunnerUnreachable("gone")).client).loginEngine(["get", "url"])).rejects.toThrow("did not answer");
  });
});
