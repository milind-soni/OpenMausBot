import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { containerRunArgs, dockerWorkspaceMountIsSafe, perBotLocalVmTarget, SHARED_LOCAL_VM_TARGET } from "./container-computer.ts";
import { desktopFolders, forgetDesktopFolders, hasDesktopFolderRecord, saveDesktopFolders, savedFolders } from "./local-vm-folders.ts";

const roots: string[] = [];
const local = async () => ({ stdout: "unix:///var/run/docker.sock" });
function fixture() {
  const base = process.platform === "win32" ? homedir() : process.platform === "darwin" ? "/tmp" : tmpdir();
  const root = realpathSync.native(mkdtempSync(join(base, "vm-folders-")));
  roots.push(root);
  vi.stubEnv("DOCKER_HOST", process.platform === "win32" ? "npipe:////./pipe/test-docker" : "unix:///tmp/test-docker.sock");
  vi.stubEnv("OMB_LOCAL_VM_PATH_MAP", undefined);
  const target = { ...perBotLocalVmTarget("test"), workspaceDir: join(root, "data", "vm-homes", "bot") };
  const path = join(root, "Notes");
  const output = join(root, "Work in progress");
  for (const dir of [path, output, target.workspaceDir]) mkdirSync(dir, { recursive: true });
  const choices = [{ path, editable: false }, { path: output, editable: true }];
  return { target, choices, path, output };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

it("recreates only this bot's chosen mounts with the exact source, destination and write access", async () => {
  const { target, choices, path, output } = fixture();
  await saveDesktopFolders(target, choices.map(folder => ({ ...folder, path: folder.path.replaceAll("\\", "/") })));
  expect(await savedFolders(target)).toEqual(choices);
  expect(await savedFolders({ ...target, label: perBotLocalVmTarget("other").label })).toEqual([]);
  expect(await desktopFolders(SHARED_LOCAL_VM_TARGET, "docker", local)).toEqual([]);
  const folders = await desktopFolders(target, "docker", local);
  expect(await desktopFolders({ ...target }, "docker", local)).toEqual(folders);
  const args = containerRunArgs("docker", "fake", target, undefined, folders);
  expect(args).toContain(`type=bind,source=${folders[0]!.path},target=/mnt/shared/Notes,bind-recursive=disabled,readonly`);
  expect(args).toContain(`type=bind,source=${folders[1]!.path},target=/mnt/shared/Work in progress,bind-recursive=disabled`);
  expect(containerRunArgs("docker", "fake", target).join(" ")).not.toContain(path);
  const mounts = [
    { Type: "bind", Source: folders[1]!.path, Destination: "/mnt/shared/Work in progress", RW: true },
    { Type: "bind", Source: target.workspaceDir, Destination: "/home/cua/workspace", RW: true },
    { Type: "bind", Source: folders[0]!.path, Destination: "/mnt/shared/Notes", RW: false },
  ];
  const safe = (list: typeof mounts) => dockerWorkspaceMountIsSafe(list, process.platform, target.workspaceDir, folders);
  expect(safe(mounts)).toBe(true);
  for (const change of [{ RW: true }, { Source: output }, { Destination: "/mnt/shared/Other" }, { Type: "volume" }]) {
    expect(safe([...mounts.slice(0, 2), { ...mounts[2]!, ...change }])).toBe(false);
  }
  expect(safe(mounts.slice(1))).toBe(false);
  expect(safe([...mounts, mounts[1]!])).toBe(false);
  await expect(desktopFolders(target, "podman", local)).rejects.toThrow();
  await expect(desktopFolders(target, "docker", async () => ({ stdout: "ssh://remote" }))).rejects.toThrow();
});

it("refuses sensitive and overlapping shares without replacing the previous list", async () => {
  const { target, choices, path } = fixture();
  await saveDesktopFolders(target, choices);
  const saved = await savedFolders(target);
  await expect(saveDesktopFolders(target, [], () => false)).rejects.toThrow();
  for (const denied of [parse(path).root, homedir(), target.workspaceDir, "relative", "/etc", join(path, "missing")]) {
    await expect(saveDesktopFolders(target, [{ path: denied, editable: true }])).rejects.toThrow();
  }
  const child = join(path, "nested");
  mkdirSync(child);
  await expect(saveDesktopFolders(target, [...choices, { path: child, editable: true }])).rejects.toThrow();
  await expect(saveDesktopFolders(target, [...choices, ...choices])).rejects.toThrow();
  await expect(saveDesktopFolders(target, [{ path, editable: "false" }])).rejects.toThrow();
  await expect(saveDesktopFolders(SHARED_LOCAL_VM_TARGET, choices)).rejects.toThrow();
  expect(await savedFolders(target)).toEqual(saved);
  await expect(forgetDesktopFolders(target, async (_, args) => ({ stdout: args[0] === "ps" ? "existing" : "unix:///tmp/test.sock" }))).rejects.toThrow();
  expect(await savedFolders(target)).toEqual(saved);
  await forgetDesktopFolders(target, async (_, args) => ({ stdout: args[0] === "ps" ? "" : "unix:///tmp/test.sock" }));
  expect(await savedFolders(target)).toEqual([]);
  expect(existsSync(path)).toBe(true);
});

it("refuses replacement directories and symlinks on rebuild but still allows revocation", async () => {
  const { target, choices, path, output } = fixture();
  await saveDesktopFolders(target, choices);
  renameSync(path, path + "-old");
  mkdirSync(path);
  await expect(saveDesktopFolders(target, choices)).rejects.toThrow();
  await expect(desktopFolders(target, "docker", local)).rejects.toThrow();
  rmSync(path, { recursive: true });
  symlinkSync(output, path, "junction");
  await expect(desktopFolders(target, "docker", local)).rejects.toThrow();
  await expect(saveDesktopFolders(target, choices.slice(0, 1))).rejects.toThrow();
  await saveDesktopFolders(target, []);
  expect(await desktopFolders(target, "docker", local)).toEqual([]);
});

it("removes a cleared list without Docker", async () => {
  const { target } = fixture();
  await saveDesktopFolders(target, []);
  const offline = vi.fn(async () => { throw new Error("offline"); });
  await forgetDesktopFolders(target, offline);
  expect(offline).not.toHaveBeenCalled();
  expect(hasDesktopFolderRecord(target)).toBe(false);
});

it("retains the original choices if the final deletion check refuses", async () => {
  const { target, choices } = fixture();
  await saveDesktopFolders(target, choices);
  const remove = vi.fn();
  const runner = async (_: string, args: string[]) => ({ stdout: args[0] === "ps" ? "" : "unix:///tmp/test.sock" });
  await expect(forgetDesktopFolders(target, runner, {
    revalidate: () => { throw new Error("stale"); }, remove, botExists: () => true,
  })).rejects.toThrow("stale");
  expect(remove).not.toHaveBeenCalled();
  expect(await savedFolders(target)).toEqual(choices);
});

it.each([true, false])("restores choices on failure only when the bot still exists (exists: %s)", async (exists) => {
  const { target, choices } = fixture();
  await saveDesktopFolders(target, choices);
  const runner = async (_: string, args: string[]) => ({ stdout: args[0] === "ps" ? "" : "unix:///tmp/test.sock" });
  await expect(forgetDesktopFolders(target, runner, {
    revalidate: () => {}, remove: () => { throw new Error("storage"); }, botExists: () => exists,
  })).rejects.toThrow("storage");
  expect(hasDesktopFolderRecord(target)).toBe(exists);
  expect(await savedFolders(target)).toEqual(exists ? choices : []);
});

it("recognizes an existing grant after normalizing its path", async () => {
  const { target, choices, path } = fixture();
  await saveDesktopFolders(target, choices);
  renameSync(path, path + "-old");
  mkdirSync(path);
  await expect(saveDesktopFolders(target, [{ path: path + "/", editable: true }])).rejects.toThrow();
});
