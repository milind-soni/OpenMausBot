import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { VisibleSet } from "../bot-visibility.ts";
import { json, readBody } from "../harness/http.ts";
import { createRoutineScripts, withRoutineScripts } from "../host/routine-scripts.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { ScriptTools } from "../routine-script.ts";
import { RoutineManager, type RoutineInput } from "../routines.ts";
import { callRoute } from "./call-route.ts";
import { dispatchRoutes } from "./table.ts";
import { createRoutineRoutes } from "./routines.ts";

const servers: Server[] = [];
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const CODE = "await tools.app('github', 'GITHUB_X', {}); return { state: args };";

async function serve(visible = new VisibleSet([], [], { kind: "all" }), authors: ReturnType<typeof createCloudRoutineAuthors> | null = null, limitResetWarning?: (engine: string) => string | undefined) {
  const folder = mkdtempSync(join(tmpdir(), "omb-routine-routes-"));
  folders.push(folder);
  let open: (() => void) | undefined;
  const hold: { wait?: Promise<void> } = {};
  const calls: string[] = [];
  let openCalls = 0;
  const tools = (): ScriptTools => ({
    app: async () => { calls.push("github:GITHUB_X"); openCalls++; try { await hold.wait; return { workflow_runs: [] }; } finally { openCalls--; } },
    shell: async () => ({ ok: true, output: "" }),
    browser: async () => "",
    fetch: async () => ({ status: 200, headers: {}, body: "{}" }),
  });
  const scripted = withRoutineScripts(undefined, createRoutineScripts({ tools }));
  const inFlight = new Set<Promise<unknown>>();
  const checks: typeof scripted = { ...scripted, check: (routine, context) => {
    const checking = scripted.check(routine, context);
    inFlight.add(checking);
    void checking.finally(() => inFlight.delete(checking));
    return checking;
  } };
  const started: string[] = [];
  const manager = new RoutineManager({
    file: join(folder, "routines.json"), botState: () => "ready", createTask: () => ({ threadId: "thread-1" }),
    startTurn: async () => {}, checks, limitResetWarning,
  });
  const routes = [createRoutineRoutes({
    weeklyChange: (_auth,id,_revision,enabled)=>manager.update(id,{enabled}) ?? 404,
    routines: () => manager, visibleFor: () => visible, hiddenRoutineTarget: () => null,
    teamRoutines: { bodyRefusal: () => null, justMe: (_auth, body) => body },
    standIns: () => new Map(), ownHomeOwner: () => true, routineLending: () => false,
    routineModelChecks: { check: () => ({ ok: false, status: 400, error: "no model here" }), bot: () => null, engineSwitchNeedsAsk: () => false },
    withRoutineWriter: (_writer, work) => work(), actorKey: () => "person",
    cloudHome: false, cloudTeam: false, cloudOwnerKey: authors ? "p_" + "a".repeat(22) : null, cloudOutsideKey: "outside", cloudNobodyKey: "nobody",
    cloudOwnerSession: () => Boolean(authors), cloudOwnerPerson: () => false, ownerOrAdmin: () => true,
    cloudRoutineAuthors: authors, phonesRoutineAuthors: null, phonesRoutineEdited: () => {}, moveFrozen: () => false, botsWorking: () => false,
    recordOwnerStartedRun: (runId) => { started.push(runId); },
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    // As the server answers a refusal the manager throws: its status and message.
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })
      .catch((error: { status?: number; message?: string }) => { json(res, error.status ?? 500, { error: error.message }); return true; });
    if (!handled) json(res, 404, { from: "no route" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body?: unknown, method="POST") => {
    const response = await fetch(base + path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as { run?: Record<string, unknown>; error?: string } };
  };
  const turns = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
  // Settled once no script is running, or the only ones running wait on a tool the test holds.
  const settle = async () => {
    await turns();
    while (inFlight.size && openCalls === 0) {
      await Promise.race([Promise.allSettled(inFlight), new Promise((resolve) => setTimeout(resolve, 5))]);
      await turns();
    }
  };
  const create = (extra: Partial<RoutineInput> = {}) => manager.create({
    name: "Watch CI", prompt: "Look at the failed build.", botId: "bot",
    schedule: { type: "interval", everyMinutes: 5, anchorAt: Date.now() + 3_600_000 }, script: { code: CODE, args: { env: "saved" } }, ...extra,
  });
  return {
    manager, calls, started, call, settle, create, base,
    run: (id: string, body?: unknown) => call(`/api/routines/${id}/run`, body),
    state: (id: string) => manager.routineById(id)?.scriptRun?.state,
    hold: () => { hold.wait = new Promise<void>((resolve) => { open = resolve; }); },
    release: () => { open?.(); },
  };
}

it("requires the owner to save the prompt before trusting an old group record", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-group-authors-"));
  folders.push(folder);
  const file = join(folder, "authors.json");
  const authors = createCloudRoutineAuthors(file);
  const h = await serve(undefined, authors);
  const group = h.create({ script: undefined, botIds: ["bot", "second"] });
  expect(group.botIds).toEqual(["bot", "second"]);
  authors.record(group.id, { ...group, botIds: undefined });
  authors.wrote(group.id, "p_" + "a".repeat(22));
  const save = async (patch: Partial<RoutineInput>) => {
    const response = await fetch(h.base + "/api/routines/" + group.id, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
    });
    expect(response.status).toBe(200);
    return createCloudRoutineAuthors(file).authored(group.id, h.manager.routineById(group.id)!);
  };
  expect(await save({ enabled: false })).toBe(false);
  expect(await save({ prompt: group.prompt })).toBe(true);
});

