import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BoardItem } from "../../shared/board.ts";
import type { LessonView } from "../../shared/workflows.ts";
import { workflowState } from "../host/workflows.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { callRoute } from "../routes/call-route.ts";
import { createWorkflowStore } from "./store.ts";

const message = { kind: "message", botId: "bot", threadId: "thread", messageId: "answer" };
const work = { kind: "work", threadId: "task", groupId: "room" };
const draft = { when: "an agency is recruiting", doThis: "downrank agency leads", except: "direct hiring", reason: "target direct buyers" };
const save = { mode: "save", draft };
const shared = { ...save, shared: true, deliveryAt: 10 };
const member: SessionRecord = {
  id: "me", tokenHash: "", label: "Member", scopes: ["client"], createdAt: 1, lastSeenAt: 1,
  expiresAt: Date.now() + 10000, email: "me@example.test", membershipAuthority: "team", teamRole: "member",
};
const owner = { kind: "loopback", scopes: ["admin"], desktopViewer: true } as const;
const skill = { name: "agency-leads", description: "agency recruiting", sha256: "a".repeat(64) };
let dir: string;
const close: (() => void)[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lessons-")); });
afterEach(() => {
  while (close.length) close.pop()!();
  rmSync(dir, { recursive: true, force: true });
});

async function fixture(team = false, origin: typeof message | typeof work = message) {
  const host = workflowState(dir, team);
  const path = join(dir, "workflows.sqlite");
  const store = createWorkflowStore(path);
  close.push(host.close, store.close);
  const item: BoardItem = {
    groupId: "room", threadId: "task", createdAt: 1, updatedAt: 20, title: "", state: "ready", attempts: 0,
    needs: [], labels: {}, createdBy: { kind: "person", id: "me", name: "Reviewer" },
    handoff: { target: { kind: "bot", id: "bot" }, review: true, phase: "returned", deliveries: [
      { at: 10, by: "bot", text: "raw Work", reviewer: "Reviewer", feedback: "raw feedback" },
    ] },
  };
  const state = { actor: "me", level: team ? "chat" : "edit", visible: true, confined: false, skill: { ...skill }, loads: 0 };
  const routes = host.routes({
    board: { get: () => item, onChange: () => () => {} },
    store: {
      group: () => ({ id: "room", memberIds: ["bot"] }), groupTaskByThread: () => ({}),
      botByThread: () => ({ id: "bot" }), activePath: () => [{ id: "answer", role: "bot", kind: "text", at: Date.now() }],
    },
    actor: () => state.actor, shared: () => false, privateTo: () => "me", confined: () => state.confined,
    visible: () => ({ member: team, bot: () => true, group: () => true, thread: () => state.visible, level: () => state.level }),
    lessonSkills: () => { state.loads++; return [state.skill]; },
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth: RequestAuth = team ? { kind: "session", via: "cookie", scopes: ["client"], session: member } : owner;
  const request = (suffix: string, body?: unknown, user: RequestAuth = auth) =>
    callRoute(routes, { path: "/api/workflows" + suffix, method: body ? "POST" : "GET", auth: user, body });
  const bound = await request("", { origin });
  expect(bound.status).toBe(200);
  const pathFor = "/" + bound.body.id;
  const post = (input: unknown, requestId = "one", action = "lessons", user: RequestAuth = auth, expectedRevision = 1) =>
    request(pathFor + "/" + action, { input, expectedRevision, requestId }, user);
  const read = () => request(pathFor);
  const confirm = async (input = team && origin.kind === "work" ? shared : save) => {
    const preview = await post({ ...input, mode: "preview" }, "preview");
    expect(preview.body.previewToken).toEqual(expect.any(String));
    return { ...input, draft: preview.body.draft, previewToken: preview.body.previewToken };
  };
  return { read, post, path, store, state, item, auth, host, confirm, bound };
}

it("previews and uses a correction once without recording instructions or command text across restart", async () => {
  const { post, read, path, host, store } = await fixture();
  const once = { mode: "once", draft: { ...draft, reason: "private-marker" } };
  expect((await post({ ...once, mode: "preview" })).body).toMatchObject({ status: "preview", canApply: true });
  expect((await post(once, "twice")).body).toMatchObject({ status: "once", canApply: false, draft: once.draft });
  host.close();
  expect((await read()).body.lessons).toEqual([]);
  expect(readFileSync(path).includes("private-marker")).toBe(false);
  expect(store.db.prepare("SELECT count(*) n FROM workflow_commands").get()).toEqual({ n: 0 });
});

it("pins an authorized match, deduplicates double clicks and retries, and prevents stale or conflicting writes", async () => {
  const { post, read, state, host, confirm } = await fixture();
  const proposal = await confirm();
  const saved = await post(proposal);
  expect(saved.body).toMatchObject({ status: "saved", canApply: true, baseDigest: skill.sha256, draft, destination: skill.name });
  expect((await post(proposal, "double")).body).toEqual(saved.body);
  host.close();
  state.skill.sha256 = "b".repeat(64);
  expect((await post(proposal)).body).toEqual(saved.body);
  expect((await read()).body.lessons).toEqual([saved.body]);
  expect((await post({ ...proposal, draft: { ...draft, reason: "different" } })).status).toBe(409);
  expect((await post(proposal, "stale", "lessons", owner, 2)).status).toBe(409);
  const discard = { lessonId: saved.body.id };
  expect((await post(discard, "remove", "discard-lesson")).body).toMatchObject({ status: "discarded" });
  expect((await post(discard, "remove", "discard-lesson")).body).toMatchObject({ status: "discarded" });
  expect((await read()).body.lessons).toEqual([]);
  expect((await post(proposal)).body).toMatchObject({ status: "discarded" });
});

it("keeps a private Team thread scoped even for editors, forbids widening, and rechecks the source on reconnect", async () => {
  const { post, read, state, store, confirm } = await fixture(true);
  state.level = "edit";
  const saved = await post(await confirm());
  expect(saved.body).toMatchObject({ status: "saved", audience: { kind: "private", personKey: "me" } });
  expect(saved.body.destination).toBeUndefined();
  expect(state.loads).toBe(0);
  expect((await post({ ...save, shared: true }, "share")).status).toBe(403);
  state.actor = "admin";
  expect((await read()).status).toBe(404);
  state.actor = "me";
  state.visible = false;
  expect((await post(save)).status).toBe(404);
  store.forget("team", { personKey: "me" });
  expect(store.db.prepare("SELECT count(*) n FROM workflow_lessons").get()).toEqual({ n: 0 });
});

it("returns a scrubbed preview before deliberate sharing and stores only the confirmed fields", async () => {
  const { post, read, state, path, confirm } = await fixture(true, work);
  expect((await post({ ...shared, mode: "preview", shared: false })).body).toMatchObject({ status: "preview", warnings: ["confirm-sharing"] });
  const sensitive = { ...shared, draft: { ...draft, reason: "ask Zorvane for help at hello@example.test", except: "Zorvane clients" } };
  const preview = (await post({ ...sensitive, mode: "preview" }, "two")).body as unknown as LessonView;
  expect(preview).toMatchObject({ status: "preview", warnings: ["redacted"] });
  expect(JSON.stringify(preview)).not.toMatch(/Zorvane|hello@/);
  expect((await read()).body.lessons).toEqual([]);
  const saved = await post({ ...shared, draft: preview.draft, previewToken: preview.previewToken }, "confirm");
  expect(saved.body).toMatchObject({ status: "suggested", canApply: false, audience: { kind: "room", groupId: "room" } });
  expect(state.loads).toBe(0);
  for (const marker of ["Zorvane", "hello@", "raw feedback", "raw Work"]) expect(readFileSync(path).includes(marker)).toBe(false);
  state.actor = "other";
  expect((await post(shared, "not-reviewer")).status).toBe(403);
  expect((await post({ lessonId: saved.body.id }, "drop", "discard-lesson")).status).toBe(403);
  state.level = "edit";
  expect((await read()).body.lessons).toEqual([expect.objectContaining({ id: saved.body.id, canApply: true })]);
  expect((await post(await confirm(), "editor")).body).toMatchObject({ status: "saved", canApply: true, destination: skill.name });
  state.level = "view";
  expect((await post(shared, "editor")).status).toBe(403);
});

it("checks the exact returned delivery and leaves Work committed if saving fails", async () => {
  const { item, store, post, confirm } = await fixture(true, work);
  const proposal = await confirm();
  const before = structuredClone(item);
  expect((await post({ ...shared, deliveryAt: 9 })).status).toBe(409);
  expect((await post({ ...shared, mode: "apply" })).status).toBe(422);
  expect((await post(shared, "apply", "apply-lesson")).status).toBe(422);
  store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON workflow_lessons BEGIN SELECT RAISE(ABORT,'full'); END");
  expect((await post(proposal)).status).toBe(503);
  expect(item).toEqual(before);
  store.db.exec("DROP TRIGGER fail");
  expect((await post(proposal)).status).toBe(200);
});

it("refuses secrets, invalid fields, forged permissions, guest, script and confined corrections", async () => {
  const { post, state, read } = await fixture();
  for (const input of [{ ...save, draft: { ...draft, reason: "password=private123" } },
    { ...save, draft: { ...draft, when: "  " } }, { ...save, canApply: true }]) {
    expect((await post(input)).status).toBe(422);
  }
  for (const session of [{ token: true }, { audience: "guest" }] as const) {
    const user: RequestAuth = { kind: "session", scopes: ["admin"], via: "bearer", session: { ...member, ...session } };
    expect((await post(save, "one", "lessons", user)).status).toBe(403);
  }
  expect((await post(save, "one", "lessons", { kind: "loopback", scopes: ["admin"] })).status).toBe(403);
  state.confined = true;
  expect((await post(save)).status).toBe(403);
  expect((await read()).body.lessons).toBeUndefined();
});

it("does not expose or retarget a saved skill suggestion when a Work assignment changes", async () => {
  const { post, read, state, item, confirm } = await fixture(true, work);
  state.level = "edit";
  expect((await post(await confirm())).body.destination).toBe(skill.name);
  item.handoff!.target = { kind: "person", key: "someone", name: "New owner" };
  item.handoff!.phase = "assigned";
  expect((await read()).body.lessons).toEqual([]);
  expect((await post(shared)).status).toBe(409);
});

it("keeps an empty optional exception out of the redaction warning", async () => {
  const { post, confirm } = await fixture(true, work);
  const input = { ...shared, draft: { ...draft, except: "" } };
  expect((await post(await confirm(input))).body).toMatchObject({ status: "suggested" });
});

it("rejects a missing preview, changed draft, rematch or changed digest before the first save", async () => {
  const { post, read, state, confirm, bound } = await fixture();
  expect((await post(save)).status).toBe(409);
  expect(bound.body.teaching).toBe("edit");
  const proposal = await confirm();
  expect((await post({ ...proposal, draft: { ...draft, reason: "different" } })).status).toBe(409);
  state.skill.name = "alternate-skill";
  expect((await post(proposal)).status).toBe(409);
  state.skill.name = skill.name;
  state.skill.sha256 = "b".repeat(64);
  expect((await post(proposal)).status).toBe(409);
  expect((await read()).body.lessons).toEqual([]);
  expect((await post(await confirm())).status).toBe(200);
});

it("checks the current reviewer, role, target and delivery between preview and save", async () => {
  const { post, read, state, item, confirm, bound } = await fixture(true, work);
  expect(bound.body.teaching).toBe("suggest");
  const proposal = await confirm();
  expect((await post({ ...proposal, shared: false })).status).toBe(409);
  item.handoff!.target = { kind: "person", key: "a", name: "One" };
  expect((await post(proposal)).status).toBe(409);
  const person = await confirm();
  item.handoff!.target = { kind: "person", key: "b", name: "Two" };
  expect((await post(person)).status).toBe(409);
  item.handoff!.target = { kind: "bot", id: "bot" };
  state.level = "edit";
  expect((await read()).body.teaching).toBe("edit");
  expect((await post(proposal)).status).toBe(409);
  const editor = await confirm();
  state.actor = "other-editor";
  expect((await post(editor)).status).toBe(409);
  state.actor = "me";
  expect((await post(editor)).status).toBe(200);
  item.handoff!.phase = "approved";
  expect((await read()).body).toMatchObject({ teaching: "history", lessons: [{ status: "saved" }] });
  state.level = "view";
  expect((await read()).body.teaching).toBeUndefined();
});
