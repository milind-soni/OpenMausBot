// Script Skill Burgers through run_workflow's own routes: an approved skill's program runs by name, waits on the bot in
// the envelope the tool already speaks, and goes on once answered; its paused runs are sealed, taken once, and the bot's
// own.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RUN_STEP_MARK } from "../../../shared/skill-burger/layers.ts";
import { json, readBody } from "../../harness/http.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { dispatchRoutes } from "../../routes/table.ts";
import type { JobStatus, RunEnvelope } from "../runner.ts";
import { createSkillBurgerRuns, RESUME_PATH, RUN_PATH, type BurgerTurn, type StepEvent } from "../runs.ts";
import { createScriptBurgers } from "./burger.ts";
import { fakeExecutors } from "./fake-executors.ts";
import { extractScript, readScriptSkill, SCRIPT_REFERENCE } from "./skill.ts";
import { createScriptRuns, SCRIPT_RUN_TTL_MS, type ScriptRun } from "./state.ts";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
const tempRoot = () => { const root = mkdtempSync(join(tmpdir(), "script-burger-")); roots.push(root); return root; };

const PROGRAM = `const mail = await step.app("fetch", { app: "gmail", tool: "GMAIL_FETCH_EMAILS", args: { query: args.query ?? "is:unread" } })
const route = await ask.decide("route", { label: "Bug or billing?", prompt: "Is the newest message a bug or billing?", cases: ["bug", "billing"], input: mail.messages[0].body })
const summary = await ask.ai("summary", { label: "Summarize", prompt: "Summarize the problem in one line.", input: mail.messages[0].body })
const ticket = await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: { title: mail.messages[0].subject, description: summary } })
return { route, ticket: ticket.id }`;

