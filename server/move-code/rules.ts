// What of a project's code a move carries, by name alone: no Git, no disk. Read where the bot leaves, and again where it
// arrives, which never takes the other side's word for a name or a link.
import { validRelative } from "../workspace-backup-paths.ts";

/** Why a project's code stays where it is while its bot moves. A page has a sentence for each. */
export const STAYS = ["none", "home", "shared", "layout", "submodules", "filters", "busy", "env", "links", "names", "tooLarge", "tooMuch", "tooMany", "ahead", "git", "gitThere", "noRoom", "unread"] as const;
export type Stays = (typeof STAYS)[number];

/** The code stays: a decision, not a failure. */
export class CodeStays extends Error {
  readonly why: Stays;
  readonly params: Record<string, string>;
  readonly detail: string | undefined;
  constructor(why: Stays, params: Record<string, string> = {}, detail?: string) {
    super(detail ?? `the code stays: ${why}`);
    this.why = why;
    this.params = params;
    this.detail = detail;
  }
}

const ENV = /\.envs?(?![a-z])|\.envrc(?![a-z])|^\.(?:flaskenv|dev\.vars)(?![a-z])/iu;
/** A template is made to be shared, and holds names without their values. */
const EXAMPLE = /(?:^|[._-])(?:example|sample|template|dist)$|^(?:example|sample|template)\.env$/iu;
/** Source code that is about an environment: `prod.env.js`, `vite.env.d.ts`, `app.env-utils.ts`. One with no name before it
 * is held back, and so is a shell script or a settings file, which may be the environment itself. */
const SOURCE = /^[^.].*\.envs?(?:[_-][\w-]+)?\.(?:[\w-]+\.)*(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|php|cs|swift|vue|svelte|md|mdx|html|css|snap|exs?|erl|hs|elm|clj|scala|dart|lua|jl|nix|sql|c|cc|cpp|cxx|h|hh|hpp|mm?|zig)$/iu;

/** An environment file, a copy of one, or a folder named like one: `.env`, `.env.local`, `.env copy`, `prod.env.bak`,
 * `.envrc`. */
export function envPath(path: string): boolean {
  return path.split("/").some((part) => ENV.test(part) && !EXAMPLE.test(part) && !SOURCE.test(part));
}

// Code points a Mac's older file system drops from a name, so `.g<U+200C>it` opens `.git` there.
const DROPPED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/** A name some system opens as a repository's own `.git`. */
export function gitName(part: string): boolean {
  const plain = part.replace(DROPPED, "").split(":")[0]!.replace(/[. ]+$/u, "").toLowerCase();
  return plain === ".git" || /^git~\d+$/u.test(plain);
}

const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/iu;
// eslint-disable-next-line no-control-regex
const NOT_ON_WINDOWS = /[<>:"|?*\\\u0000-\u001f]/u;

/** A path every place can hold: the workspace backup stops at any other, wherever the checkout is. */
export function portablePath(path: string): boolean {
  return validRelative(path) && path.split("/").every((part) => !gitName(part) && !DEVICE.test(part) && !NOT_ON_WINDOWS.test(part) && Buffer.byteLength(part) <= 255);
}

const folded = (path: string) => path.normalize("NFC").toUpperCase().toLowerCase();

/** The first path a disk that ignores case would mix up with another one, folders included; null when none. */
export function collision(paths: Iterable<string>): string | null {
  const seen = new Map<string, string>();
  for (const path of paths) {
    for (let end = path.indexOf("/"); ; end = path.indexOf("/", end + 1)) {
      const at = end < 0 ? path : path.slice(0, end);
      const key = folded(at), known = seen.get(key);
      if (known === undefined) seen.set(key, at);
      else if (known !== at) return path;
      if (end < 0) break;
    }
  }
  return null;
}

/** Whether a link at `path` stays inside the project. `..` only leads: after a name it would climb from wherever that name,
 * itself perhaps a link, really is. */
export function linkStaysInside(path: string, target: string): boolean {
  if (!target || target.length > 4096 || target.includes("\0") || /^[\\/]|^[a-z]:/iu.test(target)) return false;
  const parts = target.split(/[\\/]+/u).filter((part) => part && part !== ".");
  let up = 0;
  while (parts[up] === "..") up++;
  return up <= path.split("/").length - 1 && parts.slice(up).every((part) => part !== ".." && !gitName(part));
}

/** A branch or remote-tracking name that is one plain path of names, as a file under refs/ on any disk. */
export function safeRef(name: string): boolean {
  return name.length <= 200 && /^[^\s~^:?*[\\\u007f-]/u.test(name) && !/[\s~^:?*[\\\u007f]|\.\.|@\{|\/\/|\.lock(?:\/|$)/u.test(name)
    && name.split("/").every((part) => part && !part.startsWith(".") && !DEVICE.test(part) && !NOT_ON_WINDOWS.test(part) && !/[. ]$/u.test(part)) && name !== "@" && name !== "HEAD";
}

/** A remote's address with nothing secret in it, or null for one that names this disk or a program. */
export function plainRemote(url: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (!url || url.length > 2_000 || url.startsWith("-") || url.includes("::") || /[\s\u0000-\u001f\u007f]/u.test(url)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol) || !parsed.hostname || parsed.hostname.startsWith("-")) return null;
    parsed.password = "";
    // Over ssh the name says which account to sign in as; over http it may be a token.
    if (parsed.protocol !== "ssh:") parsed.username = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  }
  const scp = /^(?:([\w.-]+)@)?([\w.-]+|\[[0-9a-f:.]+\]):(?!\/\/)([^:?#]+)$/iu.exec(url);
  if (!scp || scp[2]!.startsWith("-") || scp[1]?.startsWith("-") || /^[a-z]:[\\/]/iu.test(url)) return null;
  return url;
}

/** A folder name for a project, from its own: letters every disk holds, never one of ours. */
export function projectName(name: string): string {
  const plain = name.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[.-]+|[. -]+$/gu, "").slice(0, 48).replace(/[. -]+$/u, "");
  return plain && !DEVICE.test(plain) && !gitName(plain) ? plain : "project";
}
