import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { cliOutsideBoxMounts } from "./engine-roots.ts";

describe("cliOutsideBoxMounts", () => {
  const dataDir = join("/", "srv", "omb-data");
  const inData = (...parts: string[]) => join(dataDir, ...parts);

  it("hides a data-folder path outside the mounted tool roots", () => {
    for (const cli of [
      inData("tools", "grok", "grok"),
      inData("tools", "grok"),
      inData("tools", "npmx", "bin", "grok"),
      inData("workspaces", "bot-a", "bin", "grok"),
      inData("providers", "grok", "grok"),
    ]) expect(cliOutsideBoxMounts(cli, dataDir), cli).toBe(true);
  });

  it("sees a CLI under a mounted tool root, outside the data folder, or named bare", () => {
    for (const cli of [
      inData("tools", "npm", "bin", "grok"),
      inData("tools", "antigravity-acp", "agy"),
      inData("tools", "standalone", "grok", "grok"),
      inData("tools", "standalone", "grok"),
      "/usr/bin/grok",
      join("/", "srv", "omb-data-other", "tools", "grok", "grok"),
      "grok",
      "grok --fast",
    ]) expect(cliOutsideBoxMounts(cli, dataDir), cli).toBe(false);
  });

  it("judges the command word when the CLI string carries arguments", () => {
    expect(cliOutsideBoxMounts(`"${inData("tools", "grok", "grok")}" --fast`, dataDir)).toBe(true);
    expect(cliOutsideBoxMounts(`${inData("tools", "standalone", "grok", "grok")} --fast`, dataDir)).toBe(false);
  });

  it("treats a `..`-prefixed name as an ordinary segment, a `..` segment as a traversal", () => {
    expect(cliOutsideBoxMounts(inData("tools", "standalone", "..custom", "grok"), dataDir)).toBe(false);
    expect(cliOutsideBoxMounts(inData("tools", "standalone", "..", "grok"), dataDir)).toBe(true);
  });

  it("judges the whole string when it names an existing file, like resolveCliSpawn", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-roots-"));
    const dir = join(root, "omb-data");
    const outside = join(root, "omb-data extra", "bin", "grok");
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, "");
    // Tokenizing first would judge `<root>/omb-data` — inside the data folder — while the spawned file sits outside it.
    expect(cliOutsideBoxMounts(outside, dir)).toBe(false);
  });
});
