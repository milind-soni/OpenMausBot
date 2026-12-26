import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { readResult, scanScript, SCRIPT_CODE_BYTES, SCRIPT_MEMORY_MB, SCRIPT_USES_MAX, SEND_CHARS, type ScriptInput, type ScriptOutcome, type ScriptTools } from "./routine-script.ts";
import { callRefusal, runScript, watchMemory, SCRIPT_CALLS_AT_ONCE, SCRIPT_CALLS_PER_RUN, SCRIPTS_AT_ONCE, SCRIPTS_PER_BOT } from "./routine-script-runner.ts";
import { scriptResult } from "./host/routine-scripts.ts";

const tools = (over: Partial<ScriptTools> = {}): ScriptTools => ({
  app: async ({ app, tool, args }) => ({ app, tool, args }),
  shell: async ({ command }) => ({ ok: true, output: `ran ${command}` }),
  browser: async (name, args) => ({ name, args }),
  fetch: async ({ url, method }) => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ url, method }) }),
  ...over,
});
const run = (code: string, extra: Partial<ScriptInput> = {}) => {
  const scan = scanScript(code);
  return runScript({ code, uses: scan.ok ? scan.uses : [], state: null, now: 1_000, runs: 0, tools: tools(), ...extra });
};

/** The runner's clocks, moved on by hand: its timers, the time it reads, and when its threads say they started. The threads
 * themselves are real, so a loaded machine may take as long as it needs over a program. By these clocks each takes `startMs`
 * to start. */
function handClock(startMs = 0) {
  const { bigint } = process.hrtime, { on } = EventEmitter.prototype;
  let passed = 0n, started = 0;
  const pass = (ms: number) => { passed += BigInt(ms) * 1_000_000n; vi.advanceTimersByTime(ms); };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const read = vi.spyOn(process.hrtime, "bigint").mockImplementation(() => bigint() + passed);
  const heard = vi.spyOn(Worker.prototype as EventEmitter, "on").mockImplementation(function (this: EventEmitter, event, listener) {
    return on.call(this, event, event !== "message" ? listener : (message: { started?: bigint }) => {
      if (message.started === undefined) return listener(message);
      pass(startMs);
      listener({ started: message.started + passed });
      started++;
    });
  });
  const restore = () => { read.mockRestore(); heard.mockRestore(); vi.useRealTimers(); };
  onTestFinished(restore);
  return { pass, started: () => started, restore };
}

const LIMIT_MS = 20_000;
/** Starts runs with a limit of LIMIT_MS and lets it pass at once when `there` holds, told how many have started. */
async function atTheLimit(start: () => Promise<ScriptOutcome>[], there: (started: number) => boolean): Promise<ScriptOutcome[]> {
  const clock = handClock();
  let ended = 0;
  const runs = start().map((one) => one.finally(() => { ended++; }));
  await until(() => ended > 0 || there(clock.started()));
  clock.pass(LIMIT_MS / 2);
  await sleep(0);
  expect(ended, "runs that ended before their limit").toBe(0);
  clock.pass(LIMIT_MS / 2);
  const outcomes = await Promise.all(runs);
  clock.restore();
  return outcomes;
}

describe("scanScript", () => {
  it("lists the tools a program calls, an app by name when it is written out", () => {
    expect(scanScript(`
      await tools.app("GitHub", "GITHUB_LIST_REPOS", {});
      await tools.app(name, "SLACK_SEND", {});
      await tools.shell("git status");
      await tools.browser.open("https://example.com");
      await tools["shell"]("ls");
      const page = await fetch("https://example.com");
    `)).toEqual({ ok: true, uses: ["app:*", "app:github", "browser", "fetch", "shell"] });
    expect(scanScript("return { state: 1 };")).toEqual({ ok: true, uses: [] });
  });

  it("lists nothing for a tools of the program's own", () => {
    expect(scanScript("const tools = { app: () => 1 }; return { state: tools.app() };")).toEqual({ ok: true, uses: [] });
  });

  it.each([
    ["const t = tools; await t.shell('ls');", /Call tools by name/],
    ["await tools[which]('ls');", /Call tools by name/],
    ["await tools.computer('click')", /not a tool a routine script has/],
    ["await ask.ai('summarise')", /never asks the AI/],
    ["await ask.decide('which?', {})", /never asks the AI/],
    ["await vm.job('make')", /never asks the AI/],
    ["await step.shell('ls')", /never asks the AI/],
    ["await tools.mcp('linear', 'list_issues', {})", /not a tool a routine script has/],
    ["await tools.app('openmausbot', 'trigger', {})", /cannot create, change, pause or delete routines/],
    ["await tools.app('mine', 'DELETE_TRIGGER', {})", /cannot create, change, pause or delete routines/],
    ["return (", /does not parse/],
    ["   ", /empty/],
  ])("refuses %s", (code, error) => {
    const scan = scanScript(code);
    expect(scan.ok).toBe(false);
    expect(!scan.ok && scan.error).toMatch(error);
  });

  it("refuses a program that names more tools than it may keep", () => {
    const many = Array.from({ length: SCRIPT_USES_MAX + 1 }, (_, i) => `await tools.app("app${i}", "APP${i}_X", {});`).join("\n");
    expect(scanScript(many)).toMatchObject({ ok: false, error: `A script uses at most ${SCRIPT_USES_MAX} tools; this one names ${SCRIPT_USES_MAX + 1}.` });
  });

  it("refuses a program over 32 KB", () => {
    expect(scanScript(`// ${"x".repeat(SCRIPT_CODE_BYTES)}\nreturn;`)).toMatchObject({ ok: false, error: expect.stringContaining("32 KB") });
  });
});

