import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { WORKFLOW_FILE, workflowSchema } from "../../shared/skill-burger/format.ts";
import { RUN_STEP_MARK } from "../../shared/skill-burger/layers.ts";
import { runText } from "../drivers/agents-workflow-tool.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createExecutors } from "./executors.ts";
import { createRunStates } from "./run-state.ts";
import type { StepExecutors } from "./runner.ts";
import { createSkillBurgerRuns, RESUME_PATH, RUN_PATH, type BurgerTurn, type ScriptLookup, type StepEvent } from "./runs.ts";
import { createScriptRuns } from "./script/state.ts";
import { librarySkillDirectory } from "../skill-library.ts";
import { findWorkflowSkill, removeWorkflowSkill, saveWorkflowSkill } from "./store.ts";

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

async function serve(onPublish?: (event: StepEvent, cancel: () => void) => void, script?: string, scripts?: ScriptLookup) {
  const root = mkdtempSync(join(tmpdir(), "burger-runs-"));
  roots.push(root);
  const bot = `run-burger-${Math.random().toString(36).slice(2, 10)}`;
  const events: StepEvent[] = [];
  const calls: string[] = [];
  const workflow = workflowSchema.parse({
    version: 1, summary: "Email the sheet", args: { to: { default: "a@example.com" } },
    steps: [
      { id: "s1", kind: "app", app: "googlesheets", tool: "GOOGLESHEETS_BATCH_GET", label: "Read the sheet", args: {} },
      { id: "s2", kind: "ai", deterministic: false, label: "Write the body", prompt: "Summarise it.", input: { $step: "s1" } },
      { id: "s3", kind: "app", app: "gmail", tool: "GMAIL_SEND_EMAIL", label: "Send email", args: { to: { $arg: "to" }, body: { $step: "s2" } } },
    ],
  });
  saveWorkflowSkill({ workflow, origin: bot, botIds: [bot], root });
  const exec: StepExecutors = {
    app: async (input) => { calls.push(`${input.tool} ${JSON.stringify(input.args)}`); return { ok: true, output: { rows: [[1]] } }; },
    shell: async () => ({ ok: true, output: "" }), browser: async () => ({ ok: true, output: "" }), file: async () => ({ ok: true, output: "" }),
  };
  const runs = createSkillBurgerRuns({
    dataDir: root, root, executors: () => exec, scripts: scripts ?? (() => script ? { source: script, sha256: "x" } : null),
  });
  let mayEdit = true;
  const turnFor = (botId: string, cancel: () => void): BurgerTurn => ({
    botId, threadId: "t1", cwd: root, mayEditBurgers: mayEdit, internal: async () => ({ ok: false, body: {} }),
    publish: (event) => { onPublish?.(event, cancel); events.push(event); },
  });
  let as = bot;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const turn = turnFor(as, () => res.emit("close"));
      if (!await dispatchRoutes([runs.internalRoutes(turn)], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: {} as RequestAuth, json, readBody })) json(res, 404, {});
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, expectedStatus?: number) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (expectedStatus !== undefined) expect(res.status).toBe(expectedStatus);
    return res.json() as Promise<Record<string, any>>;
  };
  return { post, events, calls, bot, root, exec, actAs: (id: string) => { as = id; }, teamCloud: () => { mayEdit = false; } };
}

const draft = { id: "draft", kind: "ai", deterministic: false, label: "Draft", prompt: "Write a note." };

it("rejects a final AI answer if another worker recovers the step-list lease before commit", async () => {
  let recovered = 0;
  const h = await serve((event) => {
    if (event.type === "item.completed" && !recovered) {
      recovered = createRunStates(join(h.root, "skill-burger-runs"), Date.now, { ownerId: "ab" }).recover();
    }
  });
  saveWorkflowSkill({ name: "draft-note", origin: h.bot, botIds: [], root: h.root, workflow: {
    version: 1, summary: "Draft a note", args: {}, steps: [draft],
  } });
  const { run } = await h.post(RUN_PATH, { name: "draft-note" }, 200);
  expect(await h.post(RESUME_PATH, { run, response: "from-a" }, 500)).toEqual({ error: "Error: Run lease lost" });
  expect(recovered).toBe(1);
  expect(await h.post(RESUME_PATH, { run, response: "from-b" }, 200)).toMatchObject({ status: "ok", output: "from-b" });
  expect(h.calls).toEqual([]);
});

