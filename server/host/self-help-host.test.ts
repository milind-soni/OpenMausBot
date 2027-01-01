import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import type { ProviderSnapshot } from "../contracts.ts";
import { findPlaces } from "../app-settings/places.ts";
import { aboutDocsDir, guideRoutes, routedPages, shipAboutDocs } from "../self-help.ts";
import { engineHint } from "./engine-hints.ts";
import { contradictions, createSelfHelpHost, type SelfHelpHostDeps } from "./self-help-host.ts";

const SECRET = "sk-test-SECRETVALUE0123456789abcdef";
const ENV_SECRET = "envtok-ZYXWVUT9876543210";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Every file and folder under `dir`, with its size, mode, time and contents: what "nothing changed" is checked against. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stat = statSync(path);
      out[relative(dir, path)] = `${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.isDirectory() ? "dir" : readFileSync(path, "utf8")}`;
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return out;
}

function fixture(over: Partial<SelfHelpHostDeps> & { features?: AppConfig["features"] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "self-help-"));
  dirs.push(dataDir);
  const cfg = { features: over.features ?? {}, openai: { key: SECRET }, openaiCompat: { url: "https://gw.example/v1", key: SECRET } } as unknown as AppConfig;
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(cfg));
  chmodSync(join(dataDir, "config.json"), 0o644);
  writeFileSync(join(dataDir, "bots.json"), "[]");
  mkdirSync(join(dataDir, "events"));
  mkdirSync(join(dataDir, "native"));
  writeFileSync(join(dataDir, "events", "t-1.ndjson.tmp-1-1"), "half a save");
  const computerTurns: string[] = [];
  const snapshots: Record<string, ProviderSnapshot> = {
    claude: { state: "available", authenticated: true },
    codex: { state: "unavailable", reason: `rejected key ${SECRET}`, authenticated: false },
  };
  const host = createSelfHelpHost({
    cfg: () => cfg,
    dataDir,
    version: "0.1.195",
    now: () => Date.parse("2026-12-05T00:00:00Z"),
    bots: () => [{ id: "kiwi", name: "Kiwi", modelSelection: { instanceId: "claude" } }, { id: "rex", name: "Rex", modelSelection: { instanceId: "codex" } }],
    instances: () => [{ instanceId: "claude", displayName: "Claude", driverKind: "claude" }, { instanceId: "codex", displayName: "Codex", driverKind: "codex" }],
    snapshot: (id) => snapshots[id],
    latest: async () => ({ current: "0.1.195", install: "npm", latest: "0.1.195", available: false }),
    guide: () => "---\nname: openmausbot-docs\n---\n# OpenMausBot, documented\n\nRead config.json.\n\n## Where a question goes\n\n| Memory | `memory.md` |",
    owner: (turn) => turn.threadId === "owner-thread",
    computers: (turn) => { computerTurns.push(turn.threadId); return turn.threadId === "owner-thread" ? [{ name: "Studio Mac", online: true, lent: true }] : []; },
    places: () => [{ name: "My Cloud", kind: "cloud", seen: Date.parse("2026-12-04T23:00:00Z") }],
    ...over,
  });
  return { host, dataDir, computerTurns };
}

const ownerTurn = { botId: "kiwi", threadId: "owner-thread", generation: "g1" };
const memberTurn = { botId: "kiwi", threadId: "member-thread", generation: "g2" };

describe("app_settings about and doctor on this server", () => {
  it("about leads with this version and carries the built-in guide", () => {
    const text = fixture().host.about();
    expect(text).toMatch(/^This is OpenMausBot 0\.1\.195\./);
    expect(text).toContain("## Where a question goes");
    expect(text).not.toContain("Read config.json.");
    expect(text).toContain("Turned on here:\n- Skill review:");
  });

  it("about names a feature that is on here, in its own one line, and none that is off", () => {
    const text = fixture({ features: { skillsLibrary: true, skillReview: false } }).host.about();
    expect(text).toContain("Turned on here:\n- Skills library:");
    expect(text).not.toContain("Skill review:");
  });

  it.skipIf(process.platform === "win32")("changes nothing in the data folder, even with a problem a fix would repair", async () => {
    const { host, dataDir } = fixture();
    const before = tree(dataDir);
    const text = await host.doctor(ownerTurn);
    expect(text).toMatch(/\[problem\] Data folder:/);
    expect(tree(dataDir)).toEqual(before);
    expect(readdirSync(dataDir)).not.toContain("doctor-backups");
  });

  it("never says a secret's value, from config, the environment or an engine's reason", async () => {
    const { host } = fixture();
    const text = await host.doctor(ownerTurn);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(ENV_SECRET);
    expect(text).toContain("Codex: can't run: rejected key [hidden]");
  });

  it("tells a member only about their own bot, and asks for the computers of that turn only", async () => {
    const { host, computerTurns } = fixture();
    const text = await host.doctor(memberTurn);
    expect(computerTurns).toEqual(["member-thread"]);
    expect(text).not.toMatch(/Studio Mac|Rex|Codex|My Cloud|GB free|OPENAI_COMPAT_URL|Data folder:/);
    expect(text).toContain("Claude: ready, signed in.");
  });

  it("doctor checks the engine this conversation runs on, not its bot's default", async () => {
    const { host } = fixture({ bots: () => [{ id: "kiwi", name: "Kiwi", modelSelection: { instanceId: "claude" } }], turnEngine: (turn) => (turn.threadId === "member-thread" ? "codex" : undefined) });
    const text = await host.doctor(memberTurn);
    expect(text).toContain("Codex: can't run right now");
    expect(text).not.toContain("Claude: ready");
  });

  it("still tells the owner a bot's saved engine is gone while this conversation runs on another", async () => {
    const { host } = fixture({ bots: () => [{ id: "kiwi", name: "Kiwi", modelSelection: { instanceId: "gone" } }], turnEngine: () => "claude" });
    const text = await host.doctor(ownerTurn);
    expect(text).toContain("Kiwi is set to an engine that is not set up any more.");
    expect(text).toContain("Claude: ready, signed in.");
  });
});

