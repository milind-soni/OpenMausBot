// Git as a move of a project's code runs it: never with the person's or the repository's own programs. The environment and
// the overrides are git/working-copy-state.ts's; here a call can also take input, write a file, and work in a repository
// of the move's own beside another folder's files.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { existsSync } from "node:fs";

import { gitEnvironment, gitIsRecentEnough, STATIC_OVERRIDES } from "../git/working-copy-state.ts";
import { OWN_GROUP, stopGroup } from "../group-exec.ts";

export class GitFailed extends Error {
  readonly exit: number | null;
  constructor(message: string, exit: number | null = null) { super(message); this.exit = exit; }
}

export interface GitWhere {
  /** Where the command runs; Git never looks for a repository above it. */
  cwd: string;
  gitDir?: string;
  workTree?: string;
  /** `key=value`, on top of the fixed overrides. */
  config?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** The time every call shares ends then (ms since the epoch). */
  until: number;
}
export interface GitCall {
  input?: string | Buffer | { file: string };
  /** Exit codes besides 0 that are an answer. */
  allow?: readonly number[];
  /** Writes stdout there instead of answering it, up to `max` bytes. */
  into?: { file: string; max: number };
  /** Told the process it runs as. */
  started?(pid: number): void;
}
/** `said`: what it said beside its answer, such as a folder it could not open and left out. */
export interface GitAnswer { exit: number; out: Buffer; size: number; sha256: string; said: string }

/** A stopped command that never says it ended, as when something it started still holds its output, is given up on then. */
const GIVE_UP_MS = 5_000;

const MAX_ANSWER = 256 * 1024 * 1024;

export class TooMuch extends Error {}

export function git(where: GitWhere, args: readonly string[], { input, allow = [], into, started }: GitCall = {}): Promise<GitAnswer> {
  return new Promise((resolve, reject) => {
    const left = where.until - Date.now();
    if (left <= 0) return reject(new GitFailed("git did not answer in time"));
    const child = spawn("git", ["--no-pager", "--no-optional-locks", ...[...STATIC_OVERRIDES, "core.safecrlf=false", "advice.detachedHead=false", "core.longpaths=true", ...(where.config ?? [])].flatMap((pair) => ["-c", pair]), ...args], {
      cwd: where.cwd, stdio: ["pipe", "pipe", "pipe"], ...OWN_GROUP,
      env: { ...gitEnvironment(where.cwd), ...(where.gitDir ? { GIT_DIR: where.gitDir } : {}), ...(where.workTree ? { GIT_WORK_TREE: where.workTree } : {}), ...where.env },
    });
    if (child.pid) started?.(child.pid);
    const hash = createHash("sha256"), chunks: Buffer[] = [], file = into ? createWriteStream(into.file, { mode: 0o600 }) : null;
    let size = 0, said = "", failed: Error | null = null;
    let given: ReturnType<typeof setTimeout> | undefined;
    const fail = (error: Error) => {
      failed ??= error;
      stopGroup(child, 0);
      given ??= setTimeout(() => { clearTimeout(timer); for (const end of [child.stdin, child.stdout, child.stderr, file]) end?.destroy(); child.unref(); reject(failed!); }, GIVE_UP_MS);
    };
    const timer = setTimeout(() => fail(new GitFailed(`git ${args[0]} did not answer in time`)), left);
    file?.on("error", (error) => fail(error));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > (into?.max ?? MAX_ANSWER)) { fail(new TooMuch(`git ${args[0]} answered more than it may`)); return; }
      if (!file) { chunks.push(chunk); return; }
      hash.update(chunk);
      if (!file.write(chunk)) { child.stdout.pause(); file.once("drain", () => child.stdout.resume()); }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (said.length < 4_000) said += chunk; });
    // A command that stops reading early says why by its exit.
    child.stdin.on("error", () => {});
    if (input && typeof input === "object" && "file" in input) createReadStream(input.file).on("error", (error) => fail(error)).pipe(child.stdin);
    else child.stdin.end(input);
    child.once("error", (error) => { clearTimeout(timer); clearTimeout(given); file?.destroy(); reject(new GitFailed(`git could not run: ${error.message}`)); });
    child.once("close", (exit) => {
      clearTimeout(timer);
      clearTimeout(given);
      const end = () => {
        if (failed) return reject(failed);
        if (exit === null || (exit !== 0 && !allow.includes(exit))) return reject(new GitFailed(`git ${args[0]} failed: ${said.trim().split("\n").at(-1) || `exit ${exit}`}`, exit));
        resolve({ exit, out: Buffer.concat(chunks), size, sha256: file ? hash.digest("hex") : "", said });
      };
      if (file && !file.destroyed) file.end(end); else end();
    });
  });
}

export const text = (answer: GitAnswer) => answer.out.toString("utf8").trim();

/** The parts of a NUL-separated listing; a name that is not UTF-8 can't be named to the other place. */
export function parts(answer: GitAnswer): string[] {
  if (!answer.out.length) return [];
  const said = new TextDecoder("utf-8", { fatal: true }).decode(answer.out);
  return (said.endsWith("\0") ? said.slice(0, -1) : said).split("\0");
}

/** On a Mac without the developer tools `git` is a stub that opens an installer window: it is never started there. */
async function onlyAStub(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const found = (process.env.PATH ?? "").split(delimiter).map((folder) => join(folder, "git")).find((path) => existsSync(path));
  if (found !== "/usr/bin/git") return false;
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", ...OWN_GROUP });
    child.once("error", () => resolve(true));
    child.once("close", (exit) => resolve(exit !== 0));
  });
}

export type GitState = "ok" | "missing" | "old";

/** Whether this computer's Git can carry a project: 2.36 or later, as anything older would not take every override. */
export async function gitState(): Promise<GitState> {
  if (await onlyAStub()) return "missing";
  try { return gitIsRecentEnough(text(await git({ cwd: homedir(), until: Date.now() + 15_000 }, ["version"]))) ? "ok" : "old"; } catch { return "missing"; }
}

/** The settings of `gitDir` as its person's Git has them, their own files included: read as data, never put in effect. */
export async function readConfig(where: GitWhere): Promise<Map<string, string[]>> {
  const own = Object.fromEntries(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME"].map((name) => [name, process.env[name]]));
  const settings = new Map<string, string[]>();
  for (const entry of parts(await git({ ...where, env: { ...where.env, ...own } }, ["config", "--list", "--includes", "-z"]))) {
    const cut = entry.indexOf("\n"), key = cut < 0 ? entry : entry.slice(0, cut), value = cut < 0 ? "true" : entry.slice(cut + 1);
    settings.set(key, [...(settings.get(key) ?? []), value]);
  }
  return settings;
}
