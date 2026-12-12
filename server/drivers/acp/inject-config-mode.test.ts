import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ensureGrokInjectSlug } from "./grok.ts";
import { ensureKimiInjectAlias } from "./kimi.ts";

const dirs: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// A fixed host from LOCAL_HOSTS: it carries its own key, so the written block really holds api_key and no probe runs.
const MODEL = "omlx::qwen3-4b-instruct";

describe("an injected local model's engine config", () => {
  it("writes Kimi's config.toml 0600, and tightens one an older run left broader", () => {
    const root = temp("omb-kimi-config-");
    const path = join(root, "config.toml");
    writeFileSync(path, "[ui]\nscreen_mode = \"minimal\"\n", { mode: 0o644 });
    const before = statSync(path).ino;

    ensureKimiInjectAlias(MODEL, { KIMI_CODE_HOME: root });

    const text = readFileSync(path, "utf8");
    expect(text).toContain("[providers.omlx]");
    expect(text).toContain("api_key");
    expect(text).toContain("screen_mode");
    // A file an older run left broad cannot be tightened in place: the save has to land on a new inode.
    expect(statSync(path).ino).not.toBe(before);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("writes the Grok config.toml 0600, and tightens one an older run left broader", () => {
    const root = temp("omb-grok-config-");
    mkdirSync(root, { recursive: true });
    const path = join(root, "config.toml");
    writeFileSync(path, "[ui]\nscreen_mode = \"minimal\"\n", { mode: 0o644 });
    const before = statSync(path).ino;

    ensureGrokInjectSlug(MODEL, { GROK_HOME: root });

    const text = readFileSync(path, "utf8");
    expect(text).toContain("api_key");
    expect(text).toContain("screen_mode");
    expect(statSync(path).ino).not.toBe(before);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});