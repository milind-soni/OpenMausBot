import { describe, expect, it } from "vitest";

import { canWriteIn, currentReactor, reactorOf, refreshReactor, speakerOf } from "./cloud-guest";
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
  it("takes the key a session was given, and keeps the person at this computer on \"user\" though others share the server", async () => {
    const session = await readSessionState(answer({ kind: "session", id: "s1", label: "Phone", scopes: ["client"], expiresAt: 1, reactor: "p_ada" }));
    expect(reactorOf(session)).toBe("p_ada");
    const atThisComputer = await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"], speaker: "loopback" }));
    expect(reactorOf(atThisComputer)).toBeNull();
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

  it("takes the id on the viewer's own lines only where the server sends one", async () => {
    expect(speakerOf(await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"], speaker: "loopback" })))).toBe("loopback");
    expect(speakerOf(await readSessionState(answer({ kind: "session", id: "s1", label: "Laptop", scopes: ["admin", "client"], expiresAt: 1, speaker: "p_ada" })))).toBe("p_ada");
    expect(speakerOf(await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"] })))).toBeNull();
    expect(speakerOf(await readSessionState(answer({ kind: "loopback", scopes: ["client"], trust: "service", speaker: "loopback" })))).toBeNull();
    expect(speakerOf(null)).toBeNull();
  });

  it("refreshes the current reactor in both directions, including back to user", async () => {
    const signedIn = (extra: Record<string, unknown>) => answer({ kind: "session", id: "s1", label: "Phone", scopes: ["client"], expiresAt: 1, ...extra });
    await refreshReactor(signedIn({}));
    expect(currentReactor()).toBe("user");
    await refreshReactor(signedIn({ reactor: "p_ada" }));
    expect(currentReactor()).toBe("p_ada");
    await refreshReactor(signedIn({}));
    expect(currentReactor()).toBe("user");
    // Labels may come and go at this computer; its key stays "user".
    await refreshReactor(answer({ kind: "loopback", scopes: ["admin", "client"], speaker: "loopback" }));
    expect(currentReactor()).toBe("user");

    // A read that never reached the server keeps the key the page already had.
    await refreshReactor(signedIn({ reactor: "p_ada" }));
    await refreshReactor((async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    expect(currentReactor()).toBe("p_ada");
    await refreshReactor(signedIn({}));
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
