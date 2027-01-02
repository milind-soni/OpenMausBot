// For the tests of moving a project's code: a repository to carry, the trip itself, and what a folder is to the byte.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { arrivingPack, place, stage, thereFacts, type Placed } from "./place.ts";
import { packProject, readProject, type CodeLimits, type Manifest } from "./project.ts";
import { CodeStays } from "./rules.ts";

export const BOT = "bot-1";
/** Git's settings are the repository's alone, here and in the code under test, which reads the person's too: Git for Windows
 * comes with line endings of its own. For the servers a test starts as well. */
export const PLAIN_GIT = { GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
Object.assign(process.env, PLAIN_GIT);
const WHO = { GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };

export const run = (folder: string, ...args: string[]) => execFileSync("git", args, { cwd: folder, env: { ...process.env, ...WHO }, encoding: "utf8", windowsHide: true, timeout: 60_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
export const put = (folder: string, path: string, body: string | Buffer, mode?: number) => { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), body, mode ? { mode } : {}); };
export const commit = (folder: string, message = "change") => { run(folder, "add", "-A"); run(folder, "commit", "-q", "-m", message); return run(folder, "rev-parse", "HEAD").trim(); };

export function temporary(): { root: string; folder(name: string): string; remove(): void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omb-move-code-")));
  return { root, folder: (name) => { const path = join(root, name); mkdirSync(path, { recursive: true }); return path; }, remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }) };
}

export function repository(folder: string): string {
  mkdirSync(folder, { recursive: true });
  run(folder, "init", "-q", "-b", "main");
  put(folder, "a.txt", "one\n");
  put(folder, "gone.txt", "gone\n");
  put(folder, "old/name.txt", "a file long enough to be seen as the same one after its name changes\n");
  put(folder, "picture.bin", Buffer.from([0, 1, 2, 255, 13, 10, 0]));
  commit(folder, "first");
  return folder;
}

/** Everything in a folder, the Git data included, to the byte and the time it was written. */
export function digest(folder: string): string {
  const hash = createHash("sha256");
  const walk = (path: string, name: string) => {
    const info = lstatSync(path, { bigint: true });
    hash.update(`${name}\0${info.mode}\0${info.mtimeNs}\0${info.size}\0`);
    if (info.isDirectory()) for (const entry of readdirSync(path).sort()) walk(join(path, entry), `${name}/${entry}`);
    else hash.update(info.isSymbolicLink() ? readlinkSync(path) : readFileSync(path));
  };
  walk(folder, "");
  return hash.digest("hex");
}

/** What Git says of a checkout: its commit, branch, index and files. */
export const state = (folder: string) => ({ head: run(folder, "rev-parse", "HEAD").trim(), branch: run(folder, "rev-parse", "--abbrev-ref", "HEAD").trim(), index: run(folder, "ls-files", "-s"), status: run(folder, "status", "--porcelain=v1", "-uall") });

export interface Trip { from: string; dataDir: string; id?: string; others?: Array<{ name: string; folder: string }>; limits?: CodeLimits; home?: string; back?: string | null; cwd?: string; othersThere?: Trip["others"] }

let trips = 0;
/** Carries a project to a data folder, as a move does. */
export async function carry({ from, dataDir, id = `trip-${++trips}`, others, limits, home = join(dataDir, "nobody"), back = null, cwd, othersThere }: Trip): Promise<Placed & { manifest: Manifest }> {
  const there = await thereFacts(dataDir, BOT, cwd), folder = mkdtempSync(join(realpathSync(tmpdir()), "omb-move-read-"));
  try {
    const project = await readProject({ folder: from, scratch: join(folder, "read"), there, home, ...(others ? { others } : {}), ...(limits ? { limits } : {}) });
    const pack = join(folder, "pack"), made = await packProject(project, pack, limits);
    copyFileSync(pack, await arrivingPack(dataDir, BOT, id, made.sha256));
    await stage(dataDir, BOT, id, project.manifest, made);
    const placed = await place(dataDir, BOT, id, back, othersThere);
    if (!placed) throw new Error("nothing was placed");
    return { ...placed, manifest: project.manifest };
  } finally { rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); }
}

export const stays = async (trip: Trip): Promise<string> => {
  try { await carry(trip); return "went"; } catch (error) { if (error instanceof CodeStays) return error.why; throw error; }
};
