import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { effectiveMcpNames, mcpSelectionAllows, mcpServerOnForBot, usesFixedMcpList } from "./mcp-bot-access.ts";

const SERVERS = [
  { name: "notes", enabled: true },
  { name: "off", enabled: false },
  { name: "mine", enabled: true, bot: "ada" },
];

describe("effective access today", () => {
  it("gives a bot with no list every enabled server it may start", () => {
    expect(effectiveMcpNames({ id: "ada" }, SERVERS)).toEqual(["notes", "mine"]);
    expect(effectiveMcpNames({ id: "bo", mcpServers: null }, SERVERS)).toEqual(["notes"]);
  });

  it("keeps a bot with a list to it, and an empty list means none", () => {
    expect(effectiveMcpNames({ id: "bo", mcpServers: ["notes", "gone"] }, SERVERS)).toEqual(["notes"]);
    expect(effectiveMcpNames({ id: "bo", mcpServers: [] }, SERVERS)).toEqual([]);
    expect(effectiveMcpNames({ id: "bo", mcpServers: ["off"] }, SERVERS)).toEqual([]);
  });

  it("never gives a bot another bot's own server, even when its list names it", () => {
    expect(mcpServerOnForBot({ id: "bo", mcpServers: ["mine"] }, SERVERS[2]!)).toBe(false);
    expect(mcpServerOnForBot({ id: "ada", mcpServers: ["mine"] }, SERVERS[2]!)).toBe(true);
  });

  it("treats anything that is not a list as no list", () => {
    expect(usesFixedMcpList({ mcpServers: null })).toBe(false);
    expect(usesFixedMcpList({})).toBe(false);
    expect(usesFixedMcpList({ mcpServers: [] })).toBe(true);
    expect(mcpSelectionAllows({ mcpServers: "notes" as never }, { name: "x" })).toBe(true);
  });
});

/** Every place that reads a bot's server list goes through shared/mcp-bot-access.ts, so a rule about who may use a server
 * lives in one function. These idioms re-encode "no list means every server" and are allowed only where the file says why. */
const ABSENT_MEANS_ALL = [
  /[\w)\]]\??\.mcpServers\??\.includes\(/u,
  /!\s*(?:\w+\??\.)*(?:bot|sender|creator)\w*\.mcpServers\b(?!\s*\))/u,
  /\b(?:bot|sender)\w*\??\.mcpServers\s*(?:===?|!==?)\s*(?:null|undefined)/u,
  /\b(?:bot|sender)\w*\??\.mcpServers\s*\?\?/u,
];

/** File, then the reason each remaining use of a bot's list is not an access decision. */
const LIST_ONLY: Record<string, string> = {
  "server/routes/internal-mcp.ts": "adds a name to a list the bot already has, after usesFixedMcpList",
  "server/routes/bot-patch.ts": "compares the list a person is saving with the saved one",
  "server/routes/bots-create.ts": "copies a new bot's template list",
  "server/package-export.ts": "a package carries only the connections a bot's own list names",
  "server/share.ts": "a share names only the connections a bot's own list names",
  "server/team-setup-requests.ts": "shows the list a Chief proposes next to the saved one",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(?:ts|tsx)$/u.test(entry.name) && !/\.(?:test|d)\.tsx?$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.includes("node_modules") && !file.includes(`${join("server", "testing")}`));
}

describe("no second copy of the access rule", () => {
  it("keeps 'no list means every server' inside shared/mcp-bot-access.ts", () => {
    const root = join(import.meta.dirname, "..");
    const found: string[] = [];
    for (const dir of ["server", "shared", "src"]) {
      for (const file of sources(join(root, dir))) {
        const name = relative(root, file).split("\\").join("/");
        if (name === "shared/mcp-bot-access.ts" || name in LIST_ONLY) continue;
        readFileSync(file, "utf8").split("\n").forEach((line, index) => {
          if (ABSENT_MEANS_ALL.some((pattern) => pattern.test(line))) found.push(`${name}:${index + 1}: ${line.trim().slice(0, 140)}`);
        });
      }
    }
    expect(found).toEqual([]);
  });
});
