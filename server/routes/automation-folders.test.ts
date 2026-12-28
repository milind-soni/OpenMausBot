import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { VisibleSet } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import { requiredScope, serviceAllowed, type RequestAuth } from "../request-auth.ts";
import type { RouteContext } from "./pass.ts";
import { createAutomationFolders } from "./automation-folders.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "automation-folders-"));
  dirs.push(dir);
  return dir;
}
const session = (id: string, email: string): Extract<RequestAuth, { kind: "session" }> => ({
  kind: "session", via: "bearer", scopes: ["client"],
  session: { id, email, label: "Test", tokenHash: "", scopes: ["client"], createdAt: 1, lastSeenAt: 1, expiresAt: 2 },
});
const first = session("first", "member@example.test");
const second = session("second", "member@example.test");
const move = { key: "schedule:a", folder: "Publishing", previous: "" };

function fixture(dir = workspace(), own = false) {
  const hidden = new Set<string>();
  const bot = (id: string) => !hidden.has(id);
  const isLive = vi.fn(() => true);
  const folders = createAutomationFolders({ isLive,
    dataDir: dir, actorKey: auth => personKey(auth.session), ownServer: () => own ? { admin: first.session.email! } : null,
    visible: () => ({ everything: false, bot, routineShown: () => true }) as unknown as VisibleSet,
    sources: () => ({
      schedules: [{ id: "a", botId: "one" }], webhooks: [{ id: "b", botId: "two" }], apps: [{ id: "c", botId: "three" }],
    }),
  });
  const call = async (auth: RequestAuth, body?: unknown) => {
    const json = vi.fn();
    await folders.route({
      auth, json, method: body ? "POST" : "GET", path: "/api/automation-folders",
      req: { headers: { "content-type": "application/json" } }, res: { setHeader: vi.fn() }, readBody: async () => body,
    } as unknown as RouteContext);
    return json.mock.calls[0]?.slice(1);
  };
  return { folders, call, hidden, isLive };
}

it("rejects a move if the session ends during the body read", async () => {
  const dir = workspace();
  const { call, isLive } = fixture(dir);
  isLive.mockReturnValueOnce(true).mockReturnValue(false);
  expect(await call(first, move)).toEqual([403, {}]);
  expect(await fixture(dir).call(first)).toEqual([200, { folders: {} }]);
});

it("syncs private folders across devices and restarts without sharing with other people or workspaces", async () => {
  const dir = workspace();
  const { call, folders } = fixture(dir);
  expect(await call(first, move)).toEqual([200, { folders: { "schedule:a": "Publishing" } }]);
  await call(second, { ...move, key: "webhook:b" });
  await call(first, { ...move, key: "app:c" });
  expect(await fixture(dir).call(second)).toEqual([200, { folders: {
    "schedule:a": "Publishing", "webhook:b": "Publishing", "app:c": "Publishing",
  } }]);
  expect(await call(session("other", "other@example.test"))).toEqual([200, { folders: {} }]);
  expect(await fixture().call(first)).toEqual([200, { folders: {} }]);
  folders.forgetPerson(personKey({ id: "first", email: "member@example.test" }));
  expect(await call(first)).toEqual([200, { folders: {} }]);
});

it("checks visibility on reads and writes and refuses a stale device's move", async () => {
  const { call, hidden } = fixture();
  await call(first, move);
  expect((await call(second, { ...move, folder: "Other" }))[0]).toBe(409);
  hidden.add("one");
  expect(await call(first)).toEqual([200, { folders: {} }]);
  expect((await call(first, move))[0]).toBe(404);
  hidden.clear();
  expect(await call(first, { ...move, folder: "", previous: move.folder })).toEqual([200, { folders: {} }]);
  expect((await call(first, { ...move, owner: "other" }))[0]).toBe(400);
  expect((await call(first, { ...move, folder: "x".repeat(81) }))[0]).toBe(400);
});

it("only allows personal clients, never a service or script token", async () => {
  const { call } = fixture();
  expect(requiredScope("POST", "/api/automation-folders")).toBe("client");
  expect(serviceAllowed("GET", "/api/automation-folders")).toBe(false);
  expect((await call({ kind: "loopback", trust: "service", scopes: ["admin"] }))[0]).toBe(403);
  expect((await call({ ...first, session: { ...first.session, token: true } }))[0]).toBe(403);
});

it("shares a single owner's desktop folders only with the intended devices", async () => {
  const { call } = fixture(workspace(), true);
  const local = { kind: "loopback", desktopViewer: true, scopes: ["admin"] } as const;
  expect((await call(local, move))[0]).toBe(200);
  expect(await call(first)).toEqual([200, { folders: { "schedule:a": move.folder } }]);
  const paired = session("phone", "");
  expect(await call(paired)).toEqual([200, { folders: {} }]);
  expect(await call({ ...paired, scopes: ["admin"] })).toEqual([200, { folders: { "schedule:a": move.folder } }]);
  expect((await call({ ...first, via: "ticket" }))[0]).toBe(403);
  expect((await call({ kind: "loopback", scopes: ["admin"] }))[0]).toBe(403);
});

