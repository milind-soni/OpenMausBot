import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ failInstalling: false }));
vi.mock("../atomic.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../atomic.ts")>();
  return {
    ...actual,
    renameWithRetry: (from: string, to: string) => {
      if (control.failInstalling && from.endsWith(".tmp")) throw new Error("the replacement could not be installed");
      actual.renameWithRetry(from, to);
    },
  };
});

import { PublishedPageFiles } from "./owner-files.ts";

const PAGE = "page0000000000000000000001";
const index = (text: string) => [{ path: "index.html", data: Buffer.from(text) }];

describe("an owner-only page's files", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-owner-files-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("swaps in a new version whole, and restores the old one when installing the replacement fails", () => {
    const files = new PublishedPageFiles(dir);
    files.save(PAGE, index("old"));
    expect(files.read(PAGE, "")?.toString()).toBe("old");
    control.failInstalling = true;
    try {
      expect(() => files.save(PAGE, index("new"))).toThrow("the replacement could not be installed");
    } finally {
      control.failInstalling = false;
    }
    expect(files.read(PAGE, "")?.toString()).toBe("old");
    files.save(PAGE, index("newer"));
    expect(files.read(PAGE, "")?.toString()).toBe("newer");
  });

  it("keeps the old version when the new one is incomplete", () => {
    const files = new PublishedPageFiles(dir);
    files.save(PAGE, index("old"));
    expect(() => files.save(PAGE, [{ path: "style.css", data: Buffer.from("h1{}") }])).toThrow("the page has no index.html");
    expect(files.read(PAGE, "")?.toString()).toBe("old");
  });

  it("finds a complete page after a restart between the directory renames", () => {
    const files = new PublishedPageFiles(dir);
    files.save(PAGE, index("old"));
    const target = join(dir, PAGE);
    renameSync(target, `${target}.old`);

    const restarted = new PublishedPageFiles(dir);
    expect(restarted.has(PAGE)).toBe(true);
    expect(restarted.read(PAGE, "")?.toString()).toBe("old");
    expect(existsSync(`${target}.old`)).toBe(false);
    restarted.save(PAGE, index("new"));
    expect(restarted.read(PAGE, "")?.toString()).toBe("new");
  });

  it("keeps the installed version whole when a previous directory is left over", () => {
    const files = new PublishedPageFiles(dir);
    files.save(PAGE, [...index("old"), { path: "old.csv", data: Buffer.from("a,1") }]);
    const target = join(dir, PAGE);
    renameSync(target, `${target}.old`);
    const replacement = join(dir, "replacement");
    new PublishedPageFiles(replacement).save(PAGE, index("new"));
    renameSync(join(replacement, PAGE), target);
    const restarted = new PublishedPageFiles(dir);
    expect(restarted.read(PAGE, "")?.toString()).toBe("new");
    expect(restarted.read(PAGE, "old.csv")).toBeNull();
  });

  it("never reads a path outside the page's folder, including a Windows drive-absolute or drive-relative one", () => {
    const files = new PublishedPageFiles(dir);
    files.save(PAGE, index("old"));
    for (const path of ["../config.json", "..\\config.json", "sub/../../config.json", "C:/Windows/win.ini", "C:../x", "C:secret.txt", "/etc/passwd", "\\\\server\\share\\x"]) {
      expect(files.read(PAGE, path), path).toBeNull();
    }
  });

  it("removes an interrupted replacement's backup instead of reviving it later", () => {
    const files = new PublishedPageFiles(dir);
    files.save(PAGE, index("old"));
    const target = join(dir, PAGE);
    renameSync(target, `${target}.old`);

    new PublishedPageFiles(dir).remove(PAGE);
    const restarted = new PublishedPageFiles(dir);
    expect(restarted.has(PAGE)).toBe(false);
    expect(restarted.read(PAGE, "")).toBeNull();
    expect(existsSync(`${target}.old`)).toBe(false);
  });
});
