// Every command the CLI prints is a command it accepts: a person pastes them as they are.
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { parseArgs } from "./cli.ts";
import { commandFor } from "./cli-invocation.ts";
import { formatSessions, pairingBlock } from "./cli-pairing.ts";
import { noRouteLines, reachLines } from "./cli-reach.ts";
import { nextText } from "./cli-running.ts";
import { HEADLESS_VERB_NAMES, routeCli, usage } from "./cli-usage.ts";

const PLACEHOLDERS: Record<string, string> = {
  "https://…": "https://maus.example.com", "<id>": "a1", ID: "a1", NAME: "kitchen", FILE: "team.yaml", EMAIL: "you@example.com",
  HOST: "maus.example.com", DIR: "/tmp/omb", N: "8800", CODE: "ABCD-EFGH-JKLM", BOT: "Chief", URL: "https://maus.example.com", "…": "",
};

/** Each `openmausbot …` a line prints, up to the end of the command (two spaces, a quote, a comma or the line's end). */
function printedCommands(text: string): string[][] {
  const found: string[][] = [];
  for (const line of text.split("\n")) {
    for (const match of line.matchAll(/(?:npx )?openmausbot((?: (?!openmausbot)[^\s,;()`'"]+)*)/g)) {
      const words = match[1]!.trim().split(/\s+/).filter(Boolean).map((word) => PLACEHOLDERS[word] ?? word.replace(/[.:]$/, "")).filter(Boolean);
      if (words.length && !/[[\]|]/.test(words.join(" "))) found.push(words);
    }
  }
  return found;
}

/** `account` takes login, logout or status; a flag the usage lists beside it is login's. */
function accepted(words: string[]): string | null {
  const routed = routeCli(words[0] === "account" && words[1]?.startsWith("--") ? ["account", "login", ...words.slice(1)] : words);
  if (routed.headless) return null;
  const parsed = parseArgs(routed.argv, {});
  return "error" in parsed ? parsed.error : null;
}

describe("printed commands", () => {
  const now = Date.parse("2026-11-07T10:00:00");
  const command = commandFor({ port: 8800, dataDir: "/tmp/omb" });
  const outputs = [
    pairingBlock({ code: "ABCD-EFGH-JKLM", expiresAt: now + 600_000, chatOnly: false, link: "https://maus.example.com/pair#code=ABCD-EFGH-JKLM", command, now }),
    pairingBlock({ code: "ABCD-EFGH-JKLM", expiresAt: now + 600_000, chatOnly: false, link: null, localLink: "http://127.0.0.1:8799/pair#code=X", command, now }),
    noRouteLines(8800, command, true).join("\n"),
    reachLines("public-url", "https://maus.example.com", 8799, command, { ok: false, kind: "unreachable", reason: "connection refused" }).join("\n"),
    nextText(command, {}, undefined),
    formatSessions([{ id: "a1", label: "phone", scopes: ["client"], lastSeenAt: now, expiresAt: now }], command, now),
  ];

  it("finds the commands in what serve, pair and devices print", () => {
    const commands = outputs.flatMap(printedCommands);
    expect(commands.map((words) => words[0])).toEqual(expect.arrayContaining(["pair", "serve", "account", "devices", "chat", "setup"]));
    for (const words of commands) expect([words.join(" "), accepted(words)]).toEqual([words.join(" "), null]);
  });

  it("every flag the usage text lists is one its command takes", () => {
    let command: string | null = null;
    const checked: string[] = [];
    for (const line of usage().split("\n")) {
      const head = /^ {2}openmausbot ([a-z][a-z-]*)/.exec(line);
      if (head) command = head[1]!;
      else if (!/^ {10,}/.test(line) || /^ {2}openmausbot -/.test(line)) command = null;
      if (!command || HEADLESS_VERB_NAMES.has(command) || command === "fleet" || command === "sentinel") continue;
      for (const [flag] of line.matchAll(/--[a-z][a-z-]*/g)) {
        const bare = accepted([command, flag]);
        const valued = accepted([command, flag, flag === "--public-url" ? "https://maus.example.com" : flag === "--port" ? "8800" : flag === "--ttl" ? "24h" : flag === "--phone" ? "ios" : "x"]);
        const unknown = (error: string | null) => error !== null && error.includes("unknown argument");
        expect([command, flag, unknown(bare) && unknown(valued)]).toEqual([command, flag, false]);
        checked.push(`${command} ${flag}`);
      }
    }
    expect(checked).toEqual(expect.arrayContaining(["serve --lan", "serve --public-url", "pair --phone", "pair --ttl", "account --email", "account --relay"]));
  });

  it("writes commands the way the CLI was started", () => {
    expect(usage("npx openmausbot")).toContain("  npx openmausbot pair  [--label NAME]");
    vi.stubEnv("OMB_CLI_PREFIX", "docker compose exec omb openmausbot");
    expect(noRouteLines(8799, commandFor({ port: 8799, dataDir: join(homedir(), ".openmausbot") }), true).join("\n")).toContain("  docker compose exec omb openmausbot serve --lan                      this network only");
    vi.unstubAllEnvs();
  });

  it("offers `pair` where nothing leads in, except on a server that refuses it", () => {
    expect(noRouteLines(8800, command, true).at(-1)).toBe("  openmausbot pair --port 8800");
    expect(noRouteLines(8800, command, false).join("\n")).not.toContain("openmausbot pair");
  });
});
