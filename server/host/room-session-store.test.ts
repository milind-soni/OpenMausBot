import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createRoomSessionStore, ROOM_SESSIONS_FILE, type StoredRoomSession, type StoredRoomSessions } from "./room-session-store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-room-sessions-"));
  dirs.push(dir);
  return join(dir, ROOM_SESSIONS_FILE);
}

const member = (session: string, overrides: Partial<StoredRoomSession> = {}): StoredRoomSession => ({
  instanceId: "claude",
  driverKind: "claudeAgent",
  handed: { session, config: "abc", omitted: "m1", through: "m3", ids: ["m4"] },
  texts: new Map([["m2", "hash"], ["m3", "hash2"]]),
  settledAt: 1000,
  ...overrides,
});

describe("room session file store", () => {
  it("round-trips settled member records in a stable versioned file", () => {
    const file = fixture();
    const store = createRoomSessionStore(file);
    const sessions: StoredRoomSessions = new Map([
      ["room-b", new Map([["writer", member("W1")]])],
      ["room-a", new Map([["editor", member("S1")]])],
    ]);
    store.write(sessions);

    const raw = readFileSync(file, "utf8");
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      threads: {
        "room-a": { editor: { instanceId: "claude", driverKind: "claudeAgent", handed: { session: "S1", config: "abc", omitted: "m1", through: "m3", ids: ["m4"] }, texts: { m2: "hash", m3: "hash2" }, settledAt: 1000 } },
        "room-b": { writer: { instanceId: "claude", driverKind: "claudeAgent", handed: { session: "W1", config: "abc", omitted: "m1", through: "m3", ids: ["m4"] }, texts: { m2: "hash", m3: "hash2" }, settledAt: 1000 } },
      },
    });
    expect(raw.indexOf('"room-a"')).toBeLessThan(raw.indexOf('"room-b"'));
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const loaded = store.read();
    expect([...loaded.keys()]).toEqual(["room-a", "room-b"]);
    expect(loaded.get("room-a")?.get("editor")).toEqual({
      instanceId: "claude",
      driverKind: "claudeAgent",
      handed: { session: "S1", config: "abc", omitted: "m1", through: "m3", ids: ["m4"] },
      texts: new Map([["m2", "hash"], ["m3", "hash2"]]),
      settledAt: 1000,
    });
  });

  it("ignores malformed entries and refuses records that share one native session", () => {
    const file = fixture();
    const asJson = (value: StoredRoomSession) => ({ ...value, texts: Object.fromEntries(value.texts) });
    const threads: Record<string, unknown> = Object.create(null);
    threads.__proto__ = { editor: asJson(member("P1")) };
    threads.room = {
      editor: asJson(member("SHARED")),
      writer: asJson(member("SHARED")),
      scout: asJson(member("SC1")),
      bad: { instanceId: "claude", driverKind: "claudeAgent", handed: { session: "B1", ids: "not-an-array" }, texts: {}, settledAt: 1 },
      unsafe: { ...asJson(member("U1")), texts: { constructor: "x" } },
    };
    writeFileSync(file, JSON.stringify({ version: 1, threads }));

    const loaded = createRoomSessionStore(file).read();
    expect([...loaded.keys()]).toEqual(["room"]);
    expect([...loaded.get("room")!.keys()]).toEqual(["scout"]);
    expect(loaded.get("room")!.get("scout")!.handed.session).toBe("SC1");
  });

  it("treats a missing file as empty and removes the file on clear", () => {
    const file = fixture();
    const store = createRoomSessionStore(file);
    expect(store.read().size).toBe(0);
    store.write(new Map([["room", new Map([["editor", member("S1")]])]]));
    store.clear();
    expect(store.read().size).toBe(0);
    expect(() => statSync(file)).toThrow();
  });
});
