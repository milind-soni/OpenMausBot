// The real box, where it can run (Linux with an unprivileged bubblewrap): a shared library skill the bot may use is
// readable inside the box, read-only, and the library's other skills stay hidden. Elsewhere the suite says so and skips.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BotBox } from "../bot-box/box.ts";
import { detectBox } from "../bot-box/detect.ts";
import { librarySkillFilePath, skillsLibraryRoot } from "../skill-library.ts";
import { withSkillReads } from "./skill-reads.ts";

const ENV = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", OMB_BOT_BOX: "1" };
const detection = detectBox({ env: ENV });

describe.skipIf(detection.box !== "bwrap")(`shared skills in the bot box (${detection.box === "bwrap" ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const root = mkdtempSync(join(tmpdir(), "omb-skill-reads-"));
  const home = join(root, "home"), dataDir = join(home, ".openmausbot"), cwd = join(dataDir, "task-workspaces", "bot-1", "thread-1");
  const library = skillsLibraryRoot(dataDir), shared = librarySkillFilePath("standup", library), other = librarySkillFilePath("payroll", library);
  const box = new BotBox();
  beforeAll(async () => {
    for (const dir of [cwd, join(dataDir, "workspaces", "bot-1")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const file of [shared, other]) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(shared, "# Standup skill");
    writeFileSync(other, "# Payroll skill");
    expect((await box.start({ dataDir, home, port: 1, env: ENV, denyEnv: new Set(), log: () => {} })).box).toBe("bwrap");
  });
  afterAll(async () => { await box.stop(); rmSync(root, { recursive: true, force: true }); });

  function run(script: string, roots: string[]): Promise<string> {
    const launch = withSkillReads({ command: "/bin/sh", args: ["-c", script, "sh", shared, other] }, roots);
    const wrapped = box.wrap({ ...launch, cwd, env: { ...ENV, HOME: home }, botId: "bot-1" })!;
    return new Promise((resolve) => {
      const child = spawn(wrapped.command, wrapped.args, { env: wrapped.env, stdio: ["ignore", "pipe", "pipe", ...wrapped.extraFds] });
      for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
      let out = "";
      child.stdout?.on("data", (chunk) => { out += chunk; });
      child.stderr?.on("data", (chunk) => { out += chunk; });
      child.once("exit", () => { wrapped.release(); resolve(out); });
    });
  }
  const read = 'cat "$1" 2>/dev/null || echo "no shared"; echo; cat "$2" 2>/dev/null || echo "no other"';

  it("hides a shared skill the turn does not name", async () => {
    expect(await run(read, [])).toBe("no shared\n\nno other\n");
  }, 60_000);

  it("shows the skill folders the turn names, read-only, and none of the library's others", async () => {
    expect(await run(read, [dirname(shared)])).toBe("# Standup skill\nno other\n");
    expect(await run('{ echo changed > "$1"; } 2>/dev/null && echo wrote || echo refused', [dirname(shared)])).toBe("refused\n");
  }, 60_000);
});
