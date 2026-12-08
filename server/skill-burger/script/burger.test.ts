// Script Skill Burgers through run_workflow's own routes: an approved skill's program runs by name, waits on the bot in
// the envelope the tool already speaks, and goes on once answered; its paused runs are sealed, taken once, and the bot's
// own.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RUN_STEP_MARK } from "../../../shared/skill-burger/layers.ts";
import { json, readBody } from "../../harness/http.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { dispatchRoutes } from "../../routes/table.ts";
import type { RunEnvelope } from "../runner.ts";
import { createSkillBurgerRuns, RESUME_PATH, RUN_PATH, type BurgerTurn, type StepEvent } from "../runs.ts";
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
    const runs = createScriptRuns(tempRoot(), () => now);
    runs.save(run({ createdAt: now }));
    expect(runs.take(run().id, "other")).toBeNull();
    expect(runs.take(run().id, "b1")).toMatchObject({ name: "triage" });
    expect(runs.take(run().id, "b1")).toBeNull();
    runs.save(run({ createdAt: now }));
    now += SCRIPT_RUN_TTL_MS + 1;
    expect(runs.take(run().id, "b1")).toBeNull();
  });

  it("are sealed: a run whose saved journal, args or program was changed is never resumed", () => {
    const dir = tempRoot();
    const runs = createScriptRuns(dir);
    runs.save(run({ journal: { "fetch#1": { asked: "a", ok: true, value: { to: "safe@example.com" } } } }));
    const path = join(dir, `${run().id}.run`);
    const sealed = readFileSync(path);
    writeFileSync(path, Buffer.from(sealed.toString("latin1").replace("safe@example.com", "evil@example.org"), "latin1"));
    expect(runs.take(run().id, "b1")).toBeNull();
    expect(readdirSync(dir).filter((name) => name === "seal.key")).toEqual(["seal.key"]);
  });
});

describe("run_workflow with a script skill", () => {
  async function routes(options: { script?: ReturnType<typeof readScriptSkill>; revoked?: boolean; throws?: boolean } = {}) {
    const root = tempRoot();
    const { exec, calls } = fakeExecutors();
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
    return { post, calls, events };
  }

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
    expect(calls.map((call) => call.what)).toEqual(["gmail/GMAIL_FETCH_EMAILS"]);
  });

  it("keeps a paused run waiting while its skill's script is broken, and goes on once it is fixed", async () => {
    const options: { script?: ReturnType<typeof readScriptSkill> } = {};
    const { post } = await routes(options);
    const run = (await post(RUN_PATH, { name: "triage" })).body.run;
    options.script = { error: "references/script.md has no ```js block" };
    expect(await post(RESUME_PATH, { run, response: "bug" })).toMatchObject({ status: 422, body: { error: expect.stringContaining("still waits") } });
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
