// A tool server's private configuration that is too long for one environment variable. Linux refuses a variable over
// 128 KB and Windows one over 32,767 characters, and Linux starts nothing whose arguments and environment come to more
// than about 2 MB, so a tool with a long program in its arguments would keep its engine, or its gate, from starting.
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The longest value left in one variable. */
export const PRIVATE_VALUE_MAX = 30_000;
/** What the variables of one engine may come to together before the longest of them move to files too. */
export const PRIVATE_VALUES_MAX = 300_000;

/** `json` under `name`, in as many variables as it needs: `name`, then `name_1`, `name_2` … A server's own process gets
 * these, so they only have to fit one by one. */
export function splitPrivateValue(name: string, json: string): Record<string, string> {
  if (Buffer.byteLength(json) <= PRIVATE_VALUE_MAX) return { [name]: json };
  // Plain ASCII without `$`: engines expand `${NAME}` in a server's environment, and a part may end anywhere.
  const text = json.replace(/[^\x20-\x7e]|\$/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const parts: Record<string, string> = {};
  for (let at = 0, part = 0; at < text.length; at += PRIVATE_VALUE_MAX, part++) parts[part ? `${name}_${part}` : name] = text.slice(at, at + PRIVATE_VALUE_MAX);
  return parts;
}

/** What `splitPrivateValue` split; empty when `name` is not set. */
export function joinPrivateValue(env: NodeJS.ProcessEnv, name: string): string {
  let text = env[name] ?? "";
  for (let part = 1; text && env[`${name}_${part}`] !== undefined; part++) text += env[`${name}_${part}`];
  return text;
}

const IN_FILE = "configFile";
/** One server's configuration, as Codex hands every server one shared environment: the only names that may move. */
const CONFIG_NAME = /^OMB_(?:GATE|REMOTE_MCP)_CONFIG_[a-f0-9]{64}$/;

/** What a configuration variable holds, itself or in the file it names. Throws when it cannot be read. */
export function readPrivateConfig(raw: string | undefined): unknown {
  const value: unknown = JSON.parse(raw ?? "");
  const file = value && typeof value === "object" ? (value as Record<string, unknown>)[IN_FILE] : undefined;
  return typeof file === "string" ? JSON.parse(readFileSync(file, "utf8")) : value;
}

const FOLDER = "omb-mcp-config-";
let folder: string | undefined;
const held = new Map<string, number>();

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/** Files of a server that was killed. A container's server has the same pid each time, so a folder with this one's that
 * this process did not make is an earlier one's. */
export function sweepPrivateConfigs(): void {
  let names: string[];
  try { names = readdirSync(tmpdir()); } catch { return; }
  for (const name of names) {
    const path = join(tmpdir(), name), pid = Number(/^omb-mcp-config-(\d+)-/.exec(name)?.[1]);
    if (!pid || path === folder || (pid !== process.pid && alive(pid))) continue;
    try {
      const found = lstatSync(path);
      if (found.isDirectory() && (!process.getuid || found.uid === process.getuid())) rmSync(path, { recursive: true, force: true });
    } catch {}
  }
}

/** This process's own folder: only this user can open it, and its name cannot be guessed. */
function ownFolder(): string {
  // A cleaner of the temporary folder may have taken it.
  if (folder === undefined || !existsSync(folder)) {
    sweepPrivateConfigs();
    if (folder === undefined) process.once("exit", () => { if (folder) try { rmSync(folder, { recursive: true, force: true }); } catch {} });
    folder = mkdtempSync(join(tmpdir(), `${FOLDER}${process.pid}-`));
  }
  return folder;
}

/** Whole or not at all: a half file under its own name would be taken for the configuration by the next launch. */
function writeWhole(file: string, value: string): void {
  const partial = `${file}.part`;
  try {
    writeFileSync(partial, value, { mode: 0o600 });
    renameSync(partial, file);
  } catch (error) {
    try { rmSync(partial, { force: true }); } catch {}
    throw error;
  }
}

export interface PrivateConfigFiles {
  /** What the engine's box must show it, read-only. */
  files: string[];
  /** Writes the files for the process `start` gives. They go when it ends, unless another one holds them too. */
  heldBy<T extends ChildProcess>(start: () => T): T;
}

/** Moves the configurations in `env` that are too long, one by one or together, to files. A file is named by what it
 * holds, so an edited tool changes the engine's environment and an unchanged one does not. Nothing is written yet. */
export function movePrivateConfigs(env: Record<string, string | undefined>): PrivateConfigFiles {
  const values = Object.entries(env).flatMap(([name, value]) => value !== undefined && CONFIG_NAME.test(name) ? [{ name, value, bytes: Buffer.byteLength(value) }] : [])
    .sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1));
  let left = values.reduce((sum, { bytes }) => sum + bytes, 0);
  const contents = new Map<string, string>();
  for (const { name, value, bytes } of values) {
    if (bytes <= PRIVATE_VALUE_MAX && left <= PRIVATE_VALUES_MAX) break;
    const file = join(ownFolder(), `${createHash("sha256").update(value).digest("hex")}.json`);
    contents.set(file, value);
    env[name] = JSON.stringify({ [IN_FILE]: file });
    left -= bytes;
  }
  return {
    files: [...contents.keys()],
    heldBy(start) {
      const mine: string[] = [];
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        for (const file of mine) {
          const others = (held.get(file) ?? 1) - 1;
          if (others > 0) { held.set(file, others); continue; }
          held.delete(file);
          try { rmSync(file, { force: true }); } catch {}
        }
      };
      try {
        for (const [file, value] of contents) {
          if (!existsSync(file)) writeWhole(file, value);
          held.set(file, (held.get(file) ?? 0) + 1);
          mine.push(file);
        }
        const child = start();
        child.once("exit", release).once("error", () => { if (!child.pid) release(); });
        return child;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
