// The native tee goes into bug reports, so this checks that the writer actually redacts.
import * as fsp from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../config.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { EventBus } from "../harness/bus.ts";
import { removeThreadLog } from "../thread-log-rotation.ts";
import { appendNative, discardNativeLog, flushNativeLog, flushNativeLogs, streamedFragment } from "./native.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsp>();
  return { ...real, appendFile: vi.fn(real.appendFile) };
});

beforeAll(() => ensureDirs());

describe("appendNative", () => {
  it("masks the tokens an ACP session/new hands the agent", async () => {
    appendNative("t-native", {
      dir: "out",
      source: "acp",
      msg: {
        method: "session/new",
        params: {
          mcpServers: [
            {
              name: "computer",
              env: [
                { name: "OGB_BOX_ID", value: "boat-7" },
                { name: "OGB_BOX_TOKEN", value: "box_live_dontlogme" },
              ],
            },
          ],
        },
      },
    });

    await flushNativeLog("t-native");
    const log = readFileSync(join(NATIVE_DIR, "t-native.ndjson"), "utf8");
    expect(log).not.toContain("box_live_dontlogme");
    expect(log).toContain("session/new");
    expect(log).toContain("OGB_BOX_TOKEN");
    expect(log).toContain("boat-7");
  });

  it("keeps the length of inline screenshots and files, never their bytes", async () => {
    const png = "iVBORw0KGgo".padEnd(150_000, "A");
    const pdf = "JVBERi0xLjQ".padEnd(5_000, "B");
    const acp = "R0lGODlh".padEnd(3_000, "C");
    const url = `data:image/jpeg;base64,${"/9j/4AAQ".padEnd(4_000, "D")}`;
    appendNative("t-inline", {
      dir: "in",
      source: "claude.sdk.message",
      msg: {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "shot-1", content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf } },
        ] }] },
        update: { content: { type: "image", mimeType: "image/gif", data: acp } },
        image_url: { url },
        small: { type: "image", source: { type: "base64", media_type: "image/png", data: "[image data: 12 base64 chars]" } },
      },
    });
    await flushNativeLog("t-inline");
    const line = JSON.parse(readFileSync(join(NATIVE_DIR, "t-inline.ndjson"), "utf8").trim());
    const blocks = line.msg.message.content[0].content;
    expect(blocks[0].source).toEqual({ type: "base64", media_type: "image/png", data: "[image data: 150000 base64 chars]" });
    expect(blocks[1].source.data).toBe("[base64 data: 5000 base64 chars]");
    expect(line.msg.update.content).toEqual({ type: "image", mimeType: "image/gif", data: "[image data: 3000 base64 chars]" });
    expect(line.msg.image_url.url).toBe(`[data URL: ${url.length} chars]`);
    expect(line.msg.small.source.data).toBe("[image data: 12 base64 chars]");
    expect(line.msg.message.content[0].tool_use_id).toBe("shot-1");
  });

  it("still masks secrets in long text that is not an inline payload", async () => {
    const key = `sk-ant-${"k".repeat(40)}`;
    appendNative("t-long", {
      dir: "in",
      source: "acp",
      msg: { data: `${"log line ".repeat(500)}ANTHROPIC_API_KEY=${key}`, result: { type: "text", data: `${"x".repeat(2_000)} ${key}` } },
    });
    await flushNativeLog("t-long");
    const log = readFileSync(join(NATIVE_DIR, "t-long.ndjson"), "utf8");
    expect(log).not.toContain(key);
    expect(log).toContain("«redacted");
    expect(log).toContain("log line log line");
  });

  it("writes the log private to the user", async () => {
    appendNative("t-mode", { dir: "in", source: "acp", msg: { hello: "world" } });
    await flushNativeLog("t-mode");
    const mode = statSync(join(NATIVE_DIR, "t-mode.ndjson")).mode & 0o777;
    // Windows does not implement POSIX modes; everywhere else, owner-only
    if (process.platform !== "win32") expect(mode).toBe(0o600);
  });

  it("never throws, whatever it is handed", () => {
    expect(() => appendNative("t-bad", { dir: "in", source: "acp", msg: undefined })).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => appendNative("t-cyclic", { dir: "in", source: "acp", msg: cyclic })).not.toThrow();
  });
});

const file = (threadId: string) => join(NATIVE_DIR, `${threadId}.ndjson`);
const rows = (threadId: string) => existsSync(file(threadId))
  ? readFileSync(file(threadId), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { dir: string; msg: Record<string, unknown> })
  : [];

