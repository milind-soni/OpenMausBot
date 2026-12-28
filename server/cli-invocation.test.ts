import { describe, expect, it } from "vitest";

import { cliCommand, cliPrefix, commandFor, pairCommand } from "./cli-invocation.ts";

describe("cliPrefix", () => {
  it("prints commands the way the CLI was started", () => {
    expect(cliPrefix({}, "/home/me/.npm/_npx/1a2b/node_modules/openmausbot/dist-server/openmausbot.js")).toBe("npx openmausbot");
    expect(cliPrefix({ npm_command: "exec" }, "/repo/node_modules/vitest/vitest.mjs"), "another tool run by npx").toBe("openmausbot");
    expect(cliPrefix({ npm_lifecycle_event: "omb" }, "/repo/server/openmausbot.ts")).toBe("pnpm omb");
    expect(cliPrefix({ OMB_CLI_PREFIX: "docker compose exec omb openmausbot" }, "/app/dist-server/openmausbot.js")).toBe("docker compose exec omb openmausbot");
    expect(cliPrefix({}, "/usr/lib/node_modules/openmausbot/dist-server/openmausbot.js")).toBe("openmausbot");
    expect(cliCommand("pair", {}, "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\9\\node_modules\\openmausbot\\x.js")).toBe("npx openmausbot pair");
    expect(pairCommand({}, "/usr/lib/node_modules/openmausbot/dist-server/openmausbot.js")).toBe("openmausbot pair");
    expect(pairCommand({ OMB_CLI_PREFIX: "docker compose exec omb openmausbot" })).toBe("cd /opt/openmausbot && sudo docker compose exec omb openmausbot pair");
  });
});

describe("commandFor", () => {
  it.each([
    ["win32", "C:\\Users\\RUNNER~1\\maus", "C:\\Users\\RUNNER~1\\maus"],
    ["win32", "C:\\Users\\Sam Lee\\maus", '"C:\\Users\\Sam Lee\\maus"'],
    ["linux", "/srv/maus-2/data", "/srv/maus-2/data"],
    ["darwin", "/Users/sam/Sam's $HOME", "'/Users/sam/Sam'\\''s $HOME'"],
    ["linux", "/srv/a\\b", "'/srv/a\\b'"],
  ] as const)("writes a folder on %s as its shells read it: %s", (platform, dataDir, word) => {
    for (const name of ["setup", "service install --lan"]) expect(commandFor({ port: 8800, dataDir }, platform)(name)).toBe(`openmausbot ${name} --port 8800 --data-dir ${word}`);
  });
});