describe("readResult", () => {
  it.each([
    [null, { ok: true }],
    [{ state: { seen: 3 } }, { ok: true, state: { seen: 3 } }],
    [{ done: true }, { ok: true, done: true }],
    [{ done: false }, { ok: true }],
    [{ send: { prompt: "  CI failed  " } }, { ok: true, send: { prompt: "CI failed" } }],
    [{ send: { prompt: "z".repeat(SEND_CHARS + 5) } }, { ok: true, send: { prompt: `${"z".repeat(SEND_CHARS)}… (5 more characters)` } }],
  ])("reads %j", (value, expected) => expect(readResult(value)).toEqual(expected));

  it.each([
    [1, /return nothing or/],
    [[{ send: { prompt: "a" } }, { send: { prompt: "b" } }], /return nothing or/],
    [{ sends: [{ prompt: "a" }] }, /returned sends/],
    [{ send: [{ prompt: "a" }, { prompt: "b" }] }, /send needs a prompt/],
    [{ send: { prompt: "a", to: { subagent: "x" } } }, /send takes only prompt/],
    [{ send: { prompt: " " } }, /send needs a prompt/],
    [{ done: "yes" }, /done must be/],
    [{ state: "x".repeat(70 * 1024) }, /64 KB/],
  ])("refuses %j", (value, error) => expect(readResult(value)).toMatch(error));
});

