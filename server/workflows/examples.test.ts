import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SampleView } from "../../shared/workflows.ts";
import { VisibleSet } from "../bot-visibility.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import { RoutineManager } from "../routines.ts";
import { createWorkflowStore } from "./store.ts";

const preview = { slug: "lead-shortlist", version: 1, rule: "direct" } as const;
const personal = { botId: "bot", timeZone: "Europe/London" };
const kit = { groupId: "room", reviewerId: "alex",
  assignments: { researcher: "bot", qualifier: "bot", writer: "writer", reviewer: "bot" } };
const cleanups: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) close(); });

function fixture(team = false) {
  const dir = mkdtempSync(join(tmpdir(), "example-"));
  const host = workflowState(dir, team);
  const state = { actor: team ? "alex" : "local", manages: true, frozen: false, driver: "claudeAgent", blocked: false };
  const visible = new VisibleSet([], [], {kind: "all"});
  const bots = [{id: "bot", name: "Analyst"}, {id: "writer", name: "Writer"},
    {id: "secret", name: "private-marker", hidden: true}];
  const groups = [{id: "room", name: "Growth", memberIds: ["bot", "writer"]},
    {id: "dm", name: "private-marker", memberIds: ["bot"], dm: true}];
  const start = vi.fn(async () => {});
  const routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "ready",
    createTask: () => null, startTurn: start, startGoal: start });
  const setupApps = vi.fn(async () => []);
  const reviewers = [{id: "alex", name: "Alex", visible}];
  const handler = host.routes({
    store: {bots, groups}, board: {onChange() {}}, actor: () => state.actor, visible: () => visible,
    reviewers: () => reviewers, managesGroup: () => state.manages,
    routines: () => routines, home: () => null, shared: () => false, confined: () => false,
    setupDriver: () => state.driver, setupApps,
    routineRoutes: {
      routines: () => routines,
      moveFrozen: () => state.frozen, hiddenRoutineTarget: () => null, standIns: () => new Map(),
      teamRoutines: {bodyRefusal: () => state.blocked ? {status: 403} : null, justMe: (_: unknown, body: unknown) => body},
      withRoutineWriter: (_: unknown, work: () => unknown) => work(), actorKey: () => state.actor,
      ownerOrAdmin: () => true, ownHomeOwner: () => true, routineLending: () => false,
    },
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth = {kind: "loopback", desktopViewer: true, scopes: ["admin"]} as const;
  const post = (action: string, body: unknown) => callRoute(handler, {method: "POST", auth,
    path: "/api/workflows/" + action, body});
  const read = async (rule = "direct") => {
    const result = await post("try-example", {...preview, rule});
    expect(result.status).toBe(200);
    return result.body as unknown as SampleView;
  };
  const install = (view: SampleView, target: object, requestId = "install") =>
    post("install-example", {expectedRevision: 1, requestId,
      input: {...preview, rule: view.rule, fingerprint: view.fingerprint, ...target}});
  const store = createWorkflowStore(join(dir, "workflows.sqlite"));
  cleanups.push(() => { store.close(); host.close(); routines.close(); rmSync(dir, {recursive: true, force: true}); });
  return { dir, routines, state, host, start, setupApps, post, read, install, visible, reviewers, store };
}

it("previews four local decisions, compares a keyword mistake and resets without files or providers", async () => {
  const f = fixture();
  const before = readdirSync(f.dir);
  const view = await f.read();
  expect(view.cases.map(c => c.after)).toEqual(["downrank","keep","ask","exclude"]);
  expect(view.cases.map(c => c.status)).toEqual(["changed","checked","checked","checked"]);
  expect(view.footprint).toBe("paused-routine");
  expect(JSON.stringify(view)).not.toContain("private-marker");
  expect((await f.read("keyword")).cases[1].after).toBe("downrank");
  expect(await f.read()).toEqual(view);
  expect(readdirSync(f.dir)).toEqual(before);
  expect(f.setupApps).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
});

it("reserves one paused personal routine across retries, resets and a crash after creation", async () => {
  const f = fixture();
  const view = await f.read();
  const create = f.routines.create.bind(f.routines);
  vi.spyOn(f.routines, "create").mockImplementationOnce((...args) => {
    create(...args);
    throw new Error("lost receipt");
  });
  expect((await f.install(view, personal)).status).toBe(503);
  f.host.close();
  const result = await f.install(view, personal);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({paused: true, routineId: expect.any(String)});
  expect(await f.install(view, personal, "another")).toEqual(result);
  expect((await f.install(view, {...personal, botId: "writer"})).status).toBe(409);
  await f.read("baseline");
  expect(f.routines.listRoutines()).toMatchObject([{id: result.body.routineId, enabled: false, nextRunAt: null,
    access: "read-and-draft", target: "bot", botId: "bot", schedule: {timeZone: personal.timeZone}}]);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_results").get()?.n).toBe(0);
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()?.n).toBe(0);
  f.routines.update(String(result.body.routineId), {name: "My real work", enabled: true});
  expect((await f.install(view, personal)).status).toBe(409);
  expect(f.routines.listRoutines()).toMatchObject([{name: "My real work", enabled: true}]);
});

