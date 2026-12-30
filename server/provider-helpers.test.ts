import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LruCache } from "./agent-sessions/io.ts";
import {
  buildToolActivity,
  extractStandardContentText,
  probeJsonlHeaderSessionId,
} from "./agent-sessions/providers/provider-helpers.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-provider-helpers-"));
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("provider-helpers", () => {
  it("extracts text blocks and optionally filters synthetic or ignored blocks", () => {
    const blocks = [
      "leading line",
      { type: "text", text: "visible" },
      { type: "text", text: "synthetic hint", synthetic: true },
      { type: "input_text", text: "ignored note", ignored: true },
      { type: "output_text", text: "reply" },
    ];
    expect(extractStandardContentText(blocks)).toBe("leading line\nvisible\nsynthetic hint\nignored note\nreply");
    expect(extractStandardContentText(blocks, { skipSynthetic: true })).toBe("leading line\nvisible\nreply");
  });

  it("builds bounded, redacted tool activity payloads", () => {
    const tool = buildToolActivity({
      name: "  bash ",
      args: { command: "curl -H 'Authorization: Bearer sk-1234567890abcdef123456' https://example.com" },
      output: "ok",
      ok: true,
    });
    expect(tool.name).toBe("bash");
    expect(tool.summary).toContain("curl");
    expect(tool.summary).not.toContain("sk-1234567890abcdef123456");
    expect(tool.output).toBe("ok");
    expect(tool.ok).toBe(true);
  });

  it("probes JSONL session headers from the first 4 KB and caches by mtime and size", () => {
    const file = join(root, "session.jsonl");
    const id = "11111111-1111-4111-8111-111111111111";
    writeFileSync(file, `${JSON.stringify({ type: "session", id: id.toUpperCase() })}\n{"type":"message"}\n`);
    const stats = statSync(file);
    const cache = new LruCache<string, { mtimeMs: number; size: number; id: string | null }>(16);
    expect(probeJsonlHeaderSessionId(file, stats.mtimeMs, stats.size, cache)).toBe(id);
    expect(probeJsonlHeaderSessionId(file, stats.mtimeMs, stats.size, cache)).toBe(id);
  });
});
