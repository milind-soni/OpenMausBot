import { describe, expect, it } from "vitest";

import type { DoctorReport } from "./doctor/types.ts";
import { plainReason, runSelfDoctor, selfChecks, selfReportText, type SelfCheck, type SelfDoctorFacts } from "./self-doctor.ts";

const NOW = Date.parse("2026-12-05T00:00:00Z");
const GB = 1024 ** 3;

function facts(over: Partial<SelfDoctorFacts> = {}): SelfDoctorFacts {
  const data: DoctorReport = { dataDir: "/data", version: "0.1.195", at: "", fix: { asked: false, ran: false }, backup: null,
    checks: [{ id: "folders", title: "Folders", looksAt: "", status: "ok", summary: "All there.", fixable: false, blocking: false }],
    counts: { checked: 1, problems: 0, fixed: 0, blocking: 0 } };
  return {
    version: "0.1.195",
    now: () => NOW,
    bots: () => [{ id: "kiwi", name: "Kiwi", instanceId: "claude" }, { id: "rex", name: "Rex", instanceId: "codex" }],
    engines: () => [
      { id: "claude", name: "Claude", state: "available", signedIn: true },
      { id: "codex", name: "Codex", state: "unavailable", reason: "Not signed in", signedIn: false },
    ],
    latest: async () => ({ latest: "0.1.195", available: false }),
    computers: () => [{ name: "Studio Mac", online: true, lent: true }],
    places: () => [],
    disk: () => ({ free: 50 * GB, total: 500 * GB }),
    data: () => data,
    dataAtStart: () => [],
    contradictions: () => [],
    defaultInstanceId: () => "claude",
    ...over,
  };
}