it("rejects unknown packages, stale versions, hidden bots, changed policies and injected instructions", async () => {
  const f = fixture();
  const view = await f.read();
  expect((await f.post("try-example", {...preview, slug: "other"})).status).toBe(422);
  expect((await f.install(view, {...personal, prompt: "Send mail"})).status).toBe(422);
  expect((await f.install(view, {...personal, timeZone: "wrong"})).status).toBe(422);
  expect((await f.install(view, {...personal, fingerprint: "a".repeat(64)})).status).toBe(409);
  expect((await f.install(view, {...personal, botId: "secret"})).status).toBe(404);
  f.state.frozen = true;
  expect((await f.install(view, personal)).status).toBe(403);
  f.state.frozen = false;
  f.state.driver = "other";
  expect((await f.read()).canInstall).toBe(false);
  expect((await f.install(view, personal)).status).toBe(403);
  expect(f.routines.listRoutines()).toEqual([]);
});

it("imports only a paused team mapping, rechecks every role and hides it after access loss", async () => {
  const f = fixture(true);
  const view = await f.read();
  expect(view).toMatchObject({canInstall: true, team: true, footprint: "draft-kit",
    roles: ["researcher","qualifier","writer","reviewer"]});
  expect(JSON.stringify(view)).not.toContain("private-marker");
  expect((await f.install(view, {...kit, assignments: {...kit.assignments, writer: undefined}})).status).toBe(422);
  expect((await f.install(view, {...kit, assignments: {...kit.assignments, writer: "secret"}})).status).toBe(404);
  expect((await f.install(view, {...kit, reviewerId: "gone"})).status).toBe(404);
  expect((await f.install(view, personal)).status).toBe(422);
  const result = await f.install(view, kit);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({...kit, paused: true});
  expect(result.body.routineId).toBeUndefined();
  f.host.close();
  expect((await f.read()).installed).toEqual(result.body);
  expect(await f.install(view, kit, "other")).toEqual(result);
  f.state.manages = false;
  expect((await f.read()).installed).toBeUndefined();
  expect((await f.read()).canInstall).toBe(false);
  expect((await f.install(view, kit)).status).toBe(403);
  f.state.manages = true;
  vi.spyOn(f.visible, "level").mockReturnValue("chat");
  expect((await f.read()).installed).toBeUndefined();
  vi.restoreAllMocks();
  f.reviewers.length = 0;
  expect((await f.read()).installed).toBeUndefined();
  expect((await f.install(view, kit)).status).not.toBe(200);
  expect(f.routines.listRoutines()).toEqual([]);
  expect(f.start).not.toHaveBeenCalled();
  f.host.forget({personKey: "alex"});
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_examples").get()?.n).toBe(0);
});

