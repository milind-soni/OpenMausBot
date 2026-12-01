import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openInBrowser } from "./prompt.ts";

const spawns: Array<{ command: string; args: string[]; options: Record<string, unknown>; unrefCalled: boolean }> = [];
let shouldFail = false;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn(command: string, args: string[], options: Record<string, unknown>) {
      const entry = { command, args, options, unrefCalled: false };
      spawns.push(entry);
      const child = Object.assign(new EventEmitter(), {
        unref() {
          entry.unrefCalled = true;
        },
      });
      queueMicrotask(() => child.emit(shouldFail ? "error" : "spawn", shouldFail ? new Error("ENOENT") : undefined));
      return child;
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  spawns.length = 0;
  shouldFail = false;
});

describe("openInBrowser", () => {
  it.each([
    { platform: "win32", command: "rundll32", args: ["url.dll,FileProtocolHandler", "https://example.com"] },
    { platform: "darwin", command: "open", args: ["https://example.com"] },
    { platform: "linux", command: "xdg-open", args: ["https://example.com"] },
  ] as const)("spawns $command detached with windowsHide on $platform", async ({ platform, command, args }) => {
    vi.stubGlobal("process", { ...process, platform });
    await expect(openInBrowser("https://example.com")).resolves.toBe(true);
    expect(spawns).toEqual([
      {
        command,
        args: [...args],
        options: { stdio: "ignore", detached: true, windowsHide: true },
        unrefCalled: true,
      },
    ]);
  });

  it("returns false when spawning fails", async () => {
    shouldFail = true;
    await expect(openInBrowser("https://example.com")).resolves.toBe(false);
  });
});