it("gives the owner's paired phone, through the desktop's companion, the owner's folders", async () => {
  const { call } = fixture(workspace(), true);
  await call({ kind: "loopback", desktopViewer: true, scopes: ["admin"] }, move);
  const phone = { kind: "loopback", companionDevice: "device-1", scopes: ["admin"] } as const;
  expect(await call(phone)).toEqual([200, { folders: { "schedule:a": move.folder } }]);
  expect(await call(phone, { ...move, folder: "Later", previous: move.folder })).toEqual([200, { folders: { "schedule:a": "Later" } }]);
  expect((await call({ ...phone, trust: "service" }))[0]).toBe(403);
  expect((await fixture(workspace(), false).call(phone))[0]).toBe(403);
});

it("reports a folder removal failure without interrupting other member cleanup", () => {
  const dir = workspace();
  const { folders } = fixture(dir);
  const path = join(dir, "automation-folders-p_member.json");
  mkdirSync(path);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    folders.forgetPerson("p_member");
    expect(warning).toHaveBeenCalledExactlyOnceWith("Could not remove automation folders", expect.stringMatching(/^E[A-Z_]+$/));
    rmSync(path, { recursive: true });
    writeFileSync(path, "{}");
    folders.forgetPerson("p_member");
    expect(warning).toHaveBeenCalledTimes(1);
    expect(existsSync(path)).toBe(false);
  } finally {
    warning.mockRestore();
  }
});

it("finishes a failed leave on startup without deleting new folders after rejoining", async () => {
  const dir = workspace();
  const who = personKey(first.session);
  const path = join(dir, "automation-folders-" + who + ".json");
  const { folders, call } = fixture(dir);
  const other = session("other", "other@example.test");
  await call(other, move);
  mkdirSync(path);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    folders.forgetPerson(who);
    expect(() => folders.requireRemovalRecorded(who)).not.toThrow();
    expect((await call(first))[0]).toBe(503);
    expect((await call(first, move))[0]).toBe(503);
    expect(await call(other)).toEqual([200, { folders: { "schedule:a": move.folder } }]);
    rmSync(path, { recursive: true });
    writeFileSync(path, JSON.stringify({ "schedule:a": "Old" }));
    const restarted = fixture(dir);
    expect(existsSync(path)).toBe(false);
    expect((await restarted.call(first, move))[0]).toBe(200);
    expect(await fixture(dir).call(second)).toEqual([200, { folders: { "schedule:a": move.folder } }]);
  } finally {
    warning.mockRestore();
  }
});

it("ignores an invalid removal marker and keeps the owner's folders", async () => {
  const dir = workspace();
  await fixture(dir).call(first, move);
  writeFileSync(join(dir, "automation-folders-" + personKey(first.session) + ".json.remove"), "unrelated");
  expect(await fixture(dir).call(first)).toEqual([200, { folders: { "schedule:a": move.folder } }]);
});

const unreadable = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync(path: string, encoding: BufferEncoding) {
      if (unreadable.has(path)) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      return fs.readFileSync(path, encoding);
    },
  };
});

it("isolates unreadable markers at startup and retries verification on access", async () => {
  const dir = workspace();
  const other = session("other", "other@example.test");
  const { call } = fixture(dir);
  const owners = [first, other].sort((a, b) => personKey(a.session) < personKey(b.session) ? -1 : 1);
  const paths = [];
  for (const owner of owners) {
    await call(owner, move);
    const who = personKey(owner.session);
    const path = join(dir, "automation-folders-" + who + ".json");
    paths.push(path);
    writeFileSync(path + ".remove", who);
  }
  unreadable.add(paths[0] + ".remove");
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const restarted = fixture(dir);
    expect(existsSync(paths[1]!)).toBe(false);
    expect((await restarted.call(owners[0]!))[0]).toBe(503);
    expect((await restarted.call(owners[0]!, move))[0]).toBe(503);
    expect(existsSync(paths[0]!)).toBe(true);
    unreadable.clear();
    expect(await restarted.call(owners[0]!)).toEqual([200, { folders: {} }]);
    expect(existsSync(paths[0]!)).toBe(false);
  } finally {
    unreadable.clear();
    warning.mockRestore();
  }
});

it("removes folders on restart if a departure stopped before connection cleanup", async () => {
  const dir = workspace();
  const { call, folders } = fixture(dir);
  await call(first, move);
  folders.prepareFolderRemoval(personKey(first.session));
  expect(await fixture(dir).call(second)).toEqual([200, { folders: {} }]);
});
