import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, createWorkspaceBackupSnapshot, EXCLUDED, omittedFromWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";
import { LINK_STATE_FILES, linkStateFile } from "./workspace-backup-policy.ts";

const PASSWORD = "correct horse battery staple";
const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-backup-link-state-")); scratch.push(path); return path; };
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const name of LINK_STATE_FILES) EXCLUDED.add(name);
});

const BOTS = [{ id: "bot", threadId: "t1", tasks: [{ threadId: "t1", title: "Plan" }] }];
const MAC = "11111111-1111-4111-8111-111111111111", CLOUD = "22222222-2222-4222-8222-222222222222";
/** My Cloud's own record of its link: it answers, and the computer it links is the one its backup is restored on. */
const cloudRecord = JSON.stringify({ v: 2, role: "acceptor", self: { id: CLOUD, name: "My Cloud" }, peers: { aaaaaaaa: { place: { id: MAC, name: "mac.local" }, bots: [], seenAt: 1 } }, threads: {}, work: {} });
/** The computer's own record: it asks My Cloud. */
const macRecord = JSON.stringify({ v: 2, role: "dialer", self: { id: MAC, name: "mac.local" }, origin: "https://cloud.example", token: "t".repeat(20), peers: { bbbbbbbb: { place: { id: CLOUD, name: "My Cloud" }, bots: [], seenAt: 1 } }, threads: {}, work: {} });

/** A Cloud's folder with its link's files beside the person's workspace. */
function cloudFolder(): string {
  const source = directory();
  writeFileSync(join(source, "bots.json"), JSON.stringify(BOTS));
  writeFileSync(join(source, "groups.json"), "[]");
  writeFileSync(join(source, "bot-link.json"), cloudRecord);
  for (const name of ["bot-link-ended.json", "bot-link-rooms.json", "bot-link-commands.json"]) writeFileSync(join(source, name), "[]");
  mkdirSync(join(source, "bot-link-files", "aaaaaaaa"), { recursive: true });
  writeFileSync(join(source, "bot-link-files", "aaaaaaaa", "waiting.bin"), "a file waiting to cross");
  return source;
}

/** A backup made by a release whose exclusion list did not name the link's files. Made on this thread, not in the
 * backup worker, whose own copy of the list this test cannot change. */
async function olderBackup(source: string) {
  for (const name of LINK_STATE_FILES) EXCLUDED.delete(name);
  try { return await createWorkspaceBackupSnapshot(source, { password: PASSWORD }); } finally { for (const name of LINK_STATE_FILES) EXCLUDED.add(name); }
}

async function restore(archive: string, target: string) {
  const staged = await stageWorkspaceBackup(target, archive, { password: PASSWORD });
  commitPendingWorkspaceRestore(target, staged.id);
  return applyPendingWorkspaceRestore(target);
}

/** The computer a Cloud's backup comes home to, with its own link to that Cloud. */
function macFolder(): string {
  const target = directory();
  writeFileSync(join(target, "bot-link.json"), macRecord);
  writeFileSync(join(target, "bot-link-commands.json"), "the computer's own grants");
  return target;
}

