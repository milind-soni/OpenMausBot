import { join } from "node:path";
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
});