it.each(["step-list", "script"])("keeps a %s checkpoint when the resume disconnects during a file write", async (kind) => {
  let disconnect!: () => void;
  const source = 'const note = await ask.ai("draft", {}); return await step.file("save", { path: "note.txt", content: note })';
  const h = await serve((event, cancel) => {
    if (event.type === "item.started") disconnect = cancel;
  }, kind === "script" ? source : undefined);
  if (kind === "step-list") {
    saveWorkflowSkill({ name: "save-note", origin: h.bot, botIds: [], root: h.root, workflow: {
      version: 1, summary: "Save a note", args: {}, steps: [draft, { id: "save", kind: "file", label: "Save", path: "note.txt", content: { $step: "draft" } }],
    } });
  }
  const { file } = createExecutors({ botId: h.bot, cwd: h.root, internal: async () => ({ ok: false, body: {} }) });
  let writes = 0;
  h.exec.file = async (input) => {
    writes++;
    const result = await file(input);
    disconnect();
    return result;
  };
  const { run } = await h.post(RUN_PATH, { name: "save-note" }, 200);
  const resume = (response: string) => h.post(RESUME_PATH, { run, response }, 200);
  expect(await resume("first")).toMatchObject({ ok: true, status: "cancelled" });
  expect(readFileSync(join(h.root, "note.txt"), "utf8")).toBe("first");
  if (kind === "step-list") {
    const dir = join(h.root, "skill-burger-runs");
    expect(JSON.parse(readFileSync(join(dir, `${run}.json`), "utf8"))).toMatchObject({ waiting: { step: "save", type: "failed", interrupted: true } });
    expect(createRunStates(dir).has(run)).toBe(true);
    expect(await resume("again")).toMatchObject({ status: "needs_input", requiresInput: { type: "ai_step", step: "save", prompt: expect.stringContaining("interrupted") } });
    expect(await resume("verified")).toMatchObject({ status: "ok", output: "verified" });
  } else {
    const dir = join(h.root, "skill-burger-scripts");
    expect(readdirSync(dir)).toContain(`${run}.run`);
    const states = createScriptRuns(dir);
    expect(states.has(run)).toBe(true);
    expect([...states.waiting()]).toMatchObject([{
      id: run, snapshot: "", journal: { "save#1": { ok: false, error: expect.stringContaining("Interrupted before the result was recorded") } },
    }]);
    expect(await resume("again")).toMatchObject({ ok: false, error: { type: "step_failed", message: expect.stringContaining("Interrupted") } });
  }
  expect(writes).toBe(1);
});

it("recovers both stores when the routes start, before the first lookup", async () => {
  const h = await serve();
  const { run } = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  const steps = join(h.root, "skill-burger-runs");
  const scripts = join(h.root, "skill-burger-scripts");
  const options = { ownerId: "ab" };
  expect(createRunStates(steps, Date.now, options).claim(run, h.bot)).not.toBeNull();
  createScriptRuns(scripts, Date.now, options).saveClaimed({
    id: run, name: "notes", botId: h.bot, threadId: "t1", source: "return 1", args: {}, journal: {}, snapshot: "", waiting: [], createdAt: Date.now(),
  });
  createSkillBurgerRuns({ dataDir: h.root, root: h.root });
  expect(readdirSync(steps).filter((name) => name.startsWith(run))).toEqual([`${run}.json`]);
  expect(readdirSync(scripts).filter((name) => name.startsWith(run))).toEqual([`${run}.run`]);
});