describe("a place's link to the person's other places in a workspace backup", () => {
  it("is named by the top folder entry of a path only", () => {
    for (const name of [...LINK_STATE_FILES, "BOT-LINK.JSON", "bot-link-files/aaaaaaaa/waiting.bin"]) expect(linkStateFile(name), name).toBe(true);
    for (const name of ["workspaces/bot/bot-link.json", "bot-link.json.bak", "bot-links.json"]) expect(linkStateFile(name), name).toBe(false);
  });

  it("is never carried by a backup, and a restore keeps the destination's own link in place", async () => {
    for (const name of [...LINK_STATE_FILES, "bot-link-files/aaaaaaaa/waiting.bin"]) expect(omittedFromWorkspaceBackup(name), name).toBe(true);
    const exported = await createWorkspaceBackup(cloudFolder(), { password: PASSWORD });
    const target = macFolder();
    const result = await restore(exported.path, target);
    expect(result).toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))).toEqual(BOTS);
    expect(readFileSync(join(target, "bot-link.json"), "utf8"), "the computer's own record, not My Cloud's").toBe(macRecord);
    expect(readFileSync(join(target, "bot-link-commands.json"), "utf8")).toBe("the computer's own grants");
    for (const name of ["bot-link-ended.json", "bot-link-rooms.json", "bot-link-files"]) expect(existsSync(join(target, name)), name).toBe(false);
    expect(existsSync(join(result.safetyCopyPath!, "data", "bot-link.json")), "kept in place, not moved aside").toBe(false);
  });

  it("restores a backup an older release made with them, installing none of them", async () => {
    const exported = await olderBackup(cloudFolder());
    expect(exported.summary.files, "the older backup carries the link's five files beside bots.json and groups.json").toBe(7);
    const target = macFolder();
    const result = await restore(exported.path, target);
    expect(result, "the validator lets the entries through instead of refusing the archive").toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))).toEqual(BOTS);
    expect(readFileSync(join(target, "bot-link.json"), "utf8")).toBe(macRecord);
    expect(readFileSync(join(target, "bot-link-commands.json"), "utf8")).toBe("the computer's own grants");
    for (const name of ["bot-link-ended.json", "bot-link-rooms.json", "bot-link-files"]) expect(existsSync(join(target, name)), name).toBe(false);
  });

  it("restores an older backup with them on a destination that has no link", async () => {
    const exported = await olderBackup(cloudFolder());
    const target = directory();
    expect(await restore(exported.path, target)).toMatchObject({ restored: true });
    for (const name of LINK_STATE_FILES) expect(existsSync(join(target, name)), name).toBe(false);
  });

  it("a server still starts over the journal of a restore an older release made, which moved them", async () => {
    const exported = await createWorkspaceBackup(cloudFolder(), { password: PASSWORD });
    const target = macFolder();
    expect(await restore(exported.path, target)).toMatchObject({ restored: true });
    const journal = join(target, ".backups", "restore-journal.json");
    const kept = JSON.parse(readFileSync(journal, "utf8")) as { existing: string[]; incoming: string[] };
    writeFileSync(journal, JSON.stringify({ ...kept, existing: [...kept.existing, "bot-link.json"].sort(), incoming: [...kept.incoming, "bot-link.json", "bot-link-files"].sort() }));
    expect(applyPendingWorkspaceRestore(target)).toEqual({ restored: false });
  });

  it("rolls back a restore an older release left half done, putting the destination's own link back", () => {
    const id = "44444444-4444-4444-8444-444444444444", target = directory();
    const stage = join(target, ".backups", id, "apply", "data"), saved = join(target, ".backups", `safety-${id}`, "data");
    mkdirSync(stage, { recursive: true });
    mkdirSync(saved, { recursive: true });
    writeFileSync(join(saved, "bot-link.json"), macRecord);
    writeFileSync(join(target, "bot-link.json"), cloudRecord);
    writeFileSync(join(target, ".backups", "restore-journal.json"), JSON.stringify({ id, phase: "applying", existing: ["bot-link.json"], incoming: ["bot-link.json"] }));
    expect(applyPendingWorkspaceRestore(target)).toMatchObject({ restored: false, rolledBack: true });
    expect(readFileSync(join(target, "bot-link.json"), "utf8")).toBe(macRecord);
    expect(readFileSync(join(stage, "bot-link.json"), "utf8")).toBe(cloudRecord);
  });
});

describe("the MausBot MCP link in a workspace backup", () => {
  it("carries the addresses of links turned off, never the secret, and a restore keeps the destination's own secret", async () => {
    expect(omittedFromWorkspaceBackup("grok-connector-key")).toBe(true);
    expect(omittedFromWorkspaceBackup("grok-connector-ended.json")).toBe(false);
    const source = cloudFolder();
    writeFileSync(join(source, "grok-connector-key"), `${"c".repeat(43)}\n`);
    writeFileSync(join(source, "grok-connector-ended.json"), JSON.stringify({ v: 1, keys: ["turned-off-on-my-cloud"] }));
    const exported = await createWorkspaceBackup(source, { password: PASSWORD });
    const target = macFolder();
    writeFileSync(join(target, "grok-connector-key"), `${"m".repeat(43)}\n`);
    expect(await restore(exported.path, target)).toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "grok-connector-ended.json"), "utf8")), "a turned-off link stays off on the computer it comes home to").toEqual({ v: 1, keys: ["turned-off-on-my-cloud"] });
    expect(readFileSync(join(target, "grok-connector-key"), "utf8").trim(), "the computer's own secret stays").toBe("m".repeat(43));
  });
});