describe("about with a topic on this server", () => {
  it("returns this install's own docs page for the topic", () => {
    const docsDir = join(import.meta.dirname, "..", "..", "docs");
    const { host } = fixture({ docsDir, guide: () => readFileSync(join(import.meta.dirname, "..", "..", "skills", "openmausbot-docs", "SKILL.md"), "utf8") });
    const text = host.about("How do approval levels work here?");
    expect(text.startsWith("From this version's page approval-levels.md:")).toBe(true);
    expect(text).toContain("Sending on your behalf");
    expect(text).not.toMatch(/https?:\/\//);
  });

  it("answers from the pages a build ships beside the bundled server, every page it can return", () => {
    const guide = readFileSync(join(import.meta.dirname, "..", "..", "skills", "openmausbot-docs", "SKILL.md"), "utf8");
    const serverDir = join(mkdtempSync(join(tmpdir(), "packaged-")), "server");
    dirs.push(dirname(serverDir));
    const shipped = shipAboutDocs(guide, join(import.meta.dirname, "..", "..", "docs"), join(serverDir, "docs"));
    expect(shipped).toEqual(routedPages(guideRoutes(guide)));
    expect(readdirSync(join(serverDir, "docs")).sort()).toEqual([...shipped].sort());
    expect(aboutDocsDir(serverDir)).toBe(join(serverDir, "docs"));
    const { host } = fixture({ docsDir: aboutDocsDir(serverDir), guide: () => guide });
    expect(host.about("How do approval levels work here?").startsWith("From this version's page approval-levels.md:")).toBe(true);
    const simple = "What does Simple mode hide?";
    expect(host.about(simple, findPlaces(simple, 3))).toContain("Advanced mode");
  });

  it("names the page without a link where the install ships no docs", () => {
    const { host } = fixture({ guide: () => readFileSync(join(import.meta.dirname, "..", "..", "skills", "openmausbot-docs", "SKILL.md"), "utf8") });
    const text = host.about("How do approval levels work here?", ["Approval (Bot settings → Approval): what a bot may do without asking."]);
    expect(text.startsWith("The docs page for this is approval-levels.md; this install does not ship its docs.")).toBe(true);
    expect(text).toContain("- Approval (Bot settings → Approval): what a bot may do without asking.");
    expect(text).not.toMatch(/https?:\/\//);
  });
});

describe("engines in the doctor, as Settings' provider card has them", () => {
  it("calls a running engine that is signed out signed out, with the way to sign in, and the signed-in one ready", async () => {
    const snapshots: Record<string, ProviderSnapshot> = { claude: { state: "available", authenticated: true }, grok: { state: "available", authenticated: false } };
    const { host } = fixture({
      instances: () => [{ instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent" }, { instanceId: "grok", displayName: "Grok Build", driverKind: "grokBuild" }],
      bots: () => [{ id: "kiwi", name: "Kiwi", modelSelection: { instanceId: "claude" } }],
      snapshot: (id) => snapshots[id],
      hint: (id) => engineHint({ name: id === "grok" ? "Grok Build" : "Claude", driverKind: id === "grok" ? "grokBuild" : "claudeAgent", enabled: true, access: "subscription",
        snapshot: snapshots[id], install: undefined, signIn: { method: "browser" } }),
    });
    const text = await host.doctor(ownerTurn);
    expect(text).toContain("[problem] AI engines: Claude: ready, signed in. Grok Build: not signed in. To fix: sign in with your Grok Build account in Settings → AI → Providers; no API key needed.");
    expect(text).not.toMatch(/Grok Build: ready/);
  });
});

describe("settings that disagree", () => {
  it("names each pair by name only", () => {
    expect(contradictions({ features: { skillReview: true, skillAuthoring: false } } as AppConfig)).toEqual([
      "Skill review is on, but bots may not draft skills (skillAuthoring is off), so no review runs.",
    ]);
    expect(contradictions({ features: { skillAuthoring: false } } as AppConfig)).toEqual([]);
    expect(contradictions({ features: { shareLearnedSkills: "auto" } } as AppConfig)[0]).toMatch(/skills library is off/);
    expect(contradictions({ features: { shareLearnedSkills: "auto", skillsLibrary: true } } as AppConfig)).toEqual([]);
    expect(contradictions({ openaiCompat: { url: "https://a" } } as AppConfig)).toEqual([]);
  });
});
