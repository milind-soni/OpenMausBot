import { describe, expect, it } from "vitest";

import { placeReach } from "../../electron/place-reach.mjs";
import { accessRows, PAIRED_AGAIN_SHOWN_MS, type AccessPairing, type AccessSession } from "./access-list";
import { buildDevices } from "./devices";
import { placeDiagnosis } from "./place-reach";
import { remoteAccessDiagnosisText } from "./remote-access-diagnosis";
import { customOrigin, customProblem, optionKey, shareOptions, type ShareAddresses } from "./share-addresses";

const NOW = 1_700_000_000_000;
const MIN = 60_000;

const listed = (over: Partial<ShareAddresses> = {}): ShareAddresses => ({
  port: 8799, lanAllowed: true, lanOn: false, lanError: null,
  addresses: [
    { kind: "lan", origin: "http://192.168.1.23:8799", open: false },
    { kind: "tailnet", origin: "http://ada-macbook.tail4c2e.ts.net:8799", open: true },
  ],
  ...over,
});

describe("the address picker", () => {
  it("puts the private network first, then the home network", () => {
    const options = shareOptions(listed(), null);
    expect(options.map((option) => [option.kind, option.host])).toEqual([["tailnet", "ada-macbook.tail4c2e.ts.net:8799"], ["lan", "192.168.1.23:8799"]]);
    expect(new Set(options.map(optionKey)).size).toBe(2);
  });

  it("offers the private network when Tailscale is ready but other computers aren't let in yet, to turn that on", () => {
    const options = shareOptions(listed({ addresses: [{ kind: "lan", origin: "http://192.168.1.23:8799", open: false }] }), { state: "ready", name: "ada-macbook.tail4c2e.ts.net", shared: false });
    expect(options[0]).toEqual({ kind: "tailnet", origin: null, host: "ada-macbook.tail4c2e.ts.net", turnOn: true });
  });

  it("leaves the home network out where this computer may not open itself there, and has nothing when nothing works", () => {
    expect(shareOptions(listed({ lanAllowed: false }), null).map((option) => option.kind)).toEqual(["tailnet"]);
    expect(shareOptions(listed({ addresses: [] }), { state: "unknown", name: null, shared: false })).toEqual([]);
    expect(shareOptions(null, null)).toEqual([]);
  });

  it("takes a typed address another device could open, and says why it can't take the rest", () => {
    expect(customOrigin("maus.example.com")).toBe("https://maus.example.com");
    expect(customOrigin("192.168.1.20:9000")).toBe("http://192.168.1.20:9000");
    expect(customOrigin("http://studio.local:8799/")).toBe("http://studio.local:8799");
    expect(customOrigin("https://maus.example.com/pair")).toBeNull();
    expect(customProblem("127.0.0.1:8799")).toBe("loopback");
    expect(customProblem("http://localhost")).toBe("loopback");
    expect(customProblem("http://maus.example.com")).toBe("public-http");
    expect(customProblem("not an address")).toBe("invalid");
    expect(customProblem("")).toBeNull();
  });
});

const session = (over: Partial<AccessSession> & Pick<AccessSession, "id">): AccessSession => ({ label: "MausBot on Mac", scopes: ["admin", "client"], createdAt: NOW - 9e8, lastSeenAt: NOW - MIN, ...over });
const link = (over: Partial<AccessPairing> & Pick<AccessPairing, "id">): AccessPairing => ({ createdAt: NOW, expiresAt: NOW + 10 * MIN, scopes: ["admin", "client"], audience: "computer", ...over });

describe("who can use this computer", () => {
  it("lists a link until it is used, then the device it paired, never the device asking, a phone or a script", () => {
    const open = accessRows([], [link({ id: "p1", reach: "lan" })], null, NOW);
    expect(open).toEqual([{ type: "link", id: "p1", kind: "computer", expiresAt: NOW + 10 * MIN, chatOnly: false, homeNetwork: true }]);
    const used = accessRows([
      session({ id: "mac", audience: "computer", reach: "lan" }),
      session({ id: "me" }),
      session({ id: "phone", label: "Ada’s iPhone", deviceKind: "phone" }),
      session({ id: "script", token: true }),
    ], [], "me", NOW);
    expect(used.map((row) => row.id)).toEqual(["mac"]);
    expect(used[0]).toMatchObject({ type: "session", kind: "computer", homeNetwork: true });
  });

  it("drops a link once it expires, and names one made for chat only", () => {
    expect(accessRows([], [link({ id: "old", expiresAt: NOW - 1 })], null, NOW)).toEqual([]);
    expect(accessRows([], [link({ id: "chat", scopes: ["client"], audience: "browser" })], null, NOW)[0]).toMatchObject({ kind: "browser", chatOnly: true });
    expect(accessRows([], [{ id: "phone-code", createdAt: NOW, expiresAt: NOW + MIN, scopes: ["admin", "client"] }], null, NOW)).toEqual([]);
  });

  it("says a device was paired again for a day, then only when it was last used", () => {
    const again = session({ id: "mac", pairedAgainAt: NOW - MIN });
    expect(accessRows([again], [], null, NOW)[0]).toMatchObject({ pairedAgainAt: NOW - MIN });
    expect(accessRows([again], [], null, NOW + PAIRED_AGAIN_SHOWN_MS)[0]).not.toHaveProperty("pairedAgainAt");
  });
});

describe("a saved computer that can't be reached", () => {
  const devices = (status: Record<string, unknown>, origin = "http://192.168.1.40:8799") => buildDevices({
    here: { name: "This computer", kind: "computer", desktop: true },
    places: { activeId: "local", environments: [{ id: "local", kind: "local", name: "This computer" }, { id: "nuc", kind: "remote", name: "Office NUC", origin }] } as never,
    statuses: [{ id: "nuc", since: NOW, version: "0.1.180", behind: false, install: null, ...status, reach: placeReach({ origin, status }) ?? undefined }] as never,
    now: NOW,
  });

  it("carries why on its row, from the check's cause", () => {
    expect(devices({ state: "cantReach", cause: "refused" })[1]).toMatchObject({ reach: "not-running", note: "unreachable" });
    expect(devices({ state: "signedOut" })[1]).toMatchObject({ reach: "access-removed", note: "signed-out" });
    expect(devices({ state: "cantReach", cause: "refused" }, "http://127.0.0.1:8799")[1]!.reach).toBe("this-machine-only");
    expect(devices({ state: "connected" })[1]!.reach).toBeUndefined();
  });

  it("checks step by step, stops at the first that failed, and copies only words and codes", () => {
    const [, nuc] = devices({ state: "cantReach", cause: "refused" });
    const diagnosis = placeDiagnosis(nuc!, "0.1.181")!;
    expect(diagnosis.steps.map((step) => [step.id, step.result])).toEqual([["reach", "ok"], ["app", "failed"], ["signin", "unchecked"], ["version", "unchecked"]]);
    expect(diagnosis.next).toHaveLength(1);
    const copied = remoteAccessDiagnosisText(diagnosis);
    expect(copied).toContain("state: not-running");
    expect(copied).not.toContain("192.168.1.40");
  });

  it("names the private network as a step only when it is what failed", () => {
    const [, nuc] = devices({ state: "cantReach", cause: "timeout" }, "http://office-nuc.tail4c2e.ts.net:8799");
    expect(placeDiagnosis(nuc!)!.steps[0]!.id).toBe("reach");
    expect(placeDiagnosis({ ...nuc!, reach: "tailscale-off" })!.steps.map((step) => [step.id, step.result])[0]).toEqual(["network", "failed"]);
  });
});