describe("the doctor in chat", () => {
  it("runs every check for the owner and says what is wrong with a place to fix it", async () => {
    const report = await runSelfDoctor(facts(), { owner: true });
    expect(report.skipped).toEqual([]);
    expect(report.checks.map((check) => check.id)).toEqual(selfChecks().map((check) => check.id));
    const engines = report.checks.find((check) => check.id === "engines")!;
    expect(engines.status).toBe("problem");
    expect(engines.lines.join(" ")).toMatch(/Codex: can't run: Not signed in/);
    expect(engines.instruction).toMatch(/Settings → AI → Providers/);
    expect(selfReportText("0.1.195", report)).toMatch(/^Setup check of OpenMausBot 0\.1\.195\. It only looked: nothing was changed\./);
  });

  it("carries one line for each check, linked computers too when none are linked, and asks for each to be told", async () => {
    const text = selfReportText("0.1.195", await runSelfDoctor(facts({ engines: () => [{ id: "claude", name: "Claude", state: "available", signedIn: true }], bots: () => [{ id: "kiwi", name: "Kiwi", instanceId: "claude" }], computers: () => [] }), { owner: true }));
    expect(text).toContain("[ok] Linked computers: No linked computers.");
    expect(text.split("\n").filter((line) => line.startsWith("["))).toHaveLength(selfChecks().length);
    expect(text).toMatch(/Nothing wrong found\. Tell the person in plain words, one short line for each check above\.$/);
  });

  it("calls no setup broken while the only engine is still being checked", async () => {
    const checking = await runSelfDoctor(facts({ engines: () => [{ id: "claude", name: "Claude", state: "unavailable", busy: true }], bots: () => [{ id: "kiwi", name: "Kiwi", instanceId: "claude" }] }), { owner: true });
    expect(checking.checks.find((check) => check.id === "engines")!.status).toBe("ok");
    const down = await runSelfDoctor(facts({ engines: () => [{ id: "claude", name: "Claude", state: "unavailable" }], bots: () => [] }), { owner: true });
    expect(down.checks.find((check) => check.id === "engines")!.status).toBe("problem");
  });

  it("tells a member only about their own bot, engine and computers, and runs no server-wide check", async () => {
    const report = await runSelfDoctor(facts({ contradictions: () => ["Skill review is on, but bots may not draft skills."] }), { owner: false, botId: "kiwi" });
    const text = selfReportText("0.1.195", report);
    expect(report.checks.map((check) => check.id)).not.toEqual(expect.arrayContaining(["disk", "data", "places"]));
    expect(report.skipped).toEqual(["Other places", "Disk", "Data folder"]);
    expect(text).toContain("Claude: ready, signed in.");
    expect(text).not.toMatch(/Codex|Rex|Skill review|GB free/);
    expect(text).toMatch(/only the owner sees those/);
  });

  it("tells a member their engine can't run with fixed words, never the engine's own reason or a path on this machine", async () => {
    const reason = "`pi` CLI not found at /home/alice/private/pi";
    const engines = () => [{ id: "claude", name: "Claude", state: "unavailable" as const, reason, signedIn: false }];
    const member = selfReportText("0.1.195", await runSelfDoctor(facts({ engines }), { owner: false, botId: "kiwi" }));
    expect(member).toContain("Claude: can't run right now; the owner of this server can see why in Settings.");
    expect(member).not.toMatch(/\/home|alice|CLI not found|Not signed in/);
    const owner = selfReportText("0.1.195", await runSelfDoctor(facts({ engines }), { owner: true }));
    expect(owner).toContain(reason);
  });

  it("names a member's bot whose engine is gone without naming anyone else's", async () => {
    const report = await runSelfDoctor(facts({ bots: () => [{ id: "kiwi", name: "Kiwi", instanceId: "gone" }, { id: "rex", name: "Rex", instanceId: "gone" }] }), { owner: false, botId: "kiwi" });
    const text = selfReportText("0.1.195", report);
    expect(text).toContain("Kiwi is set to an engine that is not set up any more.");
    expect(text).not.toContain("Rex");
  });

  it("reports a newer version with the way this install updates", async () => {
    const report = await runSelfDoctor(facts({ latest: async () => ({ latest: "0.1.196", available: true, command: "npm install -g openmausbot@0.1.196" }) }), { owner: true });
    const version = report.checks.find((check) => check.id === "version")!;
    expect(version.status).toBe("problem");
    expect(version.lines[0]).toBe("This is OpenMausBot 0.1.195; 0.1.196 is out.");
    expect(version.instruction).toContain("npm install -g openmausbot@0.1.196");
  });

  it("says a build newer than the release its channel follows is not behind", async () => {
    const report = await runSelfDoctor(facts({ latest: async () => ({ latest: "0.1.194", available: false }) }), { owner: true });
    expect(report.checks.find((check) => check.id === "version")!.lines).toEqual(["This is OpenMausBot 0.1.195, newer than the last release this install follows (0.1.194)."]);
  });

  it("names the engines bots use and the ones that work, and counts the rest", async () => {
    const report = await runSelfDoctor(facts({ engines: () => [
      { id: "claude", name: "Claude", state: "available", signedIn: true },
      { id: "codex", name: "Codex", state: "unavailable", reason: "Not signed in" },
      { id: "kiro", name: "Kiro", state: "unavailable", missing: true },
      { id: "qwen", name: "Qwen", state: "unavailable", missing: true },
    ] }), { owner: true });
    expect(report.checks.find((check) => check.id === "engines")!.lines).toEqual([
      "Claude: ready, signed in.", "Codex: can't run: Not signed in", "2 other engines are not set up; no bot uses them.",
    ]);
  });

  it("says a version check that could not be made, without calling it a problem", async () => {
    const report = await runSelfDoctor(facts({ latest: async () => { throw new Error("offline"); } }), { owner: true });
    expect(report.checks.find((check) => check.id === "version")!.status).toBe("ok");
  });

  it("flags low disk, an offline linked computer and a place not reached lately", async () => {
    const report = await runSelfDoctor(facts({
      disk: () => ({ free: 1 * GB, total: 500 * GB }),
      computers: () => [{ name: "Studio Mac", online: false, lent: true, lastSeenAt: NOW - 3 * 3_600_000 }],
      places: () => [{ name: "My Cloud", kind: "cloud", seen: NOW - 30 * 3_600_000 }],
    }), { owner: true });
    const by = (id: string) => report.checks.find((check) => check.id === id)!;
    expect(by("disk").status).toBe("problem");
    expect(by("computers").lines).toEqual(["Studio Mac: not connected, last seen 3 hours ago."]);
    expect(by("places").lines).toEqual(["My Cloud (cloud): last reached 30 hours ago."]);
  });

  it("keeps going when one check throws, and says that check failed", async () => {
    const broken: SelfCheck = { id: "broken", title: "Broken", scope: "own", look: () => { throw new Error("no"); } };
    const report = await runSelfDoctor(facts(), { owner: true }, [broken, ...selfChecks()]);
    expect(report.checks[0]).toMatchObject({ id: "broken", status: "failed" });
    expect(report.checks).toHaveLength(selfChecks().length + 1);
  });

  it("takes a key or token out of an engine's reason", () => {
    expect(plainReason("401 from api: key sk-ant-api03-abcdefghijklmnop rejected")).toBe("401 from api: key [hidden] rejected");
    expect(plainReason(`token ${"a".repeat(40)} expired`)).toBe("token [hidden] expired");
    expect(plainReason("word ".repeat(100))).toHaveLength(200);
  });
});