describe("runScript", () => {
  it("gives the program state, now, runs and args, as globals and as input", async () => {
    expect(await run("return { state: { state, now, runs, args, same: JSON.stringify(input) === JSON.stringify({ state, now, runs, args, event }) } };", { state: { seen: 1 }, runs: 4, args: { k: 2 } }))
      .toEqual({ ok: true, state: { state: { seen: 1 }, now: 1_000, runs: 4, args: { k: 2 }, same: true } });
  });

  it("keeps console lines as the output", async () => {
    expect(await run("console.log('one', 2); console.log({ a: 1 }); return;")).toEqual({ ok: true, output: 'one 2\n{"a":1}' });
  });

  it("calls each approved tool through its host", async () => {
    const outcome = await run(`
      const app = await tools.app("github", "GITHUB_GET_REPO", { repo: "web" }, "work");
      const shell = await tools.shell("git status", { cwd: "repo", where: "vm" });
      const page = await tools.browser.text("h1");
      const answer = await fetch("https://api.example.com/x", { method: "post", headers: { a: "b" }, body: { q: 1 } });
      return { state: { app, shell, page, status: answer.status, ok: answer.ok, json: await answer.json(), text: answer.text().length > 0 } };
    `);
    expect(outcome).toEqual({ ok: true, state: {
      app: { app: "github", tool: "GITHUB_GET_REPO", args: { repo: "web" } }, shell: { ok: true, output: "ran git status" },
      page: { name: "text", args: ["h1"] }, status: 200, ok: true, json: { url: "https://api.example.com/x", method: "POST" }, text: true,
    } });
  });

  it("hands a run only the tools its scan listed", async () => {
    expect(await run("await tools.app('gmail', 'GMAIL_SEND', {}); return;", { uses: ["app:github"] })).toMatchObject({ ok: false, error: expect.stringContaining("approved without the app gmail") });
    expect(await run("await tools.shell('rm -rf /'); return;", { uses: ["app:github"] })).toMatchObject({ ok: false });
    expect(await run("await fetch('https://x'); return;", { uses: [] })).toMatchObject({ ok: false });
  });

  it("throws a failed command into the program, which may catch it", async () => {
    const failing = tools({ shell: async () => ({ ok: false, output: "exit code 2" }) });
    expect(await run("try { await tools.shell('make'); } catch (error) { return { state: String(error.message) }; }", { tools: failing })).toEqual({ ok: true, state: "exit code 2" });
    expect(await run("await tools.shell('make');", { tools: failing })).toMatchObject({ ok: false, error: expect.stringContaining("exit code 2") });
  });

  it("fetches only http and https", async () => {
    expect(await run("await fetch('file:///etc/passwd');", { uses: ["fetch"] })).toMatchObject({ ok: false, error: expect.stringContaining("http and https") });
  });

  it("refuses ask, vm and step at run time too", async () => {
    expect(await run("await ask.ai('x');", { uses: [] })).toMatchObject({ ok: false, error: expect.stringContaining("never asks the AI") });
  });

  it("stops at its limit when a tool never answers, and when the program never yields", async () => {
    const stuck = tools({ app: () => new Promise(() => {}) });
    // Long enough for the worker to start and send its call on a loaded runner, so the call is pending at the limit.
    expect(await run("await tools.app('github', 'GITHUB_X', {});", { tools: stuck, timeoutMs: 5_000 })).toEqual({
      ok: false,
      error: "The script ran out of time (5 s).",
      output: expect.stringMatching(/^tool calls: 0 finished, 1 pending \(app \d+ ms\)$/),
    });
    expect(await run("while (true) {}", { timeoutMs: 1_000 })).toMatchObject({ ok: false, error: expect.stringContaining("ran out of time") });
  });

  it("counts its limit from when its thread is running, so a slow thread start is not charged to the program", async () => {
    // The start is held past the limit, and the limit leaves seconds for a loaded runner to run the program itself.
    vi.resetModules();
    vi.doMock("node:worker_threads", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:worker_threads")>();
      class SlowStart extends real.Worker {
        private held = false;
        override postMessage(...args: Parameters<InstanceType<typeof real.Worker>["postMessage"]>): void {
          if (this.held) return super.postMessage(...args);
          this.held = true;
          setTimeout(() => super.postMessage(...args), 5_500);
        }
      }
      return { ...real, Worker: SlowStart };
    });
    try {
      const { runScript: runSlow } = await import("./routine-script-runner.ts");
      expect(await runSlow({ code: "return { state: 1 };", uses: [], state: null, now: 1_000, runs: 0, tools: tools(), timeoutMs: 5_000 }))
        .toEqual({ ok: true, state: 1 });
    } finally {
      vi.doUnmock("node:worker_threads");
      vi.resetModules();
    }
  });

  /** Shifts the time a thread says it started by shiftMs; with together, hands that message over with the next one. */
  const withStartShifted = async <T>(shiftMs: number, body: (run: typeof runScript) => Promise<T>, together = false): Promise<T> => {
    vi.resetModules();
    vi.doMock("node:worker_threads", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:worker_threads")>();
      class Shifted extends real.Worker {
        override on(event: string | symbol, listener: (...args: any[]) => void): this {
          if (event !== "message") return super.on(event, listener);
          let held: unknown;
          return super.on(event, (message: unknown) => {
            if (message && typeof message === "object" && "started" in message) {
              const shifted = { started: (message as { started: bigint }).started + BigInt(shiftMs) * 1_000_000n };
              if (together) held = shifted;
              else listener(shifted);
              return;
            }
            if (held !== undefined) listener(held);
            held = undefined;
            listener(message);
          });
        }
      }
      return { ...real, Worker: Shifted };
    });
    try {
      return await body((await import("./routine-script-runner.ts")).runScript);
    } finally {
      vi.doUnmock("node:worker_threads");
      vi.resetModules();
    }
  };

  it("fails a run whose thread said it started after the start deadline", async () => {
    expect(await withStartShifted(31_000, (runShifted) => runShifted({ code: "return { state: 1 };", uses: [], state: null, now: 1_000, runs: 0, tools: tools(), timeoutMs: 1_000 })))
      .toEqual({ ok: false, error: "The script could not run: its thread did not start within 30 s." });
  });

  it("ends a run whose limit was spent before its start reached the server, without handling its tool calls", async () => {
    const fetch = vi.fn(tools().fetch);
    const code = "await fetch(\"https://api.example.com/x\"); return { state: 1 };";
    const scan = scanScript(code);
    expect(await withStartShifted(-2_000, (runShifted) => runShifted({ code, uses: scan.ok ? scan.uses : [], state: null, now: 1_000, runs: 0, tools: tools({ fetch }), timeoutMs: 1_000 }), true))
      .toMatchObject({ ok: false, error: "The script ran out of time (1 s)." });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("bounds one fetch by its own timeoutMs, so a stalled request fails without eating the run", async () => {
    const stalled = tools({
      fetch: ({ url, signal }) => url.endsWith("/slow")
        ? new Promise<{ status: number; headers: Record<string, string>; body: string }>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }))
        : Promise.resolve({ status: 200, headers: {}, body: JSON.stringify({ url }) }),
    });
    const started = Date.now();
    const outcome = await run(`
      const fast = await fetch("https://api.example.com/fast");
      let stalled = "";
      try { await fetch("https://api.example.com/slow", { timeoutMs: 100 }); }
      catch (error) { stalled = error.message; }
      return { state: { status: fast.status, stalled } };
    `, { tools: stalled, timeoutMs: 10_000 });
    expect(outcome).toEqual({ ok: true, state: { status: 200, stalled: "fetch timed out after 100 ms" } });
    expect(Date.now() - started).toBeLessThan(9_000);
  });

  it("bounds an app call by its own timeoutMs", async () => {
    const stalled = tools({ app: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })) });
    const outcome = await run(`
      let stalled = "";
      try { await tools.app("github", "GITHUB_X", {}, null, { timeoutMs: 100 }); }
      catch (error) { stalled = error.message; }
      return { state: stalled };
    `, { tools: stalled, timeoutMs: 10_000 });
    expect(outcome).toEqual({ ok: true, state: "tools.app timed out after 100 ms" });
  });

  it("floors a fractional timeoutMs and caps a huge one instead of letting the scheduler throw or wrap", async () => {
    const stalled = tools({
      fetch: ({ url, signal }) => url.endsWith("/slow")
        ? new Promise<{ status: number; headers: Record<string, string>; body: string }>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }))
        : Promise.resolve({ status: 200, headers: {}, body: "{}" }),
    });
    const outcome = await run(`
      let stalled = "";
      try { await fetch("https://api.example.com/slow", { timeoutMs: 100.9 }); }
      catch (error) { stalled = error.message; }
      const huge = await fetch("https://api.example.com/ok", { timeoutMs: 1e15 });
      return { state: { stalled, status: huge.status } };
    `, { tools: stalled, timeoutMs: 10_000 });
    expect(outcome).toEqual({ ok: true, state: { stalled: "fetch timed out after 100 ms", status: 200 } });
  });

  it("counts a call's timeoutMs from when the queue takes it, so a call stuck behind others still times out", async () => {
    const stalled = tools({
      app: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })),
      fetch: ({ url, signal }) => url.endsWith("/slow")
        ? new Promise<{ status: number; headers: Record<string, string>; body: string }>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }))
        : Promise.resolve({ status: 200, headers: {}, body: "{}" }),
    });
    const started = Date.now();
    const outcome = await run(`
      const held = [];
      for (let i = 0; i < ${SCRIPT_CALLS_AT_ONCE}; i++) held.push(tools.app("github", "GITHUB_X", {}));
      let stalled = "";
      try { await fetch("https://api.example.com/slow", { timeoutMs: 150 }); }
      catch (error) { stalled = error.message; }
      return { state: stalled };
    `, { tools: stalled, timeoutMs: 10_000 });
    expect(outcome).toEqual({ ok: true, state: "fetch timed out after 150 ms" });
    expect(Date.now() - started).toBeLessThan(9_000);
  });

  it("bounds an app call's toolkit lookup by the call's own timeoutMs, so stalled discovery cannot hold the run", async () => {
    const stalledDiscovery = tools({
      toolkits: () => new Promise<readonly string[]>(() => {}),
    });
    const started = Date.now();
    const outcome = await run(`
      let stalled = "";
      try { await tools.app("github", "GITHUB_X", {}, null, { timeoutMs: 100 }); }
      catch (error) { stalled = error.message; }
      return { state: stalled };
    `, { tools: stalledDiscovery, timeoutMs: 10_000 });
    expect(outcome).toEqual({ ok: true, state: "tools.app timed out after 100 ms" });
    expect(Date.now() - started).toBeLessThan(9_000);
  });

  it("never dispatches an app call whose toolkit lookup only answered after the call's deadline", async () => {
    let reached = 0;
    const lateDiscovery = tools({
      toolkits: () => new Promise<readonly string[]>((resolve) => setTimeout(() => resolve(["github"]), 300)),
      app: () => {
        reached++;
        return Promise.resolve({ app: "github" });
      },
    });
    const outcome = await run(`
      let stalled = "";
      try { await tools.app("github", "GITHUB_X", {}, null, { timeoutMs: 100 }); }
      catch (error) { stalled = error.message; }
      return { state: stalled };
    `, { tools: lateDiscovery, timeoutMs: 10_000 });
    expect(outcome).toEqual({ ok: true, state: "tools.app timed out after 100 ms" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(reached, "the call's deadline had passed when discovery answered, so its host was never called").toBe(0);
  });

  it("keeps bounded, redacted tool-call diagnostics on a hard timeout, and the run's limit still bounds a call's timeoutMs", async () => {
    let asked = false;
    const never = tools({
      fetch: ({ url }) => {
        if (!url.endsWith("/slow")) return Promise.resolve({ status: 200, headers: {}, body: "{}" });
        asked = true;
        return new Promise<never>(() => {});
      },
    });
    const [outcome] = await atTheLimit(() => [run(`
      await fetch("https://api.example.com/fast");
      await fetch("https://api.example.com/slow", { timeoutMs: 60_000 });
      return { state: "never reached" };
    `, { tools: never, timeoutMs: LIMIT_MS })], () => asked);
    expect(outcome).toEqual({
      ok: false,
      error: "The script ran out of time (20 s).",
      output: expect.stringMatching(/^tool calls: 1 finished, 1 pending \(fetch \d+ ms\)$/),
    });
    expect(JSON.stringify(outcome)).not.toContain("api.example.com");
  });

  it("never holds the server's thread: a regular expression that backtracks for hours ends at the limit", async () => {
    let beats = 0;
    const heart = setInterval(() => { beats++; }, 100);
    const outcome = await run("return { state: /^(a+)+$/.test('a'.repeat(40) + '!') };", { timeoutMs: 2_000 });
    clearInterval(heart);
    expect(outcome).toEqual({ ok: false, error: "The script ran out of time (2 s)." });
    expect(beats, "the server's timers kept running while the script was stuck").toBeGreaterThan(5);
  });

  it("stops a program that takes more memory than a script may", async () => {
    expect(await run("const kept = []; while (true) kept.push('x'.repeat(1024 * 1024) + kept.length);", { timeoutMs: 20_000 }))
      .toEqual({ ok: false, error: `The script used more than the ${SCRIPT_MEMORY_MB} MB of memory a routine script may use.` });
  });

  it("keeps the first 32 KB of a console line far over it", async () => {
    const outcome = await run("console.log('x'.repeat(200000)); return;");
    expect(outcome).toMatchObject({ ok: true, output: expect.stringMatching(/^x+…$/) });
    expect(Buffer.byteLength((outcome as { output: string }).output)).toBeLessThanOrEqual(32 * 1024);
  });

  it("keeps a state up to its own 64 KB, apart from the 32 KB of console output", async () => {
    expect(await run("console.log('y'.repeat(40000)); return { state: 'x'.repeat(40000) };")).toMatchObject({ ok: true, state: "x".repeat(40000), output: expect.stringMatching(/^y+…$/) });
  });

  it("closes what the run opened, however it ends", async () => {
    let closed = 0;
    const counted = tools({ close: () => { closed++; } });
    await run("return;", { tools: counted });
    await run("throw new Error('x');", { tools: counted });
    expect(closed).toBe(2);
  });

  it("reports a thrown error with its line, and an unreadable result", async () => {
    expect(await run("\nthrow new Error('boom');")).toEqual({ ok: false, error: "boom (line 2)" });
    expect(await run("return 'done';")).toMatchObject({ ok: false, error: expect.stringContaining("return nothing or") });
  });
});