it("returns a useful 400 for an unsupported reset without saving an automation", async () => {
  const { call, manager } = await serve(undefined, null, engine => engine === "personal" ? "Choose a time" : undefined);
  const response = await call("/api/routines", {
    name: "Finish", prompt: "Finish the report.", botId: "bot", schedule: { type: "limit_reset", engine: "personal" },
  });
  expect(response).toEqual({ status: 400, body: { error: "Choose a time" } });
  expect(manager.listRoutines()).toEqual([]);
});

describe("whose work a team's routine is once someone else saves it", () => {
  const patched = async (previous: string | undefined, barred: boolean, body: Record<string, unknown>, member = false) => {
    let writer = previous;
    const held = { id: "r1", name: "Weekly", prompt: "Tidy up", botId: "b" };
    const routes = createRoutineRoutes({
      routines: () => ({ routineById: () => held, update: () => held }) as never, visibleFor: () => new VisibleSet([], [], { kind: "all" }), hiddenRoutineTarget: () => null,
      teamRoutines: { bodyRefusal: () => null, justMe: (_auth, one) => one }, authorBarred: () => barred,
      standIns: () => new Map(), ownHomeOwner: () => true, routineLending: () => false,
      routineModelChecks: { check: () => ({ ok: false, status: 400, error: "no model here" }), bot: () => null, engineSwitchNeedsAsk: () => false },
      withRoutineWriter: (_writer, work) => work(), actorKey: () => "saver",
      cloudHome: true, cloudTeam: true, cloudOwnerKey: null, cloudOutsideKey: "outside", cloudNobodyKey: "nobody",
      cloudOwnerSession: () => !member, cloudOwnerPerson: () => false, ownerOrAdmin: () => !member,
      cloudRoutineAuthors: { record: () => {}, authored: () => false, remove: () => {}, recorded: () => false, forget: () => {}, writer: () => writer, wrote: (_id, who) => { writer = who; } },
      phonesRoutineAuthors: null, phonesRoutineEdited: () => {}, moveFrozen: () => false, botsWorking: () => false, recordOwnerStartedRun: () => {},
    });
    const answer = await callRoute(routes, { method: "PATCH", path: "/api/routines/r1", auth: { kind: "session", scopes: ["client"] } as unknown as RequestAuth, body });
    expect(answer.status).toBe(200);
    return writer;
  };

  it("stays its author's for an admin, and is the admin's own once they write what nobody known wrote", async () => {
    expect([await patched("eve", false, { enabled: true }), await patched("eve", false, { prompt: "Tidy" })]).toEqual(["eve", "eve"]);
    expect([await patched("nobody", false, { enabled: true }), await patched("nobody", false, { prompt: "Tidy" }), await patched(undefined, false, { prompt: "Tidy" })]).toEqual(["nobody", "saver", "saver"]);
  });

  it("is nobody's when someone only turns on what a person who lost the bot wrote, and theirs once they write it", async () => {
    for (const member of [false, true]) {
      expect([await patched("eve", true, { enabled: true }, member), await patched("eve", true, { prompt: "Tidy", enabled: true }, member)]).toEqual(["nobody", "saver"]);
    }
  });
});

