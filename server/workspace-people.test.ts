import { describe, expect, it } from "vitest";

import { HERE_SPEAKER, isMultiPersonWorkspace, speakerViewer, workspaceReactor, type Requester, type WorkspacePeople } from "./workspace-people.ts";

const nobody: WorkspacePeople = { shared: false, signIn: false, others: false };
const here: Requester = { kind: "here" };
const service: Requester = { kind: "service" };
const ownerLaptop: Requester = { kind: "session", key: "p_owner", name: "Ada's laptop", owner: true };
const phone: Requester = { kind: "session", key: "p_phone", name: "Kitchen phone", owner: false };

describe("who shares this server", () => {
  it("is one person only when nobody else may reach it", () => {
    expect(isMultiPersonWorkspace(nobody)).toBe(false);
    for (const one of ["shared", "signIn", "others"] as const) {
      expect(isMultiPersonWorkspace({ ...nobody, [one]: true }), one).toBe(true);
    }
  });
});

describe("whose reactions a request is", () => {
  it("keeps the server's own person on \"user\" wherever they are, whoever else signs in", () => {
    for (const team of [false, true]) {
      expect(workspaceReactor(here, team)).toEqual({ by: "user" });
      expect(workspaceReactor(service, team)).toEqual({ by: "user" });
    }
    expect(workspaceReactor(ownerLaptop, false)).toEqual({ by: "user" });
  });

  it("keys anyone else apart, naming them when the name is known", () => {
    expect(workspaceReactor(phone, false)).toEqual({ by: "p_phone", name: "Kitchen phone" });
    expect(workspaceReactor({ ...phone, name: "   " }, false)).toEqual({ by: "p_phone" });
  });

  it("keys every session apart on a team's server, as before", () => {
    expect(workspaceReactor(ownerLaptop, true)).toEqual({ by: "p_owner", name: "Ada's laptop" });
  });
});

describe("the id on the viewer's own lines", () => {
  it("is none where one person uses the server, so nothing is labelled", () => {
    expect(speakerViewer(here, false, false)).toBeNull();
    expect(speakerViewer(ownerLaptop, false, false)).toBeNull();
  });

  it("is given where others use it, while the owner's reaction key stays \"user\"", () => {
    expect(speakerViewer(here, true, false)).toBe(HERE_SPEAKER);
    expect(speakerViewer(ownerLaptop, true, false)).toBe("p_owner");
    expect(workspaceReactor(ownerLaptop, false)).toEqual({ by: "user" });
  });

  it("is a keyed person's own key, and none for a bot's shell", () => {
    expect(speakerViewer(phone, false, false)).toBe("p_phone");
    expect(speakerViewer(service, true, true)).toBeNull();
  });
});
