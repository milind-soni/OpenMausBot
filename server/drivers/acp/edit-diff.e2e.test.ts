import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "omb-edit-diff-e2e-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_SUPPORT: AcpSupport = {
  driverKind: "editDiffE2e",
  displayName: "Edit Diff E2E",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-edit-diff",
  nativeSource: "test.edit-diff",
  loginNote: "never reached",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

const EditDiffTestDriver = createAcpDriver(TEST_SUPPORT);

function writeMutatingFakeAcpScript(dir: string): string {
  const scriptPath = join(dir, "fake-mutating-acp.mjs");
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let cwd = process.cwd();
let sessionId = "sess-edit-diff";

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    cwd = msg.params?.cwd || cwd;
    out({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const appPath = join(cwd, "src", "app.ts");
    const newPath = join(cwd, "src", "created.ts");

    // 1. Pending multi-hunk edit tool_call BEFORE file mutation.
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-multi",
          status: "pending",
          kind: "edit",
          title: "Run multi_replace_file_content?",
          rawInput: {
            TargetFile: appPath,
            ReplacementChunks: [
              { TargetContent: "export const greeting = \\"hello\\";", ReplacementContent: "export const greeting = \\"hello world\\";\\nexport const version = 2;", StartLine: 1, EndLine: 6 },
              { TargetContent: "export const footer = \\"end\\";", ReplacementContent: "export const footer = \\"done\\";", StartLine: 10, EndLine: 18 },
            ],
          },
        },
      },
    });

    // 2. Pending write_to_file on non-existent file BEFORE creation.
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-new",
          status: "pending",
          kind: "edit",
          title: "write_to_file",
          rawInput: {
            TargetFile: newPath,
            CodeContent: "export const created = true;\\n",
          },
        },
      },
    });

    // 3. Delayed ACP diff: starts empty, receives content diff on completed update.
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-delayed",
          status: "pending",
          kind: "edit",
          title: "edit_file",
        },
      },
    });

    // Mutate both files on disk mid-turn (simulating tool execution before completed frames).
    setTimeout(() => {
      writeFileSync(
        appPath,
        [
          "const header = 1;",
          "const a = 2;",
          "export const greeting = \\"hello world\\";",
          "export const version = 2;",
          "const b = 4;",
          "const c = 5;",
          "const d = 6;",
          "const e = 7;",
          "const f = 8;",
          "const g = 9;",
          "const h = 10;",
          "const i = 11;",
          "export const footer = \\"done\\";",
          "",
        ].join("\\n"),
      );
      writeFileSync(newPath, "export const created = true;\\n");

      // Completed frames drop rawInput and content.
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-multi",
            status: "completed",
            rawOutput: { ok: true },
          },
        },
      });
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-new",
            status: "completed",
            rawOutput: { ok: true },
          },
        },
      });
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-delayed",
            status: "completed",
            content: [{ type: "diff", path: join(cwd, "src", "other.ts"), oldText: "old\\n", newText: "new\\n" }],
          },
        },
      });
      out({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Edits applied." } },
        },
      });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 30);
  }
});
`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const activeInstances: ProviderInstance[] = [];

afterEach(async () => {
  while (activeInstances.length > 0) {
    await activeInstances.pop()!.dispose().catch(() => {});
  }
  while (tempDirs.length > 0) await removeTempDir(tempDirs.pop()!);
});

describe("ACP pre-edit diff e2e", () => {
  it("captures pre-edit placed hunks and new-file diffs before mid-turn disk mutation and preserves them across completion", async () => {
    const workspace = makeTempDir();
    const binDir = makeTempDir("omb-edit-diff-bin-");
    const script = writeMutatingFakeAcpScript(binDir);

    const srcDir = join(workspace, "src");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "app.ts"),
      [
        "const header = 1;",
        "const a = 2;",
        'export const greeting = "hello";',
        "const b = 4;",
        "const c = 5;",
        "const d = 6;",
        "const e = 7;",
        "const f = 8;",
        "const g = 9;",
        "const h = 10;",
        "const i = 11;",
        'export const footer = "end";',
        "",
      ].join("\n"),
    );

    const instance = await EditDiffTestDriver.create({
      instanceId: "inst-edit-diff-e2e",
      displayName: "Edit Diff E2E",
      environment: {},
      enabled: true,
      config: { cli: script, workspace, fullAuto: true },
    });
    activeInstances.push(instance);
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({
      threadId: "thread-e2e-diff",
      text: "apply edits",
      cwd: workspace,
      approvalMode: "full",
    });

    await recorder.until((e) => e.type === "turn.completed");
    recorder.stop();

    const started = recorder.events.filter(
      (e): e is Extract<typeof e, { type: "item.started" }> => e.type === "item.started" && e.itemType === "tool",
    );
    const updated = recorder.events.filter(
      (e): e is Extract<typeof e, { type: "item.updated" }> => e.type === "item.updated" && e.itemType === "tool",
    );

    const multiStart = started.find((e) => e.itemId === "tc-multi");
    expect(multiStart?.diff).toBeDefined();
    expect(multiStart?.diff?.path).toBe("src/app.ts");
    if (process.platform !== "linux" && process.platform !== "darwin") {
      expect(multiStart?.diff?.located).toBe(false);
      expect(started.find((e) => e.itemId === "tc-new")?.diff).toBeUndefined();
      expect(updated.find((e) => e.itemId === "tc-delayed")?.diff?.added).toBe(1);
      return;
    }
    expect(multiStart?.diff?.located).toBeUndefined();
    expect(multiStart?.diff?.added).toBe(3);
    expect(multiStart?.diff?.removed).toBe(2);
    expect(multiStart?.diff?.patch).toContain("@@ -3,1 +3,2 @@");
    expect(multiStart?.diff?.patch).toContain("@@ -12,1 +13,1 @@");

    // Sticky: completed update must not overwrite/drop the pre-edit diff.
    expect(updated.find((e) => e.itemId === "tc-multi")).toBeUndefined();

    const newStart = started.find((e) => e.itemId === "tc-new");
    expect(newStart?.diff?.path).toBe("src/created.ts");
    expect(newStart?.diff?.isNew).toBe(true);
    expect(newStart?.diff?.added).toBe(1);
    expect(newStart?.diff?.removed).toBe(0);

    const delayedStart = started.find((e) => e.itemId === "tc-delayed");
    expect(delayedStart?.diff).toBeUndefined();
    const delayedUpdate = updated.find((e) => e.itemId === "tc-delayed");
    expect(delayedUpdate?.diff?.path).toBe("src/other.ts");
    expect(delayedUpdate?.diff?.added).toBe(1);
    expect(delayedUpdate?.diff?.removed).toBe(1);
  });
});
