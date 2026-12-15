import { describe, expect, it } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { cloudSignInState, seesCloudSignIn, signInWanted } from "./cloud-sign-in";

const engine = (instanceId: string, snapshot: Partial<InstanceInfo["snapshot"]>, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId === "claude" ? "Claude" : instanceId,
  snapshot: { state: "available", ...snapshot } as InstanceInfo["snapshot"],
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login" },
  models: { default: "m", options: [] }, ...extra,
} as InstanceInfo);
const bot = (instanceId: string, hidden = false) => ({ hidden, modelSelection: { instanceId, model: "m" } }) as Pick<Bot, "hidden" | "modelSelection">;

describe("a Cloud AI's sign-in, as its status says", () => {
  it("is signed out only when a status read says so of an AI one can sign in to", () => {
    expect(cloudSignInState(engine("claude", { authenticated: false }))).toBe("signed-out");
    expect(cloudSignInState(engine("claude", { authenticated: true }))).toBe("signed-in");
    expect(cloudSignInState(engine("claude", { authenticated: true, unverified: true }))).toBe("unknown");
    expect(cloudSignInState(engine("claude", { authenticated: false }, { readOnly: true })), "a team member's own sign-in").toBe("unknown");
    expect(cloudSignInState(engine("claude", { authenticated: false, paidPlanRequired: true } as never))).toBe("unknown");
    expect(cloudSignInState(undefined)).toBe("unknown");
  });

  it("names the AI the first visible bot waits on, whatever other AI is ready", () => {
    const claude = engine("claude", { authenticated: false });
    const trial = engine("trial-credit", { authenticated: true });
    expect(signInWanted([bot("trial-credit"), bot("claude")], [claude, trial])).toBe(claude);
    expect(signInWanted([bot("trial-credit"), bot("claude", true)], [claude, trial]), "a hidden bot").toBeUndefined();
    expect(signInWanted([bot("claude")], [{ ...claude, snapshot: { state: "available", authenticated: true } } as InstanceInfo])).toBeUndefined();
  });

  it("is shown to a Cloud's owner and a team's admins only", () => {
    expect(seesCloudSignIn({ hosted: true, canSave: true, cloudHome: true })).toBe(true);
    expect(seesCloudSignIn({ hosted: true, canSave: true, cloudHome: true, teamRole: "admin" })).toBe(true);
    expect(seesCloudSignIn({ hosted: true, canSave: true, cloudHome: true, teamRole: "member" })).toBe(false);
    expect(seesCloudSignIn({ hosted: true, canSave: false, cloudHome: true })).toBe(false);
    expect(seesCloudSignIn({ hosted: false, canSave: true })).toBe(false);
    expect(seesCloudSignIn(null)).toBe(false);
  });
});
