import { describe, expect, it } from "vitest";

import { isMultiPersonWorkspace, LOOPBACK_REACTOR, workspaceReactor, type WorkspacePeople } from "./workspace-people.ts";

const nobody: WorkspacePeople = { shared: false, signIn: false, chatOnly: false, guests: false };

describe("who shares this server", () => {
  it("is one person only when none of the four ways another person may reach it is open", () => {
    expect(isMultiPersonWorkspace(nobody)).toBe(false);
    for (const one of ["shared", "signIn", "chatOnly", "guests"] as const) {
      expect(isMultiPersonWorkspace({ ...nobody, [one]: true }), one).toBe(true);
    }
  });

  it("counts several people when more than one way is open", () => {
    expect(isMultiPersonWorkspace({ shared: true, signIn: true, chatOnly: true, guests: true })).toBe(true);
  });
});

describe("whose reactions a request is", () => {
  it("is everyone's shared \"user\" where one person uses the server", () => {
    expect(workspaceReactor(false, LOOPBACK_REACTOR, "Owner")).toEqual({ by: "user" });
  });

  it("keys each person apart where several use it, naming them when the name is known", () => {
    expect(workspaceReactor(true, "p_ada", "Ada")).toEqual({ by: "p_ada", name: "Ada" });
    expect(workspaceReactor(true, LOOPBACK_REACTOR)).toEqual({ by: "loopback" });
  });

  it("leaves a blank name off rather than sending an empty one", () => {
    expect(workspaceReactor(true, "p_ada", "   ")).toEqual({ by: "p_ada" });
    expect(workspaceReactor(true, "p_ada", "")).toEqual({ by: "p_ada" });
  });
});
