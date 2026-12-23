import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { engineHomes } from "../engine-homes/engine-homes.ts";
import { audienceHome } from "../engine-homes/layout.ts";
import { setNativeSkillEnabled } from "../native-skill-choices.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { prepareAntigravityProfile } from "./antigravity-acp.ts";
import {
  antigravityAgentsHome,
  antigravityAgentsSkillsFingerprint,
  antigravitySpawnSkillsHome,
  syncAntigravityAgentsHome,
} from "./antigravity-agents-home.ts";
import type { AntigravityRuntime } from "./antigravity-runtime.ts";

// HOME and the data folder are this test file's own temporary ones (server/testing/setup.ts).
const scratch: string[] = [];
const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-agents-home-"));
  scratch.push(dir);
  return dir;
};

afterEach(async () => {
  engineHomes.stop();
  if (!DATA_DIR.startsWith(join(tmpdir(), "omb-test-home-"))) throw new Error(`refusing to clean ${DATA_DIR}: not this test's home`);
  rmSync(join(DATA_DIR, "skill-state"), { recursive: true, force: true });
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

const runtime: AntigravityRuntime = { executablePath: join(tmpdir(), "agy"), harnessPath: null, source: "path", version: "1.5.22" };
/** Where a link points, as one path; a Windows junction reads back with a \\?\ prefix. */
const target = (link: string) => resolve(readlinkSync(link).replace(/^\\\\\?\\/, ""));

function personHome(): { home: string; skills: string } {
  const home = join(scratchDir(), "person");
  const skills = join(home, ".agents", "skills");
  for (const name of ["pdf", "review", "learned"]) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  return { home, skills };
}

describe("an Antigravity bot's own home", () => {
  it("is the child's HOME and USERPROFILE, with links to the person's skills the bot keeps on", async () => {
    const { home: person, skills } = personHome();
    const profile = await prepareAntigravityProfile({
      instanceId: "work", runtime, baseDir: scratchDir(), baseEnv: { HOME: person, USERPROFILE: person },
      botId: "bot-work",
    });
    expect(profile.agentsHome).toBe(antigravityAgentsHome(profile.directory, "bot-work"));
    expect(profile.environment.HOME).toBe(profile.agentsHome);
    expect(profile.environment.USERPROFILE).toBe(profile.agentsHome);
    const linked = new Map(readdirSync(join(profile.agentsHome!, ".agents", "skills")).map((name) => [name, target(join(profile.agentsHome!, ".agents", "skills", name))]));
    expect([...linked.keys()].sort()).toEqual(["learned", "pdf", "review"]);
    for (const name of linked.keys()) expect(linked.get(name)).toBe(resolve(join(skills, name)));
    // `~/.gemini` keeps the profile's own folders, as the usage read's home does.
    expect(target(join(profile.agentsHome!, ".gemini", "antigravity-cli"))).toBe(resolve(join(profile.directory, "antigravity-acp")));
    expect(target(join(profile.agentsHome!, ".gemini", "config"))).toBe(resolve(join(profile.directory, "config")));
  });

  it("drops a skill the bot switches off, while another bot's home keeps it", async () => {
    const { home: person } = personHome();
    const base = { instanceId: "work", runtime, baseDir: scratchDir(), baseEnv: { HOME: person, USERPROFILE: person } };
    const [botA, botB] = ["bot-anna", "bot-ben"];
    setNativeSkillEnabled(botA, "review", false);
    const [a, b] = await Promise.all([
      prepareAntigravityProfile({ ...base, botId: botA }),
      prepareAntigravityProfile({ ...base, botId: botB }),
    ]);
    expect(readdirSync(join(a.agentsHome!, ".agents", "skills")).sort()).toEqual(["learned", "pdf"]);
    expect(readdirSync(join(b.agentsHome!, ".agents", "skills")).sort()).toEqual(["learned", "pdf", "review"]);
    // Back on: the next turn's refresh links it again.
    setNativeSkillEnabled(botA, "review", true);
    const again = await prepareAntigravityProfile({ ...base, botId: botA });
    expect(readdirSync(join(again.agentsHome!, ".agents", "skills")).sort()).toEqual(["learned", "pdf", "review"]);
    // A person-added skill appears on the next turn too.
    mkdirSync(join(person, ".agents", "skills", "new-one"), { recursive: true });
    const later = await prepareAntigravityProfile({ ...base, botId: botA });
    expect(readdirSync(join(later.agentsHome!, ".agents", "skills")).sort()).toEqual(["learned", "new-one", "pdf", "review"]);
  });

  it("keeps the person's home when no bot is named", async () => {
    const { home: person } = personHome();
    const profile = await prepareAntigravityProfile({
      instanceId: "work", runtime, baseDir: scratchDir(), baseEnv: { HOME: person, USERPROFILE: person },
    });
    expect(profile.agentsHome).toBeUndefined();
    expect(profile.environment.HOME).toBe(person);
    expect(profile.environment.USERPROFILE).toBe(person);
    expect(existsSync(join(profile.directory, "agents-home"))).toBe(false);
  });

  it("removes a link a turn placed to a denied skill, but keeps the bot's own folder", () => {
    const { home: person, skills } = personHome();
    const profile = scratchDir();
    setNativeSkillEnabled("bot-work", "review", false);
    const home = syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person });
    const linkedSkills = join(home, ".agents", "skills");
    // A boxed turn can write its own home: a link to a denied skill's real folder would undo the switch.
    symlinkSync(join(skills, "review"), join(linkedSkills, "review"), process.platform === "win32" ? "junction" : "dir");
    mkdirSync(join(linkedSkills, "own-notes"), { recursive: true });
    const again = syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person });
    expect(again).toBe(home);
    expect(lstatSync(join(linkedSkills, "own-notes")).isDirectory()).toBe(true);
    expect(lstatSync(join(linkedSkills, "own-notes")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(linkedSkills, "review"))).toBe(false);
    expect(readdirSync(linkedSkills).sort()).toEqual(["learned", "own-notes", "pdf"]);
  });

  it("links the skills of the home the platform's `~` resolves to, HOME off Windows", async () => {
    const { home: person, skills } = personHome();
    const { home: other } = personHome();
    const baseEnv = process.platform === "win32"
      ? { HOME: other, USERPROFILE: person }
      : { HOME: person, USERPROFILE: other };
    const profile = await prepareAntigravityProfile({
      instanceId: "work", runtime, baseDir: scratchDir(), baseEnv, botId: "bot-work",
    });
    for (const name of readdirSync(join(profile.agentsHome!, ".agents", "skills"))) {
      expect(target(join(profile.agentsHome!, ".agents", "skills", name))).toBe(resolve(join(skills, name)));
    }
  });

  it("rebuilds `.agents` when a turn left a link to another folder there", () => {
    const { home: person } = personHome();
    const profile = scratchDir();
    const home = syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person });
    // A boxed turn can write its own home: `.agents` as a link must not steer the next refresh into its target.
    const elsewhere = join(scratchDir(), "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    rmSync(join(home, ".agents"), { recursive: true });
    symlinkSync(elsewhere, join(home, ".agents"), process.platform === "win32" ? "junction" : "dir");
    const again = syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person });
    expect(lstatSync(join(again, ".agents")).isSymbolicLink()).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(readdirSync(join(again, ".agents", "skills")).sort()).toEqual(["learned", "pdf", "review"]);
  });

  // A folder mode is POSIX-only; a root-run test box would not honour it either.
  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
    "fails the refresh when a link cannot be removed or made", () => {
      const { home: person } = personHome();
      const profile = scratchDir();
      const home = syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person });
      const linkedSkills = join(home, ".agents", "skills");
      setNativeSkillEnabled("bot-work", "review", false);
      chmodSync(linkedSkills, 0o500);
      try {
        expect(() => syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person })).toThrow();
        // An enabled skill's new link failing must not pass silently either.
        setNativeSkillEnabled("bot-work", "review", true);
        mkdirSync(join(person, ".agents", "skills", "extra"), { recursive: true });
        expect(() => syncAntigravityAgentsHome({ profile, botId: "bot-work", personHome: person })).toThrow();
      } finally {
        chmodSync(linkedSkills, 0o700);
      }
    },
  );

  it("leaves the spawn's home to the audience inside a Team Cloud conversation", async () => {
    const { home: person } = personHome();
    const dataDir = scratchDir();
    engineHomes.start({ dataDir, serverHome: scratchDir(), audienceOf: () => "team", threads: () => [], log: () => {} });
    const profile = await engineHomes.within("t-1", () => prepareAntigravityProfile({
      instanceId: "work", runtime, baseDir: scratchDir(), baseEnv: { HOME: person, USERPROFILE: person }, botId: "bot-work",
    }));
    expect(profile.agentsHome).toBeUndefined();
    expect(profile.environment.HOME).toBe(person);
    expect(profile.environment.USERPROFILE).toBe(person);
    expect(existsSync(join(profile.directory, "agents-home"))).toBe(false);
    // The fingerprint then covers the audience home the spawn really gets, not a profile home it never reads.
    expect(engineHomes.within("t-1", () => antigravitySpawnSkillsHome({ HOME: person }))).toBe(audienceHome(dataDir, "team"));
    expect(antigravitySpawnSkillsHome({ HOME: person })).toBe(person);
  });

  it("changes the spawn fingerprint when the link set changes", async () => {
    const { home: person } = personHome();
    const base = { instanceId: "work", runtime, baseDir: scratchDir(), baseEnv: { HOME: person, USERPROFILE: person }, botId: "bot-work" };
    const first = await prepareAntigravityProfile(base);
    const before = antigravityAgentsSkillsFingerprint(first.environment.HOME);
    setNativeSkillEnabled("bot-work", "pdf", false);
    const second = await prepareAntigravityProfile(base);
    expect(antigravityAgentsSkillsFingerprint(second.environment.HOME)).not.toBe(before);
    const again = antigravityAgentsSkillsFingerprint(second.environment.HOME);
    expect(again).toBe(antigravityAgentsSkillsFingerprint(second.environment.HOME));
  });
});
