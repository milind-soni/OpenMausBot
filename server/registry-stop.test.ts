import { describe, expect, it, vi } from "vitest";

import { RegistryLoadError, rosterOrEmpty } from "./registry-stop.ts";

describe("rosterOrEmpty", () => {
  it("distinguishes missing files from denied reads without probing the file again", () => {
    const load = (code: string) => rosterOrEmpty(() => { throw Object.assign(new Error("read"), { code }); });
    expect(load("ENOENT")).toEqual({ loaded: false, list: [], missing: true });
    expect(load("EACCES")).toEqual({ loaded: false, list: [] });
  });
  it("hands back a list of records as loaded", () => {
    const list = [{ id: "a" }];
    expect(rosterOrEmpty(() => list)).toEqual({ list, loaded: true });
    expect(rosterOrEmpty(() => [])).toEqual({ list: [], loaded: true });
  });

  it("falls back to an empty, not-loaded roster for a value that is not a list of records", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const value of [{ id: "a" }, null, "x", 42, [null], [42], [{}], [{ id: "" }], [{ id: 42 }], [{ id: "a" }, {}]]) {
        expect(rosterOrEmpty(() => value as never), JSON.stringify(value)).toEqual({ list: [], loaded: false });
      }
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("a room record needs its memberIds as a list of strings; other fields may be missing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const room = [{ id: "g", memberIds: ["a"] }];
      expect(rosterOrEmpty(() => room, true)).toEqual({ list: room, loaded: true });
      expect(rosterOrEmpty(() => [{ id: "g", memberIds: [] }], true).loaded).toBe(true);
      for (const value of [[{ id: "g" }], [{ id: "g", memberIds: "a" }], [{ id: "g", memberIds: [42] }], [{ id: "g", memberIds: null }]]) {
        expect(rosterOrEmpty(() => value as never, true), JSON.stringify(value)).toEqual({ list: [], loaded: false });
      }
      expect(rosterOrEmpty(() => [{ id: "a" }]).loaded, "a bot record needs no memberIds").toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("a saved tasks list needs entries with a threadId; absent tasks may be repaired", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(rosterOrEmpty(() => [{ id: "g", memberIds: [], tasks: [{ threadId: "t" }] }], true).loaded).toBe(true);
      expect(rosterOrEmpty(() => [{ id: "g", memberIds: [] }], true).loaded, "absent tasks are repaired").toBe(true);
      expect(rosterOrEmpty(() => [{ id: "a", tasks: [] }]).loaded).toBe(true);
      expect(rosterOrEmpty(() => [{ id: "g", memberIds: [], tasks: null }] as never, true).loaded, "null tasks are repaired like absent ones").toBe(true);
      expect(rosterOrEmpty(() => [{ id: "a", tasks: null }] as never).loaded, "null bot tasks are repaired too").toBe(true);
      for (const value of [
        [{ id: "g", memberIds: [], tasks: [null] }],
        [{ id: "g", memberIds: [], tasks: [{}] }],
        [{ id: "g", memberIds: [], tasks: "t" }],
      ]) {
        expect(rosterOrEmpty(() => value as never, true), JSON.stringify(value)).toEqual({ list: [], loaded: false });
      }
      expect(rosterOrEmpty(() => [{ id: "a", tasks: [null] }] as never)).toEqual({ list: [], loaded: false });
      expect(rosterOrEmpty(() => [{ id: "a", dm: true, tasks: [null] }] as never), "the DM exception is for rooms only").toEqual({ list: [], loaded: false });
      expect(rosterOrEmpty(() => [{ id: "a", dm: true }] as never).loaded, "absent tasks are repaired").toBe(true);
      expect(rosterOrEmpty(() => [{ id: "g", memberIds: [], dm: true, tasks: [null] }] as never, true).loaded, "a DM room drops its saved tasks").toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("still lets a flipped folder's stop through", () => {
    const stop = new RegistryLoadError("db_missing", "the database is missing");
    expect(() => rosterOrEmpty(() => { throw stop; })).toThrow(stop);
    expect(rosterOrEmpty(() => { throw new Error("unreadable"); })).toEqual({ list: [], loaded: false });
  });
});