it.each(["s2", "s3"])("keeps the original pause if cancelled at %s before sending", async (step) => {
  let stop = true;
  const h = await serve((event, cancel) => {
    if (stop && event.itemId.endsWith(step) && event.type === (step === "s2" ? "item.completed" : "item.started")) cancel();
  });
  const { run } = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  const path = join(h.root, "skill-burger-runs", `${run}.json`);
  const original = readFileSync(path);
  const resume = (response: string) => h.post("/api/internal/skill-burgers/resume", { run, response });
  expect(await resume("ignored")).toMatchObject({ ok: true, status: "cancelled" });
  expect(h.calls).toHaveLength(1);
  expect(readFileSync(path)).toEqual(original);
  stop = false;
  expect(await resume("second")).toMatchObject({ status: "ok" });
  expect(h.calls).toHaveLength(2);
  expect(h.calls[1]).toContain("second");
});

it("releases a pre-execution exception and hands back an interrupted action without repeating it", async () => {
  let fail: StepEvent["type"] | undefined = "item.started";
  const h = await serve((event) => {
    if (event.itemId.endsWith("-s3") && event.type === fail) throw new Error("publish failed");
  });
  const { run } = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  const path = join(h.root, "skill-burger-runs", `${run}.json`);
  const original = readFileSync(path);
  const resume = (response: string) => h.post("/api/internal/skill-burgers/resume", { run, response });
  expect(await resume("first")).toEqual({ error: "Error: publish failed" });
  expect(readFileSync(path)).toEqual(original);
  fail = "item.completed";
  expect(await resume("second")).toEqual({ error: "Error: publish failed" });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    waiting: { step: "s3", type: "failed", interrupted: true }, results: { s2: { state: "done", output: "second" } },
  });
  fail = undefined;
  expect(await resume("second")).toMatchObject({ status: "needs_input", requiresInput: { type: "ai_step", step: "s3" } });
  expect(await resume("verified")).toMatchObject({ status: "ok", output: "verified" });
  expect(h.calls.filter((call) => call.startsWith("GMAIL_SEND_EMAIL"))).toHaveLength(1);
  expect(createRunStates(join(h.root, "skill-burger-runs")).claim(run, h.bot)).toBeNull();
});

it("runs a bot's Skill Burger, hands its AI step back, and goes on once the bot resumes it", async () => {
  const h = await serve();
  const paused = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet", args: { to: "priya@example.com" } });
  expect(paused).toMatchObject({ ok: true, status: "needs_input", requiresInput: { type: "ai_step", step: "s2" } });
  expect(runText(paused)).toContain(`call run_workflow with resume "${paused.requiresInput.resumeToken}"`);
  expect(h.events.map((event) => [event.type, event.title])).toEqual([
    ["item.started", "Read the sheet"], ["item.completed", undefined], ["item.started", "Write the body"],
  ]);
  expect(JSON.parse(h.events[0]!.input!)).toEqual({ [RUN_STEP_MARK]: paused.run, name: "email-the-sheet", step: "s1" });

  h.actAs("another-bot");
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "x" })).toHaveProperty("error");
  h.actAs(h.bot);
  const done = await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "One row." });
  expect(done).toMatchObject({ ok: true, status: "ok" });
  expect(h.calls.at(-1)).toBe('GMAIL_SEND_EMAIL {"to":"priya@example.com","body":"One row."}');
  expect(h.events.filter((event) => event.type === "item.started").map((event) => event.title)).toEqual(["Read the sheet", "Write the body", "Send email"]);
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "again" })).toHaveProperty("error");
});

