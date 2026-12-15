import { existsSync, unlinkSync } from "node:fs";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { CommandRunner, LocalVmTarget, Runtime } from "./container-computer.ts";

const choice = z.object({ path: z.string().min(1), editable: z.boolean() }).strict();
const stored = choice.extend({ identity: z.string() });
type Grant = z.infer<typeof stored>;
export type DesktopFolder = z.infer<typeof choice> & { destination: string };

function location(target: LocalVmTarget) {
  if (!target.botId || !/^[a-f0-9]{64}$/.test(target.label)) throw new Error("A dedicated desktop is required");
  return join(dirname(target.workspaceDir), target.label + ".folders.json");
}

export function hasDesktopFolderRecord(target: LocalVmTarget) {
  return existsSync(location(target));
}

export async function forgetDesktopFolders(
  target: LocalVmTarget, runner: CommandRunner,
  deletion?: { revalidate(): void; remove(): void; botExists(): boolean },
) {
  const saved = hasDesktopFolderRecord(target) ? await grants(target) : null;
  if (saved?.length) {
    if (!(await localDocker(runner))) throw new Error("Start local Docker before deleting this bot");
    const { stdout } = await runner("docker", ["ps", "-aq", "--filter", "name=^/" + target.containerName + "$"]);
    if (stdout.trim()) throw new Error("Remove this bot's private desktop before deleting the bot");
  }
  deletion?.revalidate();
  if (saved) unlinkSync(location(target));
  try {
    deletion?.remove();
  } catch (error) {
    if (saved && deletion?.botExists()) writeFileAtomic(location(target), JSON.stringify(saved), { mode: 0o600 });
    throw error;
  }
}

async function grants(target: LocalVmTarget): Promise<Grant[]> {
  const file = location(target);
  try {
    return stored.array().max(16).parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Cannot read the desktop folder choices");
  }
}

export async function savedFolders(target: LocalVmTarget) {
  return (await grants(target)).map(({ path, editable }) => ({ path, editable }));
}

function includesPath(parent: string, child: string) {
  const part = relative(parent, child);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

function safePath(path: string) {
  if (!isAbsolute(path) || path.trim() !== path || /[",\p{Cc}]/u.test(path)) return false;
  if (process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(path)) return false;
  if (process.platform !== "win32" && path.includes("\\")) return false;
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (process.platform === "win32") parts.shift();
  const first = parts[0]?.toLowerCase() ?? "";
  if (parts.length < 2 || parts.some(p => p.startsWith(".") || p.trim() !== p)) return false;
  if (first === "private") return parts[1] === "tmp" && parts.length > 2;
  if (/^(users|home|volumes|mnt|media)$/.test(first) && parts.length < 3) return false;
  return !/^(etc|dev|proc|sys|bin|lib|lib64|sbin|boot|run|var|usr|opt|root|system|applications|library|windows|program files( \(x86\))?|programdata)$/i.test(first);
}

async function validate(target: LocalVmTarget, folders: z.infer<typeof choice>[], previous: Grant[]) {
  const result: Grant[] = [];
  if (!folders.length) return result;
  const home = await realpath(homedir());
  const data = await realpath(dirname(dirname(target.workspaceDir)));
  for (const folder of folders) {
    if (!safePath(folder.path)) throw new Error("Choose a project folder");
    const path = await realpath(folder.path);
    const info = await lstat(folder.path, { bigint: true });
    const current = previous.find(grant => relative(grant.path, folder.path) === "" || relative(grant.path, path) === "");
    const identity = [info.dev, info.ino, info.birthtimeNs].join(":");
    if (!info.isDirectory() || !safePath(path) || includesPath(path, home) ||
        includesPath(data, path) || includesPath(path, data) ||
        (includesPath(home, path) && /^(library|appdata)$/i.test(relative(home, path).split(sep)[0] ?? "")) ||
        (current && (current.identity !== identity || current.path !== path))) {
      throw new Error("Choose an existing project folder again");
    }
    if (result.some(other => includesPath(other.path, path) || includesPath(path, other.path) ||
        other.identity === identity || basename(other.path).toLowerCase() === basename(path).toLowerCase())) {
      throw new Error("Choose separate folders with different names");
    }
    result.push({ path, editable: folder.editable, identity });
  }
  return result;
}

export async function saveDesktopFolders(target: LocalVmTarget, input: unknown, canSave = () => true) {
  const file = location(target);
  const folders = choice.array().max(16).parse(input);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const previous = await grants(target);
  const list = await validate(target, folders, previous);
  if (!canSave()) throw new Error("Desktop changed while validating folders");
  writeFileAtomic(file, JSON.stringify(list), { mode: 0o600 });
}

export async function localDocker(runner: CommandRunner) {
  const socket = /^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/;
  if (process.env.OMB_LOCAL_VM_PATH_MAP || (process.env.DOCKER_HOST && !socket.test(process.env.DOCKER_HOST))) return false;
  const host = (await runner("docker", [
    "context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}',
  ])).stdout.trim();
  return socket.test(host);
}

export async function desktopFolders(target: LocalVmTarget, runtime: Runtime, runner: CommandRunner): Promise<DesktopFolder[]> {
  if (!target.botId) return [];
  try {
    const list = await grants(target);
    if (!list.length) return [];
    if (runtime !== "docker" || !(await localDocker(runner))) throw new Error("Local Docker required");
    return (await validate(target, list, list)).map(({ path, editable }) => ({
      path, editable, destination: "/mnt/shared/" + basename(path),
    }));
  } catch {
    throw new Error("Check this bot's shared folders and local Docker before starting the desktop");
  }
}