describe("POST /api/routines/:id/run", () => {
  it("runs with no body and with an empty one exactly as it did", async () => {
    const h = await serve();
    const routine = h.create();
    for (const body of [undefined, {}]) {
      const answer = await h.run(routine.id, body);
      expect(answer.status).toBe(201);
      expect(answer.body.run).toMatchObject({ routineId: routine.id, manual: true, status: "queued" });
      await h.settle();
      expect(h.state(routine.id)).toEqual({ env: "saved" });
    }
    expect(h.started).toHaveLength(2);
  });

  it("runs with the args the body names, and never sends them back", async () => {
    const h = await serve();
    const routine = h.create();
    for (const [args, seen] of [[{ env: "staging" }, { env: "staging" }], [null, null], [[1, 2], [1, 2]]] as const) {
      const answer = await h.run(routine.id, { args });
      expect(answer.status).toBe(201);
      expect(answer.body.run).not.toHaveProperty("scriptArgs");
      await h.settle();
      expect(h.state(routine.id)).toEqual(seen);
    }
    expect(h.manager.routineById(routine.id)?.script?.args).toEqual({ env: "saved" });
  });

  it("answers 400 for a body that is not an object, names another field, or holds too much", async () => {
    const h = await serve();
    const routine = h.create();
    for (const body of ["null", "[1]", { args: {}, extra: 1 }, { args: "x".repeat(8193) }, { args: { env: "x".repeat(9000) } }]) {
      const answer = await h.run(routine.id, body);
      expect(answer.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(answer.body.error).toBeTruthy();
    }
    await h.settle();
    expect(h.manager.listRuns()).toHaveLength(0);
  });

  it("answers 404 for a routine that is not there or not the caller's to see", async () => {
    const h = await serve();
    expect((await h.run("no-such-routine", { args: {} })).status).toBe(404);
    expect((await h.run("no-such-routine")).status).toBe(404);
    const stranger = await serve(new VisibleSet([{ id: "bot", threadId: "thread-1", visibility: "admins" }], [], { kind: "member", email: "guest@example.com" }));
    const hidden = stranger.create();
    expect((await stranger.run(hidden.id, { args: { env: "staging" } })).status).toBe(404);
    expect((await stranger.run(hidden.id)).status).toBe(201);
    await stranger.settle();
    expect(stranger.state(hidden.id)).toEqual({ env: "saved" });
  });

  it("answers 400 for args of its own on a routine without a script", async () => {
    const h = await serve();
    const routine = h.create({ script: undefined });
    expect(await h.run(routine.id, { args: { env: "staging" } })).toMatchObject({ status: 400, body: { error: expect.stringContaining("script") } });
    expect((await h.run(routine.id)).status).toBe(201);
  });

  it("answers 409 while the routine's script is running", async () => {
    const h = await serve();
    const routine = h.create();
    h.hold();
    const first = await h.run(routine.id, { args: { env: "staging" } });
    expect(first.status).toBe(201);
    await expect.poll(() => h.calls.length).toBe(1);
    expect(h.calls).toEqual(["github:GITHUB_X"]);
    expect(await h.run(routine.id, { args: { env: "other" } })).toMatchObject({ status: 409, body: { error: expect.stringContaining("already running") } });
    h.release(); await h.settle();
    expect(h.state(routine.id)).toEqual({ env: "staging" });
    expect((await h.run(routine.id, { args: { env: "again" } })).status).toBe(201);
    await h.settle();
    expect(h.state(routine.id)).toEqual({ env: "again" });
  });
});

it("checks the revision before toggling a weekly routine and leaves legacy PATCH intact",async()=>{
  const {manager,call,create}=await serve();
  const routine=create({script:undefined});
  const path="/api/routines/"+routine.id;
  const toggle=(enabled:boolean,expectedRevision:unknown)=>call(path,{enabled,expectedRevision},"PATCH");
  expect((await toggle(false,"1")).status).toBe(422);
  expect((await toggle(false,routine.updatedAt)).status).toBe(200);
  expect((await toggle(true,routine.updatedAt)).status).toBe(409);
  expect(manager.routineById(routine.id)?.enabled).toBe(false);
  expect((await call(path,{enabled:true},"PATCH")).status).toBe(200);
});