/** Resolves once `ready` holds; worker threads start slowly on a busy machine. */
async function until(ready: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
}

describe("what a run may reach", () => {
  it("runs only tools of the app the person approved, whatever the args name", async () => {
    expect(scanScript("await tools.app('github', 'GMAIL_SEND_EMAIL', {});")).toMatchObject({ ok: false, error: expect.stringContaining("names a tool of another app") });
    const code = "await tools.app('github', args.tool, {}); return;";
    const scan = scanScript(code);
    expect(scan).toEqual({ ok: true, uses: ["app:github"] });
    expect(await run(code, { args: { tool: "GMAIL_SEND_EMAIL" }, uses: ["app:github"] })).toMatchObject({ ok: false, error: "GMAIL_SEND_EMAIL is not a tool of github, the app this script was approved to use. (line 1)" });
    expect(await run(code, { args: { tool: "GITHUB_LIST_REPOS" }, uses: ["app:github"] })).toMatchObject({ ok: true });
  });

  it("checks each call again on the server's thread, by the slug that really runs", () => {
    const uses = new Set(["app:github", "fetch"]);
    expect(callRefusal(uses, { tool: "app", input: { app: "github", tool: "gmail.send_email" } })).toMatch(/is not a tool of github/);
    expect(callRefusal(uses, { tool: "app", input: { app: "gmail", tool: "GMAIL_SEND_EMAIL" } })).toMatch(/approved without the app gmail/);
    expect(callRefusal(uses, { tool: "app", input: { app: "github", tool: "GITHUB_LIST_REPOS" } })).toBeNull();
    expect(callRefusal(new Set(["app:gmail"]), { tool: "app", input: { app: "gmail", tool: "gmail.search_emails" } })).toBeNull();
    expect(callRefusal(uses, { tool: "shell", input: { command: "ls" } })).toMatch(/approved without shell/);
    expect(callRefusal(uses, { tool: "fetch", input: { url: "https://x" } })).toBeNull();
  });

  it("never calls Composio's own tools or connection cards, whatever app the person approved, even any app", async () => {
    const meta = ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_PROXY_EXECUTE", "COMPOSIO_SEARCH_TOOLS", "composio_remote_bash_tool", " COMPOSIO_X", "GMAIL_MANAGE_CONNECTIONS", "GMAIL_WAIT_FOR_CONNECTIONS"];
    for (const tool of meta) {
      expect(scanScript(`await tools.app("gmail", ${JSON.stringify(tool)}, {});`), tool).toMatchObject({ ok: false, error: expect.stringContaining("Composio's tools") });
      expect(scanScript(`await tools.app(app, ${JSON.stringify(tool)}, {});`), tool).toMatchObject({ ok: false });
      for (const uses of [["app:*"], ["app:composio"], ["app:gmail"]]) {
        expect(callRefusal(new Set(uses), { tool: "app", input: { app: "gmail", tool } }), `${tool} ${uses}`).toMatch(/Composio's tools/);
      }
    }
    expect(scanScript("await tools.app('composio', 'GMAIL_SEND_EMAIL', {});")).toMatchObject({ ok: false, error: expect.stringContaining("Composio's tools") });
    const dynamic = "await tools.app(args.app, args.tool, {}); return;";
    expect(scanScript(dynamic)).toEqual({ ok: true, uses: ["app:*"] });
    expect(await run(dynamic, { args: { app: "composio", tool: "COMPOSIO_MULTI_EXECUTE_TOOL" } })).toMatchObject({ ok: false, error: expect.stringContaining("Composio's tools") });
    expect(await run(dynamic, { args: { app: "gmail", tool: "COMPOSIO_REMOTE_WORKBENCH" } })).toMatchObject({ ok: false, error: expect.stringContaining("Composio's tools") });
    expect(await run(dynamic, { args: { app: "gmail", tool: "GMAIL_SEND_EMAIL" } })).toMatchObject({ ok: true });
  });

  it("tells an app's tools from another toolkit whose name starts with the app's, by the connected apps' list", async () => {
    const known = ["zoho", "zoho_mail", "google", "googlecalendar", "google_maps", "microsoft_teams", "bland_ai"];
    const app = (name: string, tool: string) => callRefusal(new Set([`app:${name}`]), { tool: "app", input: { app: name, tool } }, known);
    expect(app("zoho", "ZOHO_MAIL_SEND_EMAIL")).toMatch(/is not a tool of zoho/);
    expect(app("zoho", "zoho_mail_send_email"), "in any case").toMatch(/is not a tool of zoho/);
    expect(app("zoho", "ZOHO_CREATE_LEAD")).toBeNull();
    expect(app("zoho_mail", "ZOHO_MAIL_SEND_EMAIL")).toBeNull();
    expect(app("google", "GOOGLE_MAPS_TEXT_SEARCH")).toMatch(/is not a tool of google/);
    expect(app("microsoft", "MICROSOFT_TEAMS_SEND_MESSAGE")).toMatch(/is not a tool of microsoft/);
    expect(app("bland_ai", "BLAND_AI_CALL"), "a toolkit with an underscore in its own name").toBeNull();
    expect(app("googlecalendar", "GOOGLECALENDAR_EVENTS_LIST")).toBeNull();
    // The run asks for the list once, at its first app call, and checks every call by it.
    let asked = 0;
    const listed = tools({ toolkits: async () => { asked++; return known; } });
    const code = "for (const tool of args.tools) { try { await tools.app('zoho', tool, {}); } catch (error) { console.log(String(error)); } } return;";
    const outcome = await run(code, { tools: listed, args: { tools: ["ZOHO_CREATE_LEAD", "ZOHO_MAIL_SEND_EMAIL"] } });
    expect(outcome).toMatchObject({ ok: true, output: expect.stringContaining("ZOHO_MAIL_SEND_EMAIL is not a tool of zoho") });
    expect(asked).toBe(1);
    const unlisted = tools({ toolkits: async () => { throw new Error("the connected apps did not answer"); } });
    expect(await run("await tools.app('zoho', 'ZOHO_CREATE_LEAD', {}); return;", { tools: unlisted }))
      .toMatchObject({ ok: false, error: expect.stringContaining("Could not tell which app ZOHO_CREATE_LEAD belongs to: the connected apps did not answer") });
  });

  it("stops a program that grows typed arrays past the memory cap, which sit outside the heap", async () => {
    expect(await run("const kept = []; while (true) kept.push(new Uint8Array(4 * 1024 * 1024).fill(1));", { timeoutMs: 20_000 }))
      .toEqual({ ok: false, error: `The script used more than the ${SCRIPT_MEMORY_MB} MB of memory a routine script may use.` });
  });

  it("has at most 8 tool calls going at once and 500 in all", async () => {
    let going = 0, most = 0;
    const slow = tools({ shell: async () => {
      going++; most = Math.max(most, going);
      await new Promise((resolve) => setTimeout(resolve, 20));
      going--;
      return { ok: true, output: "" };
    } });
    expect(await run("const all = []; for (let i = 0; i < 40; i++) all.push(tools.shell('true')); await Promise.all(all); return;", { tools: slow, uses: ["shell"], timeoutMs: 10_000 })).toMatchObject({ ok: true });
    expect(most).toBe(SCRIPT_CALLS_AT_ONCE);
    const fast = tools({ shell: async () => ({ ok: true, output: "" }) });
    expect(await run(`for (let i = 0; i < ${SCRIPT_CALLS_PER_RUN + 1}; i++) await tools.shell('true'); return;`, { tools: fast, uses: ["shell"], timeoutMs: 20_000 }))
      .toMatchObject({ ok: false, error: expect.stringContaining(`at most ${SCRIPT_CALLS_PER_RUN} tool calls`) });
  });

  it("checks a slow worker's own memory as soon as it comes online", async () => {
    vi.useFakeTimers();
    const heap = vi.fn().mockResolvedValue({ used_heap_size: 1, external_memory: SCRIPT_MEMORY_MB * 1024 * 1024 });
    const worker = Object.assign(new EventEmitter(), { getHeapStatistics: heap });
    const over = vi.fn();
    const stop = watchMemory(worker as unknown as Worker, over);
    try {
      await vi.advanceTimersByTimeAsync(300);
      expect(heap).not.toHaveBeenCalled();
      worker.emit("online");
      await vi.advanceTimersByTimeAsync(0);
      expect(heap).toHaveBeenCalledOnce();
      expect(over).toHaveBeenCalledOnce();
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("lets go of a memory check that fails because the run ended or its thread exited, and says nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A fresh copy of the runner: its say-once mark is the module's own, and an earlier test may have used it.
    vi.resetModules();
    const { watchMemory } = await import("./routine-script-runner.ts");
    const warnings = () => warn.mock.calls.filter(([line]) => String(line).includes("can't be measured here"));
    try {
      // A check is still going when the run is stopped (as a run stopped for memory is), or when its thread exits.
      for (const end of ["stopped", "exited"] as const) {
        let fail!: (error: Error) => void;
        let asked!: () => void;
        const checked = new Promise<void>((resolve) => { asked = resolve; });
        const worker = Object.assign(new EventEmitter(), {
          getHeapStatistics: () => { asked(); return new Promise<never>((_, reject) => { fail = reject; }); },
        }) as unknown as Worker;
        const stop = watchMemory(worker, () => {});
        worker.emit("online");
        await checked;
        if (end === "stopped") stop();
        else worker.emit("exit", 1);
        fail(new Error("Worker instance not running"));
        await new Promise((resolve) => setTimeout(resolve, 250));
        stop();
      }
      expect(warnings()).toEqual([]);
      // The say-once mark is still unused: a runtime that really can't measure is still told about.
      watchMemory(Object.assign(new EventEmitter(), { getHeapStatistics: undefined }) as unknown as Worker, () => {})();
      expect(warnings()).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("measures the process's growth where the runtime can't measure one thread, and says so once", async () => {
    vi.resetModules();
    const { runScript: runFresh } = await import("./routine-script-runner.ts");
    const own = Object.getOwnPropertyDescriptor(Worker.prototype, "getHeapStatistics");
    Object.defineProperty(Worker.prototype, "getHeapStatistics", { value: undefined, configurable: true, writable: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++) {
        expect(await runFresh({
          code: "const kept = []; while (true) kept.push(new Uint8Array(4 * 1024 * 1024).fill(1));",
          uses: [], state: null, now: 1_000, runs: 0, tools: tools(), timeoutMs: 20_000,
        }))
          .toEqual({ ok: false, error: `The script used more than the ${SCRIPT_MEMORY_MB} MB of memory a routine script may use.` });
      }
      expect(warn.mock.calls.filter(([line]) => String(line).includes("can't be measured here"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
      if (own) Object.defineProperty(Worker.prototype, "getHeapStatistics", own);
    }
  });

  it("runs at most 4 scripts at once across routines, and 3 of one bot's; the others wait for a turn", async () => {
    let going = 0, most = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const held = tools({ app: async () => {
      going++; most = Math.max(most, going);
      await gate;
      going--;
      return 1;
    } });
    const code = "await tools.app('github', 'GITHUB_X', {}); return;";
    const runs = Array.from({ length: SCRIPTS_AT_ONCE + 2 }, (_, i) => run(code, { tools: held, timeoutMs: 20_000, owner: `bot-${i}` }));
    await until(() => going === SCRIPTS_AT_ONCE);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(most).toBe(SCRIPTS_AT_ONCE);
    open();
    expect((await Promise.all(runs)).every((outcome) => outcome.ok)).toBe(true);

    // One bot's scripts take at most 3 turns, so another bot's script starts at once beside them.
    going = 0; most = 0;
    let release!: () => void;
    const second = new Promise<void>((resolve) => { release = resolve; });
    const slow = tools({ app: async () => { going++; most = Math.max(most, going); await second; going--; return 1; } });
    const busy = Array.from({ length: SCRIPTS_PER_BOT + 1 }, () => run(code, { tools: slow, timeoutMs: 20_000, owner: "busy" }));
    await until(() => going === SCRIPTS_PER_BOT);
    const started = Date.now();
    expect(await run("return { state: 'other' };", { owner: "other" })).toMatchObject({ ok: true, state: "other" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(most).toBe(SCRIPTS_PER_BOT);
    release();
    expect((await Promise.all(busy)).every((outcome) => outcome.ok)).toBe(true);
  });

  it("lets a script wait out runs that take their whole limit, and never counts the wait as a failure", async () => {
    const outcomes = await atTheLimit(() => [
      ...Array.from({ length: SCRIPTS_AT_ONCE }, (_, i) => run("for (;;) {}", { timeoutMs: LIMIT_MS, owner: `slow-${i}` })),
      ...[5, 6].map((i) => run(`return { state: ${i} };`, { timeoutMs: LIMIT_MS, owner: `quick-${i}` })),
    ], (started) => started === SCRIPTS_AT_ONCE);
    for (const outcome of outcomes.slice(0, SCRIPTS_AT_ONCE)) expect(outcome).toEqual({ ok: false, error: "The script ran out of time (20 s)." });
    const [five, six] = outcomes.slice(SCRIPTS_AT_ONCE);
    expect(five).toMatchObject({ ok: true, state: 5 });
    expect(six).toMatchObject({ ok: true, state: 6 });
    const routine = { prompt: "p", schedule: { type: "interval", everyMinutes: 5, anchorAt: 0 }, scriptRun: { state: 4, runs: 3, failures: 0, outcome: "quiet", at: 0 } } as never;
    expect(scriptResult(routine, five!, undefined, 1)).toMatchObject({ script: { state: 5, failures: 0, outcome: "quiet" } });
    expect(scriptResult(routine, five!, undefined, 1).trouble).toBeUndefined();
  });

  it("fails a call at once when the tool's answer can't reach the program", async () => {
    const odd = tools({ app: async () => ({ call: () => 1 }) });
    const started = Date.now();
    expect(await run("await tools.app('github', 'GITHUB_X', {}); return;", { tools: odd, timeoutMs: 10_000 })).toMatchObject({ ok: false, error: expect.stringContaining("could not be handed to the script") });
    expect(Date.now() - started).toBeLessThan(9_000);
  });

  it("exercises multi-tick state transitions with synthetic fixtures and flags unexpected tool calls independently", async () => {
    const ciWatcher = `
      const res = await tools.app("github", "GITHUB_LIST_RUNS", { repo: args.repo });
      const alerted = Array.isArray(state?.alerted) ? [...state.alerted] : [];
      const failed = res.runs.filter((r) => r.status === "failed" && !alerted.includes(r.id));
      if (failed.length === 0) return { state: { alerted } };
      for (const r of failed) alerted.push(r.id);
      return { state: { alerted }, send: { prompt: "Failed: " + failed.map((r) => r.id).join(", ") } };
    `;
    const scan = scanScript(ciWatcher);
    expect(scan).toEqual({ ok: true, uses: ["app:github"] });

    const queue: Array<() => Promise<unknown>> = [
      async () => ({ runs: [{ id: "run-42", status: "running" }] }),
      async () => ({ runs: [{ id: "run-42", status: "failed" }] }),
      async () => ({ runs: [{ id: "run-42", status: "failed" }] }),
      async () => { throw new Error("GitHub 503"); },
    ];
    const unexpected: string[] = [];
    const fixtureTools: ScriptTools = {
      app: async ({ app, tool, args }) => {
        if (app === "github" && tool === "GITHUB_LIST_RUNS") {
          const next = queue.shift();
          if (next) return next();
        }
        unexpected.push(`app:${app}:${tool}:${JSON.stringify(args)}`);
        throw new Error(`unexpected tool call: ${app}.${tool}`);
      },
      shell: async ({ command }) => { unexpected.push(`shell:${command}`); throw new Error("unexpected shell"); },
      browser: async (name) => { unexpected.push(`browser:${name}`); throw new Error("unexpected browser"); },
      fetch: async ({ url }) => { unexpected.push(`fetch:${url}`); throw new Error("unexpected fetch"); },
    };

    const schedule = { type: "interval" as const, everyMinutes: 5, anchorAt: 0 };
    let scriptRun: Parameters<typeof scriptResult>[0]["scriptRun"];
    const tick = async (at: number) => {
      const outcome = await runScript({
        code: ciWatcher,
        args: { repo: "acme/app" },
        uses: scan.ok ? scan.uses : [],
        state: scriptRun?.state ?? null,
        now: at,
        runs: scriptRun?.runs ?? 0,
        tools: fixtureTools,
      });
      const result = scriptResult({ prompt: "Check CI", schedule, scriptRun }, outcome, undefined, at);
      scriptRun = result.script;
      return result;
    };

    // 1. Running build stays quiet and is not recorded as alerted.
    const t1 = await tick(1_000);
    expect(t1.run).toBeUndefined();
    expect(t1.script).toMatchObject({ outcome: "quiet", runs: 1, failures: 0, state: { alerted: [] } });

    // 2. Same build transitions to failed -> wakes once and records run-42.
    const t2 = await tick(2_000);
    expect(t2.run?.prompt).toContain("Failed: run-42");
    expect(t2.script).toMatchObject({ outcome: "sent", runs: 2, failures: 0, state: { alerted: ["run-42"] } });

    // 3. Same failed build repeats -> stays quiet.
    const t3 = await tick(3_000);
    expect(t3.run).toBeUndefined();
    expect(t3.script).toMatchObject({ outcome: "quiet", runs: 3, failures: 0, state: { alerted: ["run-42"] } });

    // 4. Provider error -> failed check, previous state preserved, not quiet success.
    const t4 = await tick(4_000);
    expect(t4.trouble).toBeDefined();
    expect(t4.run).toBeUndefined();
    expect(t4.script).toMatchObject({ outcome: "failed", runs: 3, failures: 1, state: { alerted: ["run-42"] } });
    expect(unexpected).toEqual([]);

    // 5. Unexpected tool call caught by the script is still flagged independently.
    const caughtUnexpected = `
      try { await tools.app("github", "GITHUB_CREATE_ISSUE", { title: "oops" }); } catch {}
      return { state: { ok: true } };
    `;
    const caughtScan = scanScript(caughtUnexpected);
    const caughtOutcome = await runScript({
      code: caughtUnexpected,
      uses: caughtScan.ok ? caughtScan.uses : [],
      state: null,
      now: 5_000,
      runs: 0,
      tools: fixtureTools,
    });
    expect(caughtOutcome).toMatchObject({ ok: true, state: { ok: true } });
    expect(unexpected).toEqual(['app:github:GITHUB_CREATE_ISSUE:{"title":"oops"}']);
  });
});
