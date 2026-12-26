import { execFileSync } from "node:child_process";
import { constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { projectMcpServers } from "./claude-project-mcp.ts";

// macOS holds open() on a TCC-protected folder for its permission prompt, so the read must stay on
// libuv's pool: any synchronous fs call here throws, and the parse assertions below fail with it.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const syncRead = () => { throw new Error("synchronous fs call"); };
  return { ...real, readFileSync: syncRead, openSync: syncRead };
});

const root = mkdtempSync(join(tmpdir(), "omb-project-mcp-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let count = 0;
/** A folder holding `content` as its `.mcp.json`. */
function folder(content: unknown): string {
  const dir = join(root, String(count++));
  mkdirSync(dir);
  writeFileSync(join(dir, ".mcp.json"), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}

describe("projectMcpServers", () => {
  it("resolves asynchronously", async () => {
    const cwd = folder({ mcpServers: { notes: { command: "notes-mcp" } } });
    const pending = projectMcpServers(cwd);
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).resolves.toEqual({ notes: { command: "notes-mcp" } });
  });

  it("forwards each server's plain-object entry and drops anything else", async () => {
    const cwd = folder({ mcpServers: { notes: { command: "notes-mcp" }, remote: { url: "https://mcp.example" }, bad: "no", list: [1], gone: null } });
    expect(await projectMcpServers(cwd)).toEqual({ notes: { command: "notes-mcp" }, remote: { url: "https://mcp.example" } });
  });

  it.skipIf(process.platform === "win32")("reads the file through a link, and passes over a FIFO in its place without waiting on it", async () => {
    const linked = join(root, "linked"), piped = join(root, "piped"), pipe = join(piped, ".mcp.json");
    mkdirSync(linked);
    symlinkSync(join(folder({ mcpServers: { notes: { command: "notes-mcp" } } }), ".mcp.json"), join(linked, ".mcp.json"));
    expect(await projectMcpServers(linked)).toEqual({ notes: { command: "notes-mcp" } });
    mkdirSync(piped);
    execFileSync("mkfifo", [pipe]);
    const reading = projectMcpServers(piped).then(() => "passed over");
    try {
      expect(await Promise.race([reading, new Promise((done) => setTimeout(done, 3_000, "waiting"))])).toBe("passed over");
    } finally {
      await (await open(pipe, constants.O_RDWR | constants.O_NONBLOCK)).close(); // lets a read that waits go
      await reading;
    }
  });

  it("takes nothing from a missing file, a file that is not a JSON object, or no `mcpServers` object", async () => {
    expect(await projectMcpServers(join(root, "missing"))).toEqual({});
    for (const content of ["{ not json", "[1, 2]", "\"text\"", "null", "{ \"other\": {} }", "{ \"mcpServers\": [1] }", "{ \"mcpServers\": \"x\" }"]) {
      expect(await projectMcpServers(folder(content))).toEqual({});
    }
  });
});
