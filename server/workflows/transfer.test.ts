import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readShareFolder } from "../../shared/share-folder.ts";
import type { PortableDraft } from "../../shared/workflows.ts";
import { VisibleSet } from "../bot-visibility.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import { createWorkflowStore } from "./store.ts";

const source = {routineId: "private-id", purpose: "shortlist", selected: ["schedule", "examples", "criteria", "sources"]};
const team = {groupId: "room", reviewerId: "riley",
  assignments: {researcher: "reader", qualifier: "reader", writer: "writer", reviewer: "reader"}};
const cleanups: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) close(); });

function fixture(cloud: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "transfer-"));
  const host = workflowState(dir, cloud);
  const visible = new VisibleSet([], [], {kind: "all"});
  const state = {actor: cloud ? "alex" : "local", manages: true, frozen: false, private: cloud};
  const reviewers = ["alex", "riley"].map(id => ({id, name: id, visible}));
  const bots = [{id: "reader", name: "Reader"}, {id: "writer", name: "Writer"}];
  const groups = [{id: "room", name: "Product", memberIds: bots.map(bot => bot.id)}];
  const routine = {
    id: source.routineId, name: "private-customer", prompt: "private-prompt", target: "bot", botId: "reader",
    schedule: {type: "cron", expression: "0 9 * * 1-5", timeZone: "private-zone"}, enabled: true,
    sourceThreadId: "private-chat", resultsThreadId: "private-results", memory: "private-memory",
    attachments: [{path: "/private-path/private-file"}], credentials: "private-credentials", author: "private-author",
    webhook: "private-webhook", session: "private-session", accounts: "private-account", spend: "private-spend",
    usage: "private-usage", trust: "private-trust", script: "private-script", learnedSkill: "private-lesson",
  };
  const update = vi.fn(), create = vi.fn();
  const handler = host.routes({
    store: {bots, groups, bot: (id: string) => bots.find(b => b.id === id),
      group: (id: string) => groups.find(g => g.id === id)}, board: {onChange() {}},
    actor: () => state.actor, visible: () => visible, reviewers: () => reviewers, managesGroup: () => state.manages,
    routines: () => ({listRoutines: () => [routine], listRuns: () => [], update, create}),
    home: () => state.private ? "alex" : null, privateTo: () => state.private ? "alex" : null,
    shared: () => false, confined: () => false, setupDriver: () => "claudeAgent",
    routineRoutes: {moveFrozen: () => state.frozen},
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth = {kind: "loopback", desktopViewer: true, scopes: ["admin"]} as const;
  const post = (action: string, body: unknown) =>
    callRoute(handler, {method: "POST", auth, path: "/api/workflows/" + action, body});
  const prep = (body: object) => post("prepare-copy", body);
  const preview = async (body: object = source) => {
    const result = await prep(body);
    expect(result).toMatchObject({status: 200});
    return result.body as unknown as PortableDraft;
  };
  const install = ({packet, digest, audiences}: PortableDraft, edits: object = {}, requestId = "save", expectedRevision = 1) => {
    const target = {...team, ...edits};
    return post("import-copy", {requestId, expectedRevision,
      input: {packet, digest, audience: audiences?.[target.groupId] ?? "0".repeat(64), ...target}});
  };
  const check = (packet: string, id: unknown) => post("test-copy", {packet, id});
  const store = createWorkflowStore(join(dir, "workflows.sqlite"));
  const drafts = () => store.db.prepare("SELECT id, actor, selection, status, job FROM workflow_examples").all();
  cleanups.push(() => { store.close(); host.close(); rmSync(dir, {recursive: true, force: true}); });
  return {prep, preview, install, check, post, store, state, routine, visible, reviewers, groups, host, drafts, update, create};
}

it.each([false, true])("rebuilds a safe folder without serializing the original automation (team %s)", async cloud => {
  const f = fixture(cloud);
  const original = structuredClone(f.routine);
  const view = await f.preview();
  expect(view).toMatchObject({version: 1, canInstall: cloud, purpose: "shortlist", schedule: expect.any(String)});
  if (!cloud) expect(view).toMatchObject({bots: [], groups: []});
  expect(JSON.stringify(view)).not.toContain("private-");
  expect(view.examples[0]).toContain(" → ");
  expect(view.omitted.length).toBeGreaterThan(0);
  expect(view.digest).toBe(createHash("sha256").update(view.packet).digest("hex"));
  const folder = readShareFolder(JSON.parse(view.packet).files);
  if (folder.kind !== "package") throw new Error("Expected a template folder");
  expect(folder.scope).toBe("department");
  expect(folder.document.package.routines).toBeUndefined();
  expect(folder.document.package.skills?.entries[0].instructions).toContain(view.criteria[0]);
  const minimal = await f.preview({...source, selected: []});
  expect(minimal).toMatchObject({examples: [], criteria: []});
  expect(minimal.schedule).toBeUndefined();
  expect(minimal.instructions).not.toEqual(view.instructions);
  expect((await f.preview({...source, selected: [...source.selected].reverse()})).packet).toBe(view.packet);
  expect(f.routine).toEqual(original);
  expect(f.drafts()).toHaveLength(0);
});

it("rechecks source ownership even for an admin and refuses arbitrary instructions or selections", async () => {
  const f = fixture(true);
  expect((await f.prep({...source, instructions: "private-injection"})).status).toBe(422);
  expect((await f.prep({...source, selected: ["memory"]})).status).toBe(422);
  expect((await f.prep({...source, selected: ["criteria", "criteria"]})).status).toBe(422);
  expect((await f.prep({...source, routineId: "gone"})).status).toBe(404);
  f.state.actor = "riley";
  expect((await f.prep(source)).status).toBe(404);
  f.state.actor = "alex";
  vi.spyOn(f.visible, "mayChangeRoutine").mockReturnValue(false);
  expect((await f.prep(source)).status).toBe(403);
});

it("checks the shared routine, related threads and every destination on each request", async () => {
  const f = fixture(true);
  f.state.private = false;
  Object.assign(f.routine, {groupId: "room", target: "room-message"});
  f.state.actor = "riley";
  f.groups.push({...f.groups[0], id: "other"});
  const view = await f.preview();
  const first = await f.install(view);
  expect(first.status).toBe(200);
  const second = await f.install(view, {groupId: "other"}, "another");
  expect(second.status).toBe(200);
  expect(second.body.id).not.toBe(first.body.id);
  expect(await f.preview({packet: view.packet})).toMatchObject({
    installed: second.body, installs: [second.body, first.body],
  });
  f.groups.pop();
  expect((await f.preview({packet: view.packet})).installs).toEqual([first.body]);
  f.reviewers.length = 0;
  expect((await f.install(view)).status).toBe(403);
  f.state.frozen = true;
  expect((await f.prep(source)).status).toBe(403);
  f.state.frozen = false;
  vi.spyOn(f.visible, "hides").mockReturnValue(true);
  expect((await f.prep(source)).status).toBe(404);
});

it.each(["shortlist", "summary", "review"])("saves one paused %s draft across teams and retries without inherited access", async purpose => {
  const personal = fixture(false), dest = fixture(true);
  const original = structuredClone(personal.routine);
  const originalView = await personal.preview({...source, purpose});
  const {packet} = originalView;
  expect((await personal.prep({packet})).status).toBe(403);
  expect((await personal.install(originalView)).status).toBe(403);
  const view = await dest.preview({packet});
  expect(view).toMatchObject({canInstall: true, purpose, packet, examples: originalView.examples});
  const result = await dest.install(view);
  expect(result).toMatchObject({status: 200, body: {paused: true, ...team}});
  expect(result.body.id).not.toBe(source.routineId);
  dest.host.close();
  expect(await dest.install(view)).toEqual(result);
  expect(await dest.install(view, {}, "retry")).toEqual(result);
  dest.state.actor = "riley";
  expect((await dest.preview({packet})).installed).toEqual(result.body);
  expect(await dest.install(view)).toEqual(result);
  const rows = dest.drafts();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({status: "paused", actor: "alex"});
  expect(JSON.stringify(rows)).not.toContain("private-");
  expect(JSON.parse(String(rows[0].job))).toMatchObject({enabled: false, outreach: false, groupId: "room",
    reviewerId: "riley", missing: [expect.any(String)], instructions: view.instructions, criteria: view.criteria,
    steps: [{role: "researcher"}, {role: "qualifier"}, {role: "writer", botId: "writer"}, {role: "reviewer"}]});
  expect(await dest.check(packet, result.body.id)).toEqual({status: 200, body: {
    passed: true, cases: view.examples.length, steps: 4, missing: [expect.any(String)],
    outputs: view.examples.map(line => line.split(" → ")[1]),
  }});
  expect(dest.drafts()).toEqual(rows);
  expect(dest.update).not.toHaveBeenCalled();
  expect(dest.create).not.toHaveBeenCalled();
  expect(personal.routine).toEqual(original);
  dest.state.manages = false;
  expect((await dest.check(packet, result.body.id)).status).toBe(403);
  expect((await dest.prep({packet})).status).toBe(403);
  expect((await dest.install(view)).status).toBe(403);
});

it("rejects extra files, unsupported versions, changed instructions and stale requests before installing", async () => {
  const f = fixture(true);
  const view = await f.preview();
  const json = JSON.parse(view.packet);
  for (const packet of ["{", view.packet + " ", JSON.stringify({...json, version: 2}),
      JSON.stringify({...json, files: {...json.files, "README.md": "private-hidden"}}),
      JSON.stringify({...json, files: {...json.files, "team.md": json.files["team.md"] + "extra"}})]) {
    const digest = createHash("sha256").update(packet).digest("hex");
    expect((await f.prep({packet})).status).toBe(422);
    expect((await f.install(view, {packet, digest})).status).toBe(422);
  }
  expect((await f.install(view, {digest: "1".repeat(64)})).status).toBe(409);
  expect((await f.install(view, {}, "save", 2)).status).toBe(409);
  expect((await f.install(view, {assignments: {...team.assignments, writer: "unknown"}})).status).toBe(404);
  expect((await f.install(view, {reviewerId: "gone"})).status).toBe(404);
  expect(f.drafts()).toHaveLength(0);
  expect((await f.install(view)).status).toBe(200);
  expect((await f.install(await f.preview({...source, purpose: "summary"}))).status).toBe(409);
  expect((await f.install(view, {reviewerId: "alex"}, "different")).status).toBe(409);
  expect(f.drafts()).toHaveLength(1);
});

it("binds the preview to every room reader including people who cannot review", async () => {
  const f = fixture(true);
  const view = await f.preview();
  const readOnly = new VisibleSet([], [], {kind: "all"});
  vi.spyOn(readOnly, "level").mockReturnValue("view");
  f.reviewers.push({id: "view-only", name: "Viewer", visible: readOnly});
  expect((await f.install(view)).status).toBe(409);
  expect(f.drafts()).toEqual([]);
  const next = await f.preview();
  expect(next.readers.room.sort()).toEqual(["Reader", "Viewer", "Writer", "alex", "riley"]);
  expect(next.groups[0].reviewers.map(r => r.id)).not.toContain("view-only");
  expect(next.audiences.room).not.toEqual(view.audiences.room);
  f.reviewers.reverse();
  expect((await f.preview()).audiences).toEqual(next.audiences);
  expect((await f.install(next)).status).toBe(200);
});

it.each(["bot", "reviewer", "permission"])("repairs an ineligible %s mapping in the same paused job without reusing old requests", async kind => {
  const f = fixture(true);
  const view = await f.preview();
  const installed = await f.install(view);
  const edits = kind === "bot" ? {assignments: {...team.assignments, writer: "reader"}} : {reviewerId: "alex"};
  expect((await f.install(view, edits, "active")).status).toBe(409);
  if (kind === "bot") f.groups[0].memberIds.pop();
  else if (kind === "reviewer") f.reviewers.pop();
  else {
    const reader = new VisibleSet([], [], {kind: "all"});
    vi.spyOn(reader, "level").mockReturnValue("view");
    f.reviewers[1].visible = reader;
  }
  expect((await f.check(view.packet, installed.body.id)).status).toBe(404);
  const changed = await f.preview({packet: view.packet});
  expect(changed.installed).toBeUndefined();
  if (kind !== "permission") expect((await f.install(view, edits, "stale")).status).toBe(409);
  else expect(changed.audiences.room).toBe(view.audiences.room);
  f.state.manages = false;
  expect((await f.install(changed, edits, "denied")).status).toBe(403);
  f.state.manages = true;
  expect((await f.install(changed, edits)).status).toBe(409);
  const repaired = await f.install(changed, edits, "repair");
  expect(repaired).toEqual({status: 200, body: {...installed.body, ...edits}});
  expect(await f.install(changed, edits, "repair")).toEqual(repaired);
  expect((await f.install(changed, edits)).status).toBe(409);
  expect(f.drafts()).toHaveLength(1);
  expect((await f.preview()).installs).toEqual([repaired.body]);
  expect((await f.check(view.packet, installed.body.id)).body.passed).toBe(true);
});

it("checks only matching paused drafts, blocks tampered jobs and never fabricates a sample", async () => {
  const f = fixture(true);
  const view = await f.preview();
  expect((await f.check(view.packet, "absent")).status).toBe(404);
  const blank = await f.preview({...source, selected: []});
  const empty = await f.install(blank);
  expect(await f.check(blank.packet, empty.body.id)).toMatchObject({status: 200, body: {passed: false, cases: 0, outputs: []}});
  expect((await f.check(view.packet, empty.body.id)).status).toBe(404);
  const saved = await f.install(view, {}, "complete");
  const id = saved.body.id;
  expect((await f.post("test-copy", {packet: view.packet, id, input: "private"})).status).toBe(422);
  f.store.db.prepare("UPDATE workflow_examples SET job=json_set(job,'$.examples[0]','private-case') WHERE id=?").run(String(id));
  const denied = await f.check(view.packet, id);
  expect(denied.status).toBe(409);
  expect(JSON.stringify(denied)).not.toContain("private-case");
  f.store.db.prepare("UPDATE workflow_examples SET status='pending' WHERE id=?").run(String(empty.body.id));
  expect((await f.check(blank.packet, empty.body.id)).status).toBe(404);
});
