import { homedir } from "node:os";
import { join } from "node:path";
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
    const usual = { port: 8799, dataDir: join(homedir(), ".openmausbot") };
    expect(pairCommand(usual, "openmausbot")).toBe("openmausbot pair");
    expect(pairCommand({ ...usual, port: 9100 }, "openmausbot")).toBe("openmausbot pair --port 9100");
    expect(pairCommand(usual, "docker compose exec omb openmausbot")).toBe("cd /opt/openmausbot && sudo docker compose exec omb openmausbot pair");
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
    for (const name of ["setup", "service install --lan"]) expect(commandFor({ port: 8800, dataDir }, { platform })(name)).toBe(`openmausbot ${name} --port 8800 --data-dir ${word}`);
  });

  const usual = join(homedir(), ".openmausbot"), other = "/srv/maus";
  it.each([
    ["pair --phone", 8799, usual, "openmausbot pair --phone"],
    ["pair --phone", 9100, other, "openmausbot pair --phone --port 9100"],
    ["pair", 8799, other, "openmausbot pair --port 8799"],
    ["serve --lan", 9100, other, "openmausbot serve --lan --port 9100 --data-dir /srv/maus"],
    ["access add you@example.com", 8799, other, "openmausbot access add you@example.com --data-dir /srv/maus"],
    ["account login", 9100, usual, "openmausbot account login --port 9100"],
    ["login --relay", 8799, other, "openmausbot login --relay --data-dir /srv/maus"],
    ["", 8799, other, "openmausbot --data-dir /srv/maus"],
  ])("writes '%s' for port %d and %s so that it reaches that server and its files", (name, port, dataDir, command) => {
    expect(commandFor({ port, dataDir }, { platform: "linux", prefix: "openmausbot" })(name)).toBe(command);
  });

  it("puts the admin's token on what a shared server asks one for, and on nothing else", () => {
    const command = commandFor({ port: 9100, dataDir: usual, tokenFile: "FILE" }, { platform: "linux", prefix: "openmausbot" });
    expect(["pair", "pair --phone", "devices revoke ID", "serve --lan"].map((name) => command(name))).toEqual([
      "openmausbot pair --token-file FILE --port 9100", "openmausbot pair --phone --token-file FILE --port 9100",
      "openmausbot devices revoke ID --token-file FILE --port 9100", "openmausbot serve --lan --port 9100",
    ]);
  });
});