describe("a script skill's program", () => {
  it("is the one ```js block of references/script.md, and nothing else", () => {
    expect(extractScript("# Triage\n\n```js\nreturn 1\n```\n")).toEqual({ source: "return 1" });
    expect(extractScript("```javascript\nreturn 2\n```")).toEqual({ source: "return 2" });
    expect(extractScript("no code here")).toMatchObject({ error: expect.stringContaining("exactly one") });
    expect(extractScript("```js\nreturn 1\n```\n\n```js\nreturn 2\n```")).toMatchObject({ error: expect.stringContaining("it has 2") });
    expect(extractScript("```js\n\n```")).toMatchObject({ error: expect.stringContaining("empty") });
    const skill = tempRoot();
    writeFileSync(join(skill, "SKILL.md"), "---\nname: triage\n---\n");
    expect(readScriptSkill(join(skill, "SKILL.md"))).toBeNull();
    mkdirSync(join(skill, "references"));
    writeFileSync(join(skill, SCRIPT_REFERENCE), "Triage support mail.\n\n```js\nreturn 1\n```\n");
    expect(readScriptSkill(join(skill, "SKILL.md"))).toEqual({ source: "return 1", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // A path through a file is as missing as no file at all.
    expect(readScriptSkill(join(skill, "SKILL.md", "x"))).toBeNull();
  });
});

describe("paused script runs", () => {
  const run = (over: Partial<ScriptRun> = {}): ScriptRun => ({
    id: "11111111-2222-4333-8444-555555555555", name: "triage", botId: "b1", threadId: "t1", source: "return 1", args: {},
    waiting: [], journal: {}, snapshot: "", createdAt: Date.now(), ...over,
  });

  it("are taken once, only by their own bot, only within a day", () => {
    let now = Date.now();
    const dir = tempRoot();
    const runs = createScriptRuns(dir, () => now);
    runs.save(run({ createdAt: now }));
    expect(runs.take(run().id, "other")).toBeNull();
    expect(runs.take(run().id, "b1")).toMatchObject({ name: "triage" });
    expect(runs.take(run().id, "b1")).toBeNull();
    runs.save(run({ createdAt: now }));
    now += SCRIPT_RUN_TTL_MS + 1;
    expect(runs.claim(run().id, "b1")).toBeNull();
    expect(runs.has(run().id)).toBe(false);
    expect(readdirSync(dir)).toEqual(["seal.key"]);
  });

  it("keeps the owner's file available throughout another bot's claim", () => {
    const dir = tempRoot();
    const saved = run();
    const path = join(dir, `${saved.id}.run`);
    const runs = createScriptRuns(dir);
    runs.save(saved);
    const bytes = readFileSync(path);
    const other = createScriptRuns(dir, () => {
      expect(existsSync(path)).toBe(true);
      return saved.createdAt;
    });
    expect(other.claim(saved.id, "other")).toBeNull();
    expect(readFileSync(path)).toEqual(bytes);
    expect(runs.take(saved.id, saved.botId)).toEqual(saved);
  });

  it("claims the original sealed bytes and restores them once after a restart", () => {
    const dir = tempRoot();
    const runs = createScriptRuns(dir);
    const saved = run();
    runs.save(saved);
    const sealed = readFileSync(join(dir, `${saved.id}.run`));
    expect(runs.claim(saved.id, saved.botId)?.state).toEqual(saved);
    expect(createScriptRuns(dir).claim(saved.id, saved.botId)).toBeNull();
    expect(runs.has(saved.id)).toBe(true);
    const name = readdirSync(dir).find((one) => one.includes(".lease."))!;
    expect(readFileSync(join(dir, name))).toEqual(sealed);
    const restarted = createScriptRuns(dir, Date.now, { ownerId: "ee" });
    expect(restarted.has(saved.id)).toBe(true);
    expect(readFileSync(join(dir, `${saved.id}.run`))).toEqual(sealed);
    const lease = restarted.claim(saved.id, saved.botId)!;
    expect(lease.state).toEqual(saved);
    lease.commit();
    expect(runs.has(saved.id)).toBe(false);
    expect(readdirSync(dir)).toEqual(["seal.key"]);
  });

  it.each(["checkpoint", "replaceClaimed"] as const)("rejects a modified %s at recovery", (method) => {
    const dir = tempRoot();
    const saved = run();
    const lease = createScriptRuns(dir).saveClaimed(saved);
    const original = join(dir, readdirSync(dir).find((one) => one.includes(".lease."))!);
    const previous = readFileSync(original);
    lease[method]({ ...saved, source: "return 2" });
    const path = join(dir, readdirSync(dir).find((one) => one.includes(".lease."))!);
    const bytes = readFileSync(path);
    bytes[0] = bytes[0]! ^ 1;
    writeFileSync(path, bytes);
    writeFileSync(original, previous);
    const restarted = createScriptRuns(dir, Date.now, { ownerId: "ee" });
    expect(restarted.recover()).toBe(0);
    expect(restarted.claim(saved.id, saved.botId)).toBeNull();
    expect(readdirSync(dir)).toEqual(["seal.key"]);
  });

  it("does not create a new seal key while inspecting an unsealed abandoned run", () => {
    const dir = tempRoot();
    const saved = run();
    writeFileSync(join(dir, `${saved.id}.lease.1.x.13.ab.1.aa`), JSON.stringify(saved));
    const runs = createScriptRuns(dir);
    expect(runs.has(saved.id)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("are sealed: a run whose saved journal, args or program was changed is never resumed", () => {
    const dir = tempRoot();
    const runs = createScriptRuns(dir);
    runs.save(run({ journal: { "fetch#1": { asked: "a", ok: true, value: { to: "safe@example.com" } } } }));
    const path = join(dir, `${run().id}.run`);
    const sealed = readFileSync(path);
    writeFileSync(path, Buffer.from(sealed.toString("latin1").replace("safe@example.com", "evil@example.org"), "latin1"));
    expect(runs.claim(run().id, "b1")).toBeNull();
    expect(runs.has(run().id)).toBe(false);
    expect(readdirSync(dir)).toEqual(["seal.key"]);
  });
});

describe("run_workflow with a script skill", () => {
  const noteSource = 'const note = await ask.ai("draft", {}); return await step.file("save", { path: "note", content: note })';

  async function routes(options: { script?: ReturnType<typeof readScriptSkill>; revoked?: boolean; throws?: boolean } = {}) {
    const root = tempRoot();
    const { exec, calls, jobs } = fakeExecutors();
    const events: StepEvent[] = [];
    const runs = createSkillBurgerRuns({ root, dataDir: root, executors: () => exec, scripts: (_bot, name) => {
      if (options.throws) throw new Error("EIO: i/o error");
      return name === "triage" && !options.revoked ? options.script ?? { source: PROGRAM, sha256: "x" } : null;
    } });
    const turn: BurgerTurn = { botId: "b1", threadId: "t1", cwd: root, mayEditBurgers: true, publish: (event) => events.push(event), internal: async () => ({ ok: false, body: {} }) };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!await dispatchRoutes([runs.internalRoutes(turn)], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: {} as RequestAuth, json, readBody })) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as RunEnvelope & { error?: unknown } };
    };
    return { post, calls, events, exec, jobs, dir: join(root, "skill-burger-scripts") };
  }

  it("holds one claim across both job checks, rejects a concurrent resume and recovers the latest job", async () => {
    const source = 'await vm.job("first", { command: "make" }); return await vm.job("second", { command: "check" })';
    const { post, jobs, dir, exec } = await routes({ script: { source, sha256: "x" } });
    const { run } = (await post(RUN_PATH, { name: "triage" })).body;
    const status = exec.job!.status;
    const claims: string[] = [];
    let entered!: () => void;
    let finish!: (value: JobStatus) => void;
    const polling = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<JobStatus>((resolve) => { finish = resolve; });
    const done = { state: "finished" as const, exitCode: 0, stdout: "done", stderr: "" };
    exec.job!.status = async (input) => {
      claims.push(...readdirSync(dir).filter((name) => name.startsWith(run)));
      if (input.processId === jobs[0]!.processId) return done;
      exec.job!.status = status;
      entered();
      return blocked;
    };
    const pending = post(RESUME_PATH, { run, response: "" });
    await polling;
    try {
      expect(claims).toEqual([expect.stringContaining(".lease.0.p."), expect.stringMatching(/\.lease\.[1-9]\d*\.p\./)]);
      expect(claims[0]!.split(".").at(-1)).toBe(claims[1]!.split(".").at(-1));
      expect(createScriptRuns(dir).has(run)).toBe(true);
      expect(await post(RESUME_PATH, { run, response: "" })).toMatchObject({ status: 404 });
      expect(createScriptRuns(dir, Date.now, { ownerId: "ee" }).recover()).toBe(1);
    } finally {
      finish({ state: "running" });
      await pending;
    }
    jobs[1]!.status = done;
    expect((await post(RESUME_PATH, { run, response: "" })).body).toMatchObject({ status: "ok", output: { stdout: "done" } });
    expect(jobs.map((job) => job.command)).toEqual(["make", "check"]);
    expect(createScriptRuns(dir).has(run)).toBe(false);
  });

  it("accepts only the current owner's answer when a script ends at an ask", async () => {
    const dir = tempRoot();
    let now = Date.now();
    const first = createScriptRuns(dir, () => now, { leaseTtlMs: 10 });
    const second = createScriptRuns(dir, () => now);
    const burgers = createScriptBurgers(first);
    const turn = { botId: "b1", threadId: "t1", exec: fakeExecutors().exec, signal: new AbortController().signal, publish() {} };
    const { run } = await burgers.start({ name: "note", source: 'const note = await ask.ai("draft", {}); return note' }, turn);
    const stale = first.claim(run, turn.botId)!;
    expect(second.claim(run, turn.botId)).toBeNull();
    now += 10;
    expect(second.recover()).toBe(1);
    const current = second.claim(run, turn.botId)!;
    await expect(burgers.resume(stale, "from-a", turn)).rejects.toThrow("Run lease lost");
    expect(await createScriptBurgers(second).resume(current, "from-b", turn)).toMatchObject({ status: "ok", output: "from-b" });
    expect(first.has(run)).toBe(false);
  });

  it.each(["caught", "uncaught", "replay"])("propagates an expired lease before a script effect (%s)", async (mode) => {
    const dir = tempRoot();
    let now = Date.now();
    const runs = createScriptRuns(dir, () => now, { leaseTtlMs: 10 });
    const burgers = createScriptBurgers(runs);
    const { exec, calls } = fakeExecutors();
    const turn = { botId: "b1", threadId: "t1", exec, signal: new AbortController().signal, publish() {} };
    const write = 'return await step.file("save", { path: "note", content: note })';
    const source = 'const note = await ask.ai("draft", {}); ' + (mode === "uncaught" ? write : `try { ${write} } catch { return "caught" }`);
    const { run } = await burgers.start({ name: "note", source }, turn);
    const lease = runs.claim(run, "b1")!;
    if (mode === "replay") lease.replaceClaimed({ ...lease.state, snapshot: Buffer.from("old build").toString("base64") });
    const saved = lease.state;
    now += 10;
    await expect(burgers.resume(lease, "first", turn)).rejects.toThrow("Run lease lost");
    expect(calls).toEqual([]);
    const retry = runs.claim(run, "b1")!;
    expect(retry.state).toEqual(saved);
    expect(await burgers.resume(retry, "second", turn)).toMatchObject({ status: "ok", output: "saved note" });
    expect(calls).toEqual([{ kind: "file", what: "note", input: "second" }]);
  });

  it("stops before the next job or a script fallback if a lease expires during a job check", async () => {
    let now = Date.now();
    const runs = createScriptRuns(tempRoot(), () => now, { leaseTtlMs: 10 });
    const { exec, calls } = fakeExecutors({ jobStatus: async () => {
      now += 10;
      return { state: "finished", exitCode: 0, stdout: "", stderr: "" };
    } });
    const started: string[] = [];
    const turn = { botId: "b1", threadId: "t1", exec, signal: new AbortController().signal, publish(event: StepEvent) {
      if (event.type === "item.started") started.push(event.title!);
    } };
    const source = `await vm.job("build", { command: "make" })
      try { await vm.job("check", { command: "check" }) }
      catch { await step.file("fallback", { path: "note", content: "failed" }) }`;
    await expect(createScriptBurgers(runs).start({ name: "build", source }, turn)).rejects.toThrow("Run lease lost");
    expect(started).not.toContain("fallback (file)");
    expect(calls.map((one) => one.what)).toEqual(["make"]);
    expect([...runs.waiting()]).toMatchObject([{ waiting: [{ type: "job", step: "build" }] }]);
  });

  it("keeps an interrupted checkpoint through expiry after a write and cancellation before replay", async () => {
    let now = Date.now();
    const runs = createScriptRuns(tempRoot(), () => now, { leaseTtlMs: 10 });
    const burgers = createScriptBurgers(runs);
    const { exec, calls } = fakeExecutors();
    const file = exec.file;
    exec.file = async (input) => {
      const result = await file(input);
      now += 10;
      return result;
    };
    const turn = { botId: "b1", threadId: "t1", exec, signal: new AbortController().signal, publish() {} };
    const { run } = await burgers.start({ name: "note", source: noteSource }, turn);
    await expect(burgers.resume(runs.claim(run, "b1")!, "first", turn)).rejects.toThrow("Run lease lost");
    const recovered = runs.claim(run, "b1")!;
    expect(recovered.state.snapshot).toBe("");
    expect(await burgers.resume(recovered, "ignored", { ...turn, signal: AbortSignal.abort() })).toMatchObject({
      status: "needs_input", requiresInput: { resumeToken: run },
    });
    const retry = runs.claim(run, "b1")!;
    expect(retry.state).toEqual(recovered.state);
    expect(await burgers.resume(retry, "again", turn)).toMatchObject({ ok: false, error: { message: expect.stringContaining("Interrupted") } });
    expect(calls).toEqual([{ kind: "file", what: "note", input: "first" }]);
  });

  it.each(["snapshot", "before write"])("keeps a script cancelled before its first effect (%s)", async (mode) => {
    const runs = createScriptRuns(tempRoot());
    const burgers = createScriptBurgers(runs);
    const { exec, calls } = fakeExecutors();
    const stop = new AbortController();
    const turn = { botId: "b1", threadId: "t1", exec, signal: stop.signal, publish(event: StepEvent) {
      if (event.type === "item.started") stop.abort();
    } };
    const { run } = await burgers.start({ name: "note", source: noteSource }, turn);
    const lease = runs.claim(run, "b1")!;
    const saved = lease.state;
    if (mode !== "before write") stop.abort();
    const result = await burgers.resume(lease, "ignored", turn);
    expect(result).toMatchObject({ ok: true, status: mode === "before write" ? "cancelled" : "needs_input" });
    expect(calls).toEqual([]);
    expect(runs.take(run, "b1")).toEqual(saved);
  });

  it("does not repeat an interrupted script effect or one whose result was checkpointed", async () => {
    const dir = tempRoot();
    const during = tempRoot();
    const after = tempRoot();
    const runs = createScriptRuns(dir);
    const burgers = createScriptBurgers(runs);
    const { exec, calls } = fakeExecutors();
    const file = exec.file;
    exec.file = (input) => {
      cpSync(dir, during, { recursive: true });
      return file(input);
    };
    const turn = { botId: "b1", threadId: "t1", exec, signal: new AbortController().signal, publish(event: StepEvent) {
      if (event.type === "item.completed") cpSync(dir, after, { recursive: true });
    } };
    const { run } = await burgers.start({ name: "note", source: noteSource }, turn);
    expect(await burgers.resume(runs.claim(run, "b1")!, "hello", turn)).toMatchObject({ status: "ok" });
    const restart = (path: string) => {
      const store = createScriptRuns(path, Date.now, { ownerId: "beef" });
      return createScriptBurgers(store).resume(store.claim(run, "b1")!, "again", turn);
    };
    expect(await restart(during)).toMatchObject({ ok: false, error: { message: expect.stringContaining("Interrupted") } });
    expect(await restart(after)).toMatchObject({ status: "ok", output: "saved note" });
    expect(calls).toEqual([{ kind: "file", what: "note", input: "hello" }]);
  });

  it("replays past an open ask started before an interrupted sibling step", async () => {
    const runs = createScriptRuns(tempRoot());
    const burgers = createScriptBurgers(runs);
    const { exec, calls } = fakeExecutors();
    const stop = new AbortController();
    const file = exec.file;
    exec.file = async (input) => {
      stop.abort();
      return file(input);
    };
    const source = `await ask.ai("first", { prompt: "p" })
      return await Promise.all([
        ask.ai("next", { prompt: "q" }),
        step.file("save", { path: "a", content: "b" }).catch(() => "caught"),
      ])`;
    const turn = (signal = new AbortController().signal) => ({ botId: "b1", threadId: "t1", exec, signal, publish() {} });
    const { run } = await burgers.start({ name: "parallel", source }, turn());
    expect(await burgers.resume(runs.claim(run, "b1")!, "go", turn(stop.signal))).toMatchObject({ ok: true, status: "cancelled" });
    const replay = await burgers.resume(runs.claim(run, "b1")!, "", turn());
    expect(replay).toMatchObject({
      ok: true,
      status: "needs_input",
      steps: [{ id: "first#1", state: "done" }, { id: "save#1", state: "failed" }],
      requiresInput: { type: "ai_step", step: "next" },
    });
    expect(await burgers.resume(runs.claim(run, "b1")!, "answered", turn())).toMatchObject({
      ok: true,
      status: "ok",
      output: ["answered", "caught"],
    });
    expect(calls).toEqual([{ kind: "file", what: "a", input: "b" }]);
    expect(runs.has(run)).toBe(false);
  });

  it("runs by name, hands the bot each judgement in the envelope it knows, and finishes with every step done once", async () => {
    const { post, calls, events } = await routes();
    const first = await post(RUN_PATH, { name: "triage", args: { query: "label:support" } });
    expect(first.body).toMatchObject({ ok: true, status: "needs_input", steps: [{ id: "fetch#1", label: "fetch", state: "done" }],
      requiresInput: { type: "decide", step: "route", label: "Bug or billing?", cases: ["bug", "billing"], input: "Every export since Tuesday crashes.", resumeToken: first.body.run } });
    expect(first.body.requiresInput!.prompt).toContain('Answer with exactly one of: "bug", "billing".');
    const run = first.body.run;
    // An answer that is none of the cases is refused, and the run waits on, still resumable.
    expect((await post(RESUME_PATH, { run, response: "maybe" })).body).toMatchObject({ ok: false, error: { message: 'Answer with one of: "bug", "billing".', resumeToken: run } });
    expect((await post(RESUME_PATH, { run, response: "Bug" })).body).toMatchObject({ status: "needs_input", requiresInput: { type: "ai_step", step: "summary" } });
    expect((await post(RESUME_PATH, { run, response: "Exports crash since Tuesday." })).body).toMatchObject({ ok: true, status: "ok", output: { route: "bug", ticket: "LIN-1" } });
    expect((await post(RESUME_PATH, { run, response: "again" })).status).toBe(404);
    expect(calls.map((call) => call.what)).toEqual(["gmail/GMAIL_FETCH_EMAILS", "linear/LINEAR_CREATE_ISSUE"]);
    expect(calls[0]!.input).toEqual({ query: "label:support" });
    // Each step shows in the chat as a row of this run, so a finished run is never offered as a new burger.
    expect(events.filter((event) => event.type === "item.started").map((event) => JSON.parse(event.input!) as Record<string, unknown>))
      .toEqual([{ [RUN_STEP_MARK]: run, name: "triage", step: "fetch#1" }, { [RUN_STEP_MARK]: run, name: "triage", step: "ticket#1" }]);
  });

  it("never resumes a paused run once the bot no longer has the skill", async () => {
    const options: { revoked?: boolean } = {};
    const { post, calls } = await routes(options);
    const first = await post(RUN_PATH, { name: "triage" });
    expect(first.body).toMatchObject({ status: "needs_input" });
    options.revoked = true;
    const gone = await post(RESUME_PATH, { run: first.body.run, response: "bug" });
    expect(gone).toMatchObject({ status: 404, body: { error: expect.stringContaining("has ended") } });
    options.revoked = false;
    expect((await post(RESUME_PATH, { run: first.body.run, response: "bug" })).status).toBe(404);
    expect(calls.map((call) => call.what)).toEqual(["gmail/GMAIL_FETCH_EMAILS"]);
  });

  it("keeps a paused run waiting while its skill's script is broken, and goes on once it is fixed", async () => {
    const options: { script?: ReturnType<typeof readScriptSkill> } = {};
    const { post, dir } = await routes(options);
    const run = (await post(RUN_PATH, { name: "triage" })).body.run;
    const bytes = readFileSync(join(dir, `${run}.run`));
    options.script = { error: "references/script.md has no ```js block" };
    expect(await post(RESUME_PATH, { run, response: "bug" })).toMatchObject({ status: 422, body: { error: expect.stringContaining("still waits") } });
    expect(readdirSync(dir).filter((name) => name.startsWith(run))).toEqual([`${run}.run`]);
    expect(readFileSync(join(dir, `${run}.run`))).toEqual(bytes);
    delete options.script;
    expect((await post(RESUME_PATH, { run, response: "bug" })).body).toMatchObject({ status: "needs_input", requiresInput: { type: "ai_step", step: "summary" } });
  });

  it("keeps a paused run waiting when looking its skill up fails outright", async () => {
    const options: { throws?: boolean } = {};
    const { post } = await routes(options);
    const run = (await post(RUN_PATH, { name: "triage" })).body.run;
    options.throws = true;
    expect(await post(RESUME_PATH, { run, response: "bug" })).toMatchObject({ status: 422, body: { error: expect.stringContaining("still waits") } });
    delete options.throws;
    expect((await post(RESUME_PATH, { run, response: "bug" })).body).toMatchObject({ status: "needs_input", requiresInput: { type: "ai_step", step: "summary" } });
  });

  it("says why a script skill can't run, and that no burger has a name it doesn't know", async () => {
    const broken = await routes({ script: { error: `${SCRIPT_REFERENCE} must hold exactly one \`\`\`js block with the program; it has 0.` } });
    expect(await broken.post(RUN_PATH, { name: "triage" })).toMatchObject({ status: 422, body: { error: expect.stringContaining("exactly one") } });
    expect((await broken.post(RUN_PATH, { name: "unknown" })).status).toBe(404);
  });

  it("ends with the failed step named, the message redacted and short", async () => {
    const { post } = await routes({ script: { source: 'await step.shell("deploy", { command: "deploy" }); throw new Error("token sk-ant-api03-' + "a".repeat(80) + ' leaked " + "x".repeat(900))', sha256: "x" } });
    const ended = (await post(RUN_PATH, { name: "triage" })).body;
    expect(ended).toMatchObject({ ok: false, error: { type: "runtime_error" } });
    expect(ended.error!.message).not.toContain("sk-ant-api03-aaaa");
    expect(ended.error!.message.length).toBeLessThanOrEqual(400);
  });
});
