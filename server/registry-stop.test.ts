import { describe, expect, it, vi } from "vitest";

import { RegistryLoadError, rosterOrEmpty } from "./registry-stop.ts";

describe("rosterOrEmpty", () => {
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

  it("still lets a flipped folder's stop through", () => {
    const stop = new RegistryLoadError("db_missing", "the database is missing");
    expect(() => rosterOrEmpty(() => { throw stop; })).toThrow(stop);
    expect(rosterOrEmpty(() => { throw new Error("unreadable"); })).toEqual({ list: [], loaded: false });
  });
});
