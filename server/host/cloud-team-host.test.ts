import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createCloudTeamHost } from "./cloud-team-host.ts";

function host(team: { id: string; name: string } | null) {
  const starters = new Map([["ada-chat", "p_ada"], ["cleo-chat", "p_cleo"], ["main-chat", "nobody"]]);
  return createCloudTeamHost({
    team, dataDir: mkdtempSync(join(tmpdir(), "omb-team-host-")),
    store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
    starters, markers: new Set(["nobody"]),
  });
}

describe("drainServerProfileClear", () => {
  it("adoption marks pending; drain calls clear once and clears the flag", async () => {
    const clear = vi.fn().mockResolvedValue(undefined);
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" },
      dataDir: mkdtempSync(join(tmpdir(), "omb-team-drain-")),
      store: { groupByThread: () => undefined },
      starters: new Map(),
      markers: new Set(["nobody"]),
      serverProfile: { read: () => ({ name: "Server", email: "alice@test.com", aboutMe: "", avatarUrl: "" }), clear },
    });
    // Adopt sets the flag but does not call clear
    team.adoptServerProfile(["alice@test.com"]);
    expect(clear).not.toHaveBeenCalled();
    // Drain calls clear once
    await team.drainServerProfileClear();
    expect(clear).toHaveBeenCalledTimes(1);
    // Second drain with no pending does not call clear
    await team.drainServerProfileClear();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("failed clear rejects and does not retry", async () => {
    const err = new Error("clear failed");
    const clear = vi.fn().mockRejectedValue(err);
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" },
      dataDir: mkdtempSync(join(tmpdir(), "omb-team-drain2-")),
      store: { groupByThread: () => undefined },
      starters: new Map(),
      markers: new Set(["nobody"]),
      serverProfile: { read: () => ({ name: "Server", email: "bob@test.com", aboutMe: "", avatarUrl: "" }), clear },
    });
    team.adoptServerProfile(["bob@test.com"]);
    await expect(team.drainServerProfileClear()).rejects.toThrow("clear failed");
    expect(clear).toHaveBeenCalledTimes(1);
    // After a failure, the flag is cleared (the caller must re-adopt if needed)
    await expect(team.drainServerProfileClear()).resolves.toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent drains into one clear call", async () => {
    let clearCount = 0;
    let resolveClear: (() => void) | null = null;
    const clear = vi.fn().mockImplementation(() => new Promise<void>((resolve) => { clearCount++; resolveClear = resolve; }));
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" },
      dataDir: mkdtempSync(join(tmpdir(), "omb-team-drain4-")),
      store: { groupByThread: () => undefined },
      starters: new Map(),
      markers: new Set(["nobody"]),
      serverProfile: { read: () => ({ name: "Server", email: "carol@test.com", aboutMe: "", avatarUrl: "" }), clear },
    });
    team.adoptServerProfile(["carol@test.com"]);
    // Two concurrent drains
    const d1 = team.drainServerProfileClear();
    const d2 = team.drainServerProfileClear();
    // Only one clear call was made
    expect(clear).toHaveBeenCalledTimes(1);
    resolveClear!();
    await d1;
    await d2;
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("newly marked pending during a drain is not lost", async () => {
    const clear = vi.fn().mockResolvedValue(undefined);
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" },
      dataDir: mkdtempSync(join(tmpdir(), "omb-team-drain5-")),
      store: { groupByThread: () => undefined },
      starters: new Map(),
      markers: new Set(["nobody"]),
      serverProfile: { read: () => ({ name: "Server", email: "dave@test.com", aboutMe: "", avatarUrl: "" }), clear },
    });
    team.adoptServerProfile(["dave@test.com"]);
    // Start draining
    const d1 = team.drainServerProfileClear();
    // While draining, adopt again (marks pending)
    team.adoptServerProfile(["dave@test.com"]);
    await d1;
    // After first drain, pending is still set; the while loop ran clear() again
    expect(clear).toHaveBeenCalledTimes(2);
  });

  it("drain with no serverProfile just clears the flag", async () => {
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" },
      dataDir: mkdtempSync(join(tmpdir(), "omb-team-drain3-")),
      store: { groupByThread: () => undefined },
      starters: new Map(),
      markers: new Set(["nobody"]),
    });
    // Without a serverProfile, adoptServerProfile returns false (no profile to adopt)
    // The flag stays clear; drain is a no-op
    await expect(team.drainServerProfileClear()).resolves.toBeUndefined();
  });
});

describe("whose browser a conversation uses", () => {
  it("on a Team Cloud: the member's for her private chat, the group chat's, the team's for the bot's main chat", () => {
    const team = host({ id: "team-acme-1", name: "Acme" });
    expect(team.browserAudience("ada-chat")).toBe("member:p_ada");
    expect(team.browserAudience("cleo-chat")).toBe("member:p_cleo");
    expect(team.browserAudience("room-chat")).toBe("room:launch");
    expect(team.browserAudience("main-chat")).toBe("team");
  });

  it("elsewhere: always the bot's own, whoever opened the conversation", () => {
    const mine = host(null);
    for (const thread of ["ada-chat", "room-chat", "main-chat"]) expect(mine.browserAudience(thread)).toBe("team");
    expect(mine.viewerBrowserAudience({ threadId: "cleo-chat", sees: () => false, person: "p_ada" })).toBe("team");
  });
});

describe("whose browser a person's live view shows", () => {
  const team = host({ id: "team-acme-1", name: "Acme" });
  const sees = (visible: string[]) => (threadId: string) => visible.includes(threadId);

  it("the conversation's they look at, when they may read it; none for one hidden from them", () => {
    expect(team.viewerBrowserAudience({ threadId: "ada-chat", sees: sees(["ada-chat"]), person: "p_ada" })).toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: "ada-chat", sees: sees(["ada-chat", "cleo-chat"]), person: "p_ben" }), "an admin reading Ada's chat sees Ada's browser").toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: "cleo-chat", sees: sees(["ada-chat"]), person: "p_ada" })).toBeNull();
    expect(team.viewerBrowserAudience({ threadId: "room-chat", sees: sees(["room-chat"]), person: "p_cleo" })).toBe("room:launch");
  });

  it("their own with no conversation named (the phone's view), and the team's for a session that names no person", () => {
    expect(team.viewerBrowserAudience({ threadId: null, sees: () => false, person: "p_ada" })).toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: null, sees: () => true, person: null })).toBe("team");
  });
});
