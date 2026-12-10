import { describe, expect, it } from "vitest";

import { readResult, scanScript, SCRIPT_CODE_BYTES, SCRIPT_MEMORY_MB, SCRIPT_USES_MAX, SEND_CHARS, type ScriptInput, type ScriptTools } from "./routine-script.ts";
import { callRefusal, runScript, SCRIPT_CALLS_AT_ONCE, SCRIPT_CALLS_PER_RUN, SCRIPTS_AT_ONCE } from "./routine-script-runner.ts";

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
    expect(await run("return { state: { state, now, runs, args, same: JSON.stringify(input) === JSON.stringify({ state, now, runs, args }) } };", { state: { seen: 1 }, runs: 4, args: { k: 2 } }))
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
    expect(await run("await tools.app('github', 'GITHUB_X', {});", { tools: stuck, timeoutMs: 1_000 })).toEqual({ ok: false, error: "The script ran out of time (1 s)." });
    expect(await run("while (true) {}", { timeoutMs: 1_000 })).toMatchObject({ ok: false, error: expect.stringContaining("ran out of time") });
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

  it("runs at most 4 scripts at once across routines; the others wait for a turn", async () => {
    let going = 0, most = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const held = tools({ app: async () => {
      going++; most = Math.max(most, going);
      await gate;
      going--;
      return 1;
    } });
    const runs = Array.from({ length: SCRIPTS_AT_ONCE + 2 }, () => run("await tools.app('github', 'GITHUB_X', {}); return;", { tools: held, timeoutMs: 10_000 }));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(most).toBe(SCRIPTS_AT_ONCE);
    open();
    expect((await Promise.all(runs)).every((outcome) => outcome.ok)).toBe(true);
  });

  it("fails a call at once when the tool's answer can't reach the program", async () => {
    const odd = tools({ app: async () => ({ call: () => 1 }) });
    const started = Date.now();
    expect(await run("await tools.app('github', 'GITHUB_X', {}); return;", { tools: odd, timeoutMs: 10_000 })).toMatchObject({ ok: false, error: expect.stringContaining("could not be handed to the script") });
    expect(Date.now() - started).toBeLessThan(9_000);
  });
});
