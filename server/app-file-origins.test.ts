import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createAppFileOrigins, sha256Of, underAppFiles, unattendedRun } from "./app-file-origins.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const root = () => { const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "app-file-origins-"))); dirs.push(dir); return dir; };

describe("files an app gave", () => {
  it("are known by where they are, and by their bytes once moved or renamed, also after a restart", () => {
    const data = root();
    const saved = join(data, "task-workspaces", "b1", "t1", "inbox", "apps", "google-drive", "google-drive-0a1b2c3d.pdf");
    mkdirSync(join(saved, ".."), { recursive: true });
    writeFileSync(saved, "%PDF report");
    const origins = createAppFileOrigins({ file: join(data, "app-file-origins.json") });
    expect(origins.cameFromApp(saved)).toBe(true);
    const moved = join(data, "task-workspaces", "b1", "t1", "report-final.pdf");
    writeFileSync(moved, "%PDF report");
    expect(origins.cameFromApp(moved, sha256Of(Buffer.from("%PDF report")))).toBe(false);
    origins.record(sha256Of(Buffer.from("%PDF report")));
    const again = createAppFileOrigins({ file: join(data, "app-file-origins.json") });
    expect(again.cameFromApp(moved, sha256Of(Buffer.from("%PDF report")))).toBe(true);
    expect(again.cameFromApp(moved, sha256Of(Buffer.from("%PDF report, edited")))).toBe(false);
  });

  it("count only a conversation's inbox/apps, in any letter case on Windows", () => {
    expect(underAppFiles("/data/projects/inbox/apps/f.pdf", "linux")).toBe(false);
    expect(underAppFiles("C:\\Data\\Task-Workspaces\\b1\\t1\\INBOX\\Apps\\f.pdf", "win32")).toBe(true);
  });

  // A link to a file needs extra rights on Windows.
  it.skipIf(process.platform === "win32")("are known through a link that leads into inbox/apps", () => {
    const data = root();
    const apps = join(data, "task-workspaces", "b1", "t1", "inbox", "apps");
    mkdirSync(apps, { recursive: true });
    writeFileSync(join(apps, "f.pdf"), "x");
    symlinkSync(join(apps, "f.pdf"), join(data, "shortcut.pdf"));
    expect(underAppFiles(join(data, "shortcut.pdf"))).toBe(true);
  });

  it("tells a run nobody watches from one a person started", () => {
    expect(unattendedRun({ script: true, unattended: false, run: null })).toBe(true);
    expect(unattendedRun({ script: false, unattended: true, run: null })).toBe(true);
    expect(unattendedRun({ script: false, unattended: false, run: { manual: false } })).toBe(true);
    expect(unattendedRun({ script: false, unattended: false, run: { manual: true } })).toBe(false);
    expect(unattendedRun({ script: false, unattended: false, run: { manual: false, byPerson: true } })).toBe(false);
    expect(unattendedRun({ script: false, unattended: false, run: null })).toBe(false);
  });
});
