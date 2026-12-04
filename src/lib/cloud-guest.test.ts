import { describe, expect, it } from "vitest";

import { canWriteIn, currentReactor, reactorOf, refreshReactor } from "./cloud-guest";
import { readSessionState, type SessionState } from "./session";
import { forgetSharedSession, onSharedSessionForgotten } from "./session-reuse";

const answer = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

describe("where a device may write on an OMB Cloud home", () => {
  it("a guest writes only in the conversations it opened; the owner's devices and every other server anywhere", async () => {
    const guest = await readSessionState(answer({ kind: "session", id: "s1", label: "Guest phone", scopes: ["client"], expiresAt: 1, cloudHome: true, cloudGuest: true, openedThreads: ["t-mine", 7] }));
    expect(guest).toMatchObject({ kind: "session", cloudGuest: true, openedThreads: ["t-mine"] });
    expect(canWriteIn(guest, "t-mine")).toBe(true);
    expect(canWriteIn(guest, "t-owners")).toBe(false);
    const owner = await readSessionState(answer({ kind: "session", id: "s2", label: "Mac", scopes: ["admin", "client"], expiresAt: 1, cloudHome: true }));
    expect(owner).not.toHaveProperty("cloudGuest");
    expect(canWriteIn(owner, "t-owners")).toBe(true);
    expect(canWriteIn(await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"] })), "t-owners")).toBe(true);
    expect(canWriteIn(null, "t-owners")).toBe(true);
  });
});

describe("whose reactions the viewer's are", () => {
  it("takes the key a session or a shared server's person at this computer was given", async () => {
    const session = await readSessionState(answer({ kind: "session", id: "s1", label: "Phone", scopes: ["client"], expiresAt: 1, reactor: "p_ada" }));
    expect(reactorOf(session)).toBe("p_ada");
    const atThisComputer = await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"], reactor: "loopback" }));
    expect(reactorOf(atThisComputer)).toBe("loopback");
  });

  it("names none where the server names none, and for a bot's shell, a signed-out or unreachable page", async () => {
    for (const state of [
      await readSessionState(answer({ kind: "session", id: "s1", label: "Phone", scopes: ["client"], expiresAt: 1 })),
      await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"] })),
      await readSessionState(answer({ kind: "loopback", scopes: ["client"], trust: "service", reactor: "loopback" })),
      { kind: "unauthenticated", error: "401" } as SessionState,
      { kind: "unreachable", error: "offline" } as SessionState,
      null,
    ]) expect(reactorOf(state)).toBeNull();
  });

  it("refreshes the current reactor in both directions, including back to user when sharing ends", async () => {
    await refreshReactor(answer({ kind: "loopback", scopes: ["admin", "client"] }));
    expect(currentReactor()).toBe("user");
    await refreshReactor(answer({ kind: "loopback", scopes: ["admin", "client"], reactor: "loopback" }));
    expect(currentReactor()).toBe("loopback");
    await refreshReactor(answer({ kind: "loopback", scopes: ["admin", "client"] }));
    expect(currentReactor()).toBe("user");

    let forgotten = 0;
    const stop = onSharedSessionForgotten(() => { forgotten += 1; });
    forgetSharedSession();
    expect(forgotten).toBe(1);
    stop();
    forgetSharedSession();
    expect(forgotten).toBe(1);
  });
});
