import { describe, expect, it } from "vitest";

import { teamShell } from "./team-layout";

const team = { id: "t", name: "Acme" } as never;

describe("teamShell", () => {
  it("is a team's Simple mode while its server reports the layout", () => {
    expect(teamShell({ team, features: { teamLayout: true } } as never, false)).toBe(true);
  });

  it("is off in Advanced, off a team, switched off, and on a server that does not report it", () => {
    expect(teamShell({ team, features: { teamLayout: true } } as never, true)).toBe(false);
    expect(teamShell({ features: { teamLayout: true } } as never, false)).toBe(false);
    expect(teamShell({ team, features: { teamLayout: false } } as never, false)).toBe(false);
    expect(teamShell({ team, features: {} } as never, false)).toBe(false);
    expect(teamShell(null, false)).toBe(false);
  });
});