it("ends a paused run whose Skill Burger was removed before it was resumed", async () => {
  const h = await serve();
  const paused = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  expect(paused).toMatchObject({ ok: true, status: "needs_input" });
  removeWorkflowSkill("email-the-sheet", findWorkflowSkill(h.bot, "email-the-sheet", h.root)!.sha256, h.root);
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "One row." })).toEqual({ error: 'No Skill Burger named "email-the-sheet" here any more, so this run has ended.' });
  expect(h.calls.filter((call) => call.startsWith("GMAIL_SEND_EMAIL"))).toEqual([]);
});

it("keeps a paused run waiting when its Skill Burger is still listed but can't be read", async () => {
  const h = await serve();
  const paused = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  const file = join(librarySkillDirectory(h.root, "email-the-sheet"), WORKFLOW_FILE);
  const kept = readFileSync(file, "utf8");
  const path = join(h.root, "skill-burger-runs", `${paused.run}.json`);
  const bytes = readFileSync(path);
  writeFileSync(file, "{ not json");
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "One row." })).toEqual({ error: 'The Skill Burger "email-the-sheet" couldn\'t be read just now. The run still waits: resume it again once that is fixed.' });
  expect(readFileSync(path)).toEqual(bytes);
  writeFileSync(file, kept);
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "One row." })).toMatchObject({ ok: true, status: "ok" });
});

it("keeps a paused run waiting when the skills library index can't be read", async () => {
  const h = await serve();
  const paused = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  const index = join(h.root, "index.json");
  const kept = readFileSync(index, "utf8");
  writeFileSync(index, "{ not json");
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "One row." })).toEqual({ error: 'The Skill Burger "email-the-sheet" couldn\'t be read just now. The run still waits: resume it again once that is fixed.' });
  writeFileSync(index, kept);
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "One row." })).toMatchObject({ ok: true, status: "ok" });
});

it("changes the steps when asked, with an undo, and refuses a burger that isn't there", async () => {
  const h = await serve();
  const changed = await h.post("/api/internal/skill-burgers/edit", { name: "email-the-sheet", action: "set_when", step: "s3", when: { $step: "s1", path: "rows.0", op: "exists" } });
  expect(changed.skill.layers).toHaveLength(3);
  const undone = await h.post("/api/internal/skill-burgers/undo", { undo: changed.undo });
  expect(undone).toHaveProperty("skill");
  expect(await h.post("/api/internal/skill-burgers/undo", { undo: changed.undo })).toHaveProperty("error");
  expect(await h.post("/api/internal/skill-burgers/run", { name: "nope" })).toHaveProperty("error");
});

it("runs a burger saved from one bot from any other bot, and on a Team Cloud a bot can't change one", async () => {
  const h = await serve();
  h.actAs("a-different-bot");
  const paused = await h.post("/api/internal/skill-burgers/run", { name: "email-the-sheet" });
  expect(paused).toMatchObject({ ok: true, status: "needs_input", requiresInput: { type: "ai_step", step: "s2" } });
  expect(await h.post("/api/internal/skill-burgers/resume", { run: paused.run, response: "Fine." })).toMatchObject({ ok: true, status: "ok" });
  h.teamCloud();
  expect((await h.post("/api/internal/skill-burgers/edit", { name: "email-the-sheet", action: "set_when", step: "s3", when: { $step: "s1", op: "exists" } })).error).toMatch(/whoever saved it/);
});

it("only looks up scripts when the library can rule out a saved workflow", async () => {
  const lookups: string[] = [];
  const h = await serve(undefined, undefined, (_bot, name) => {
    lookups.push(name);
    return { error: "script lookup reached" };
  });
  const run = "/api/internal/skill-burgers/run";
  const index = join(h.root, "index.json");
  const saved = readFileSync(index, "utf8");
  writeFileSync(index, "{ not json");
  expect(await h.post(run, { name: "email-the-sheet" })).toEqual({ error: expect.stringContaining("could not be verified") });
  expect(lookups).toEqual([]);
  writeFileSync(index, saved);
  expect(await h.post(run, { name: "script-only" })).toEqual({ error: "script lookup reached" });
  expect(lookups).toEqual(["script-only"]);
});
