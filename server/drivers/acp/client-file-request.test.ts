import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { acpClientFileCapabilities, answerClientFileRequest, type AcpClientFileSystem } from "./client-file-request.ts";

const scratch: string[] = [];

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omb-acp-fs-")));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("acpClientFileCapabilities", () => {
  it("normalizes boolean, undefined, and object forms", () => {
    expect(acpClientFileCapabilities(undefined)).toEqual({ readTextFile: false, writeTextFile: false });
    expect(acpClientFileCapabilities(false)).toEqual({ readTextFile: false, writeTextFile: false });
    expect(acpClientFileCapabilities(true)).toEqual({ readTextFile: true, writeTextFile: true });
    expect(acpClientFileCapabilities({ readTextFile: true, writeTextFile: false })).toEqual({ readTextFile: true, writeTextFile: false });
    expect(acpClientFileCapabilities({ readTextFile: true })).toEqual({ readTextFile: true, writeTextFile: false });
    expect(acpClientFileCapabilities({ writeTextFile: true })).toEqual({ readTextFile: false, writeTextFile: true });
  });
});

describe("answerClientFileRequest", () => {
  async function invoke(method: string, params: Record<string, unknown>, cwd: string, enabled: AcpClientFileSystem | undefined, readRoots?: readonly string[]) {
    const sent: any[] = [];
    await answerClientFileRequest(
      { jsonrpc: "2.0", id: 1, method, params },
      { send: (obj) => sent.push(obj), cwd, enabled, readRoots: () => readRoots },
    );
    return sent[0];
  }

  it("allows reads inside cwd and readRoots while rejecting writes when read-only", async () => {
    const cwd = tempDir();
    const extraRoot = tempDir();
    const inside = join(cwd, "note.txt");
    const extra = join(extraRoot, "skill.md");
    const target = join(cwd, "blocked.txt");
    writeFileSync(inside, "line1\nline2\nline3");
    writeFileSync(extra, "extra root");

    const mode: AcpClientFileSystem = { readTextFile: true, writeTextFile: false };
    expect(await invoke("fs/read_text_file", { path: inside }, cwd, mode, [extraRoot]))
      .toEqual({ jsonrpc: "2.0", id: 1, result: { content: "line1\nline2\nline3" } });
    expect(await invoke("fs/read_text_file", { path: inside, line: 2, limit: 1 }, cwd, mode, [extraRoot]))
      .toEqual({ jsonrpc: "2.0", id: 1, result: { content: "line2" } });
    expect(await invoke("fs/read_text_file", { path: extra }, cwd, mode, [extraRoot]))
      .toEqual({ jsonrpc: "2.0", id: 1, result: { content: "extra root" } });

    const writeInside = await invoke("fs/write_text_file", { path: target, content: "should not write" }, cwd, mode, [extraRoot]);
    expect(writeInside.error).toEqual({ code: -32602, message: "Client file writing is disabled." });
    expect(existsSync(target)).toBe(false);

    const writeExtra = await invoke("fs/write_text_file", { path: extra, content: "overwrite" }, cwd, mode, [extraRoot]);
    expect(writeExtra.error).toEqual({ code: -32602, message: "Client file writing is disabled." });
    expect(readFileSync(extra, "utf8")).toBe("extra root");
  });

  it("allows writes inside cwd when writeTextFile is enabled and rejects writes outside cwd", async () => {
    const cwd = tempDir();
    const outside = tempDir();
    const target = join(cwd, "sub", "out.txt");
    mkdirSync(outside, { recursive: true });

    expect(await invoke("fs/write_text_file", { path: target, content: "written" }, cwd, true))
      .toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(readFileSync(target, "utf8")).toBe("written");

    const escaped = await invoke("fs/write_text_file", { path: join(outside, "nope.txt"), content: "x" }, cwd, true, [outside]);
    expect(escaped.error.code).toBe(-32602);
    expect(escaped.error.message).toContain("outside");
  });

  it("rejects both reads and writes when clientFileSystem is disabled", async () => {
    const cwd = tempDir();
    const file = join(cwd, "a.txt");
    writeFileSync(file, "hello");

    expect((await invoke("fs/read_text_file", { path: file }, cwd, false)).error)
      .toEqual({ code: -32602, message: "Client file access is disabled." });
    expect((await invoke("fs/write_text_file", { path: file, content: "x" }, cwd, undefined)).error)
      .toEqual({ code: -32602, message: "Client file access is disabled." });
  });
});