it("checks the routine policy before reserving an install and shares command IDs with ordinary workflows", async () => {
  const f = fixture();
  const view = await f.read();
  f.state.blocked = true;
  expect((await f.install(view, personal)).status).toBe(403);
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_examples").get()?.n).toBe(0);
  f.state.blocked = false;
  const scope = {tenant: "personal", actor: "local", audience: {kind: "private", personKey: "local"}} as const;
  const origin = {kind: "routine", routineId: "other"} as const;
  const bind = (requestId: string) => f.store.bind(scope, origin, {owner: "local", requestId});
  bind("taken");
  expect((await f.install(view, personal, "taken")).status).toBe(409);
  expect(f.routines.listRoutines()).toHaveLength(0);
  expect((await f.install(view, personal)).status).toBe(200);
  expect(() => bind("install")).toThrow(expect.objectContaining({status: 409}));
});

it("restores a shared draft only to people who saved it and still have access", async () => {
  const f = fixture(true);
  f.reviewers.push({id: "sam", name: "Sam", visible: f.visible});
  const view = await f.read();
  const result = await f.install(view, kit);
  f.state.actor = "sam";
  expect((await f.read()).installed).toBeUndefined();
  expect(await f.install(view, kit)).toEqual(result);
  expect((await f.read()).installed).toEqual(result.body);
  f.host.forget({botId: "writer"});
  expect((await f.read()).installed).toBeUndefined();
});

it("retains a saved team draft for another editor when the installer leaves", async () => {
  const f = fixture(true);
  f.reviewers.push({id: "sam", name: "Sam", visible: f.visible});
  const setup = {...kit, reviewerId: "sam"};
  const view = await f.read();
  const result = await f.install(view, setup);
  f.state.actor = "sam";
  expect(await f.install(view, setup)).toEqual(result);
  f.reviewers.shift();
  f.host.forget({personKey: "alex"});
  f.host.close();
  expect((await f.read()).installed).toEqual(result.body);
  expect(await f.install(view, setup)).toEqual(result);
  f.host.forget({personKey: "sam"});
  expect(f.store.db.prepare("SELECT count(*) n FROM workflow_examples").get()?.n).toBe(0);
});

it("stores a disabled four-step job and updates only the editor's selection, including restoring an earlier draft", async () => {
  const f = fixture(true);
  f.reviewers.push({id: "sam", name: "Sam", visible: f.visible});
  const view = await f.read();
  const first = await f.install(view, kit);
  f.state.actor = "sam";
  expect(await f.install(view, kit)).toEqual(first);
  const edits = {...kit, reviewerId: "sam", assignments: {...kit.assignments, writer: "bot"}};
  const next = await f.install(view, edits, "edit");
  expect(next.status).toBe(200);
  expect(next.body.id).not.toBe(first.body.id);
  f.host.close();
  expect((await f.read()).installed).toEqual(next.body);
  expect(await f.install(view, kit)).toEqual(first);
  expect((await f.read()).installed).toEqual(next.body);
  f.state.actor = "alex";
  expect((await f.read()).installed).toEqual(first.body);
  f.state.actor = "sam";
  expect(await f.install(view, kit, "restore")).toEqual(first);
  expect((await f.read()).installed).toEqual(first.body);
  const row = f.store.db.prepare("SELECT job FROM workflow_examples WHERE id=?").get(String(next.body.id));
  const job = JSON.parse(String(row?.job));
  expect(job).toMatchObject({enabled: false, outreach: false, groupId: "room", reviewerId: "sam",
    missing: ["Lead list"], objective: expect.stringContaining("shortlist"),
    steps: [{role: "researcher"}, {role: "qualifier", instruction: expect.stringContaining("Downrank agencies")},
      {role: "writer", botId: "bot", instruction: expect.stringContaining("Never send outreach")}, {role: "reviewer"}]});
  for (const item of view.cases) expect(row?.job).not.toContain(item.input);
  expect(f.routines.listRoutines()).toEqual([]);
  expect(f.start).not.toHaveBeenCalled();
});
