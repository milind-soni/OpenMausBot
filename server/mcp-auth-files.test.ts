import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  forgetMcpAuthorizationValue, forgetMcpBotAuthorization, forgetMcpServerAuthorization, forgetMcpServerEverywhere, forgetMcpThreadAuthorization,
  mcpAuthBotFolder, mcpAuthFile, mcpAuthOwnerFolder, mcpAuthThreadFolder, readMcpAuthorization, writeMcpAuthorization,
} from "./mcp-auth-files.ts";
import { mcpStdioServer } from "./mcp-gate-config.ts";

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-mcp-auth-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("remote MCP Authorization files", () => {
  it("replaces a value without exposing a truncated file to a reader that opened it earlier", () => {
    const dir = scratch(), file = mcpAuthFile(dir, "bot-a", "thread-a", "notes");
    writeMcpAuthorization(file, "Bearer first");
    const opened = openSync(file, "r");
    writeMcpAuthorization(file, "Bearer second");
    expect(readFileSync(opened, "utf8")).toBe("Bearer first");
    closeSync(opened);
    expect(readFileSync(file, "utf8")).toBe("Bearer second");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("sends no Authorization when the configured file is missing or empty", () => {
    const dir = scratch(), file = mcpAuthFile(dir, "bot-a", "thread-a", "notes");
    expect(readMcpAuthorization(file)).toBeNull();
    writeMcpAuthorization(file, "");
    expect(readMcpAuthorization(file)).toBeNull();
    writeMcpAuthorization(file, "Bearer current");
    expect(readMcpAuthorization(file)).toBe("Bearer current");
  });

  it("removes one owner's server file without touching another member's in the same conversation", () => {
    const dir = scratch();
    const ada = mcpAuthFile(dir, "bot-a", "thread-a", "docs", "p_ada");
    const ben = mcpAuthFile(dir, "bot-a", "thread-a", "docs", "p_ben");
    writeMcpAuthorization(ada, "Bearer ada");
    writeMcpAuthorization(ben, "Bearer ben");
    forgetMcpServerAuthorization(dir, "docs", "p_ada");
    expect(existsSync(ada)).toBe(false);
    expect(existsSync(ben)).toBe(true);
  });

  it("removes one server's files in every conversation without touching another server's", () => {
    const dir = scratch();
    const docsA = mcpAuthFile(dir, "bot-a", "thread-a", "docs");
    const docsB = mcpAuthFile(dir, "bot-b", "thread-b", "docs");
    const notes = mcpAuthFile(dir, "bot-a", "thread-a", "notes");
    writeMcpAuthorization(docsA, "Bearer docs-a");
    writeMcpAuthorization(docsB, "Bearer docs-b");
    writeMcpAuthorization(notes, "Bearer notes");
    forgetMcpServerAuthorization(dir, "docs");
    expect(existsSync(docsA)).toBe(false);
    expect(existsSync(docsB)).toBe(false);
    expect(existsSync(notes)).toBe(true);
  });

  it("keeps a conversation's folder and inode so a live mount sees a later rewrite", () => {
    const dir = scratch(), bot = "bot-a", thread = "thread-a";
    const folder = mcpAuthThreadFolder(dir, bot, thread), file = mcpAuthFile(dir, bot, thread, "docs");
    writeMcpAuthorization(file, "Bearer first");
    const inode = statSync(folder).ino;
    forgetMcpThreadAuthorization(dir, thread);
    expect(existsSync(folder), "a box may still hold this folder as a bind mount").toBe(true);
    expect(statSync(folder).ino).toBe(inode);
    writeMcpAuthorization(file, "Bearer second");
    expect(readMcpAuthorization(file)).toBe("Bearer second");
  });

  it("keeps a bot's folders and inodes while removing its files", () => {
    const dir = scratch(), bot = "bot-a", thread = "thread-a";
    const gone = mcpAuthFile(dir, bot, thread, "docs"), kept = mcpAuthFile(dir, "bot-b", thread, "docs");
    const folder = mcpAuthThreadFolder(dir, bot, thread);
    writeMcpAuthorization(gone, "Bearer gone");
    writeMcpAuthorization(kept, "Bearer kept");
    const inode = statSync(folder).ino;
    forgetMcpBotAuthorization(dir, bot);
    expect(existsSync(mcpAuthBotFolder(dir, bot)), "a box may still hold this bot's folders as bind mounts").toBe(true);
    expect(statSync(folder).ino).toBe(inode);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("keeps a member's folder when every file of theirs goes", () => {
    const dir = scratch(), folder = mcpAuthOwnerFolder(dir, "bot-a", "thread-a", "p_ada");
    writeMcpAuthorization(mcpAuthFile(dir, "bot-a", "thread-a", "docs", "p_ada"), "Bearer ada");
    forgetMcpServerAuthorization(dir, "docs", "p_ada");
    expect(existsSync(folder)).toBe(true);
  });

  it("removes only the bearer files carrying a deleted key's value, never an OAuth bearer", () => {
    const dir = scratch();
    const key = mcpAuthFile(dir, "bot-a", "thread-key", "docs", "p_ada");
    const oauth = mcpAuthFile(dir, "bot-a", "thread-oauth", "docs", "p_ada");
    const other = mcpAuthFile(dir, "bot-a", "thread-key", "notes", "p_ada");
    writeMcpAuthorization(key, "Bearer key");
    writeMcpAuthorization(oauth, "Bearer oauth");
    writeMcpAuthorization(other, "Bearer other");
    forgetMcpAuthorizationValue(dir, "docs", "p_ada", "Bearer key");
    expect(existsSync(key)).toBe(false);
    expect(existsSync(oauth)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("removes a server's bearer for every owner and leaves other servers alone", () => {
    const dir = scratch();
    const ada = mcpAuthFile(dir, "bot-a", "thread-a", "docs", "p_ada");
    const ben = mcpAuthFile(dir, "bot-b", "thread-b", "docs", "p_ben");
    const local = mcpAuthFile(dir, "bot-a", "thread-a", "docs");
    const notes = mcpAuthFile(dir, "bot-a", "thread-a", "notes", "p_ada");
    for (const file of [ada, ben, local, notes]) writeMcpAuthorization(file, "Bearer value");
    forgetMcpServerEverywhere(dir, "docs");
    expect(existsSync(ada)).toBe(false);
    expect(existsSync(ben)).toBe(false);
    expect(existsSync(local)).toBe(false);
    expect(existsSync(notes)).toBe(true);
  });

  it("does not materialize a token whose authorization is no longer current", () => {
    const dir = scratch(), file = mcpAuthFile(dir, "bot-a", "thread-a", "docs");
    writeMcpAuthorization(file, "Bearer revoked");
    const server = mcpStdioServer(
      { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer revoked" } },
      { auth: { threadId: "thread-a", botId: "bot-a", name: "docs", dataDir: dir, current: () => false } },
    );
    expect(server).not.toBeNull();
    expect(existsSync(file)).toBe(false);
    expect(readMcpAuthorization(file)).toBeNull();
  });

  it("throws when a removal cannot be done", () => {
    const dir = scratch(), file = mcpAuthFile(dir, "bot-a", "thread-a", "docs");
    mkdirSync(file, { recursive: true });
    expect(() => forgetMcpServerAuthorization(dir, "docs")).toThrow();
  });
});