/** Runs `script` in a process of its own, which writes this file's logs: `line(threadId, dir, n)` appends one. */
const runScript = (script: string) => {
  const url = (path: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, path)).href);
  return spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `const { appendNative } = await import(${url("native.ts")});
    const { exitPastStuckLogs } = await import(${url("../thread-log-rotation.ts")});
    const line = (threadId, dir, n) => appendNative(threadId, { dir, source: "claude.sdk.message", msg: { type: "assistant", n } });
    ${script}`], { env: { ...process.env, OMB_DATA_DIR: dirname(NATIVE_DIR) }, encoding: "utf8", timeout: 12_000 });
};

const stuck: Array<() => void> = [];

/** The next append waits, as on a disk that does not answer, until the returned function is called or the test ends. */
async function stuckAppend(): Promise<() => void> {
  const real = await vi.importActual<typeof fsp>("node:fs/promises");
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  vi.mocked(fsp.appendFile).mockImplementationOnce((...args) => answered.then(() => real.appendFile(...args)));
  stuck.push(answer);
  return answer;
}

describe("the native tee", () => {
  beforeEach(async () => {
    await flushNativeLogs();
    rmSync(NATIVE_DIR, { recursive: true, force: true });
    ensureDirs();
    vi.mocked(fsp.appendFile).mockReset();
  });

  afterEach(() => {
    for (const answer of stuck.splice(0)) answer();
  });

  it("keeps whole messages and drops the fragments a later record carries whole", () => {
    expect(streamedFragment("claude.sdk.message", { type: "stream_event", event: { type: "content_block_delta", delta: { text: "Hi" } } })).toBe(true);
    expect(streamedFragment("claude.sdk.message", { type: "stream_event", event: { type: "content_block_start" } })).toBe(false);
    expect(streamedFragment("claude.sdk.message", { type: "assistant", message: { content: [] } })).toBe(false);
    expect(streamedFragment("codex.app-server", { method: "item/agentMessage/delta", params: {} })).toBe(true);
    expect(streamedFragment("codex.app-server", { method: "item/commandExecution/outputDelta", params: {} })).toBe(true);
    expect(streamedFragment("codex.app-server", { method: "item/completed", params: {} })).toBe(false);
    expect(streamedFragment("pi.rpc", { type: "message_update" })).toBe(true);
    expect(streamedFragment("pi.rpc", { type: "message_end" })).toBe(false);
    expect(streamedFragment("acp", { method: "session/update" })).toBe(false);
  });

  it("holds incoming lines, in order, until a flush or the timer, and writes what it sent at once", async () => {
    vi.useFakeTimers();
    try {
      appendNative("t-held", { dir: "in", source: "claude.sdk.message", msg: { type: "system", n: 1 } });
      appendNative("t-held", { dir: "in", source: "claude.sdk.message", msg: { type: "stream_event", event: { type: "content_block_delta" } } });
      appendNative("t-held", { dir: "in", source: "claude.sdk.message", msg: { type: "assistant", n: 2 } });
      expect(rows("t-held")).toEqual([]);
      appendNative("t-held", { dir: "out", source: "claude.sdk.message", msg: { type: "user", n: 3 } });
      await flushNativeLog("t-held");
      expect(rows("t-held").map((row) => row.msg.n)).toEqual([1, 2, 3]);
      appendNative("t-held", { dir: "in", source: "claude.sdk.message", msg: { type: "result", n: 4 } });
      vi.advanceTimersByTime(300);
      expect(fsp.appendFile).toHaveBeenCalledTimes(2);
      await flushNativeLogs();
      expect(rows("t-held").map((row) => row.msg.n)).toEqual([1, 2, 3, 4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes an out line through the async fs API, never on the caller's stack", async () => {
    const answer = await stuckAppend();
    appendNative("t-offloop", { dir: "out", source: "acp", msg: { n: 1 } });
    expect(fsp.appendFile).toHaveBeenCalledOnce();
    answer();
    await flushNativeLog("t-offloop");
    expect(rows("t-offloop").map((row) => row.msg.n)).toEqual([1]);
  });

  it("goes on with the other logs while one does not answer, and holds back only so much of that one", async () => {
    const answer = await stuckAppend();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      appendNative("t-stuck", { dir: "out", source: "acp", msg: { n: 0 } });
      appendNative("t-fine", { dir: "out", source: "acp", msg: { n: 1 } });
      await flushNativeLog("t-fine");
      expect(rows("t-fine").map((row) => row.msg.n)).toEqual([1]);

      const text = "word ".repeat(40_000);
      appendNative("t-stuck", { dir: "out", source: "acp", msg: { n: 1, text } });
      vi.setSystemTime(Date.now() + 60_000);
      for (let n = 2; n <= 20; n++) appendNative("t-stuck", { dir: "in", source: "acp", msg: { n, text } });
      expect(rows("t-stuck")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    answer();
    await flushNativeLog("t-stuck");
    const [first, gap, ...rest] = rows("t-stuck").map((row) => row.msg);
    expect(first!.n).toBe(0);
    const dropped = Number(gap!.droppedLines);
    expect(dropped).toBeGreaterThan(0);
    expect(rest.map((msg) => msg.n)).toEqual(Array.from({ length: 20 - dropped }, (_, i) => dropped + 1 + i));
    expect(rest.length).toBeLessThan(8);
  });

  it("takes two appends at once at most, so stuck logs leave the rest of libuv's pool to the server", async () => {
    const answers = [await stuckAppend(), await stuckAppend()];
    for (const threadId of ["t-one", "t-two", "t-three"]) appendNative(threadId, { dir: "out", source: "acp", msg: { n: 1 } });
    expect(fsp.appendFile).toHaveBeenCalledTimes(2);
    for (const answer of answers) answer();
    await flushNativeLogs();
    for (const threadId of ["t-one", "t-two", "t-three"]) expect(rows(threadId).map((row) => row.msg.n)).toEqual([1]);
  });

  it("is part of what a stop waits for and of what makes a conversation's logs quiet", async () => {
    const bus = new EventBus(() => {});
    const answer = await stuckAppend();
    appendNative("t-stop", { dir: "out", source: "acp", msg: { n: 1 } });
    expect(bus.logQuiet("t-stop")).toBe(false);
    expect(await bus.flushWithin(20)).toBe(false);
    answer();
    expect(await bus.flushWithin(30_000)).toBe(true);
    expect(rows("t-stop").map((row) => row.msg.n)).toEqual([1]);
    expect(bus.logQuiet("t-stop")).toBe(true);
  });

  it("writes a thread's held lines when its turn ends on the bus", async () => {
    const bus = new EventBus(() => {});
    appendNative("t-turn-end", { dir: "in", source: "claude.sdk.message", msg: { type: "assistant", n: 1 } });
    bus.publish({ eventId: "e1", provider: "claudeAgent", threadId: "t-turn-end", createdAt: new Date().toISOString(), type: "turn.completed", ok: true } as unknown as RuntimeEvent);
    expect(fsp.appendFile).toHaveBeenCalledOnce();
    await flushNativeLog("t-turn-end");
    expect(rows("t-turn-end").map((row) => row.msg.n)).toEqual([1]);
  });

  it("drops a deleted thread's held lines, so no flush recreates its log", async () => {
    appendNative("t-deleted", { dir: "in", source: "claude.sdk.message", msg: { type: "assistant" } });
    discardNativeLog("t-deleted");
    await flushNativeLog("t-deleted");
    await flushNativeLogs();
    expect(existsSync(file("t-deleted"))).toBe(false);
  });

  it("leaves no log behind a thread deleted while its log was being written", async () => {
    const answer = await stuckAppend();
    appendNative("t-gone", { dir: "out", source: "acp", msg: { n: 1 } });
    appendNative("t-gone", { dir: "out", source: "acp", msg: { n: 2 } });
    discardNativeLog("t-gone");
    removeThreadLog(file("t-gone"));
    answer();
    await flushNativeLogs();
    expect(existsSync(file("t-gone"))).toBe(false);
  });

  it.each([
    { left: "every held line", threadId: "t-exit", dir: "in" },
    { left: "the line an append had not written yet, and those after it", threadId: "t-exit-cut", dir: "out" },
  ])("writes $left when the process exits", ({ threadId, dir }) => {
    const child = runScript(`for (let n = 0; n < 5; n++) line(${JSON.stringify(threadId)}, n ? "in" : ${JSON.stringify(dir)}, n);
      exitPastStuckLogs(75);`);
    expect(child.status, child.stderr).toBe(75);
    expect(rows(threadId).map((row) => row.msg.n)).toEqual([0, 1, 2, 3, 4]);
  });

  it.skipIf(process.platform === "win32")("ends the process although one log's disk does not answer, with the other logs written", () => {
    execFileSync("mkfifo", [file("t-exit-stuck")]); // opening a pipe nobody reads never returns, as on such a disk
    const child = runScript(`line("t-exit-stuck", "out", 0);
      setTimeout(() => { line("t-exit-beside", "in", 1); exitPastStuckLogs(0); }, 1_500);`);
    expect(child.signal, child.stderr).toBe("SIGKILL");
    expect(rows("t-exit-beside").map((row) => row.msg.n)).toEqual([1]);
  });

  it.skipIf(process.platform === "win32")("ends the process also when the logs of many conversations do not answer", () => {
    const stuck = ["t-exit-stuck-1", "t-exit-stuck-2", "t-exit-stuck-3", "t-exit-stuck-4"];
    for (const threadId of stuck) execFileSync("mkfifo", [file(threadId)]);
    const child = runScript(`for (const threadId of ${JSON.stringify(stuck)}) line(threadId, "out", 0);
      setTimeout(() => exitPastStuckLogs(0), 1_500);`);
    expect(child.signal, child.stderr).toBe("SIGKILL");
  });
});
