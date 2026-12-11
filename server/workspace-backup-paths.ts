import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { escapeAttribute, splitTranscriptAttachments } from "../src/lib/composer-attachments.ts";
import { LINK_STATE_FILES } from "./workspace-backup-policy.ts";
import type { WorkspaceLeftBehind } from "../shared/workspace-backup.ts";

const PATH_KEYS = new Set(["cwd", "pinnedCwd", "workspace", "configDir", "profileDirectory", "agentDir", "dataDir", "home", "cli", "path", "filePath", "localPath"]);
const FOLDER_KEYS = new Set(["cwd", "pinnedCwd"]);
const FILE_KEYS = new Set(["path", "filePath", "localPath"]);
const MAX_LEFT_BEHIND = 20;
/** Top-level workspace entries a backup never carries. */
export const EXCLUDED = new Set([ // exported so a test can add a name that a later release excludes
  ".backups", "tools", "browser", "agent-browser-profiles", "cache", ".cache", "tmp", ".tmp", "dist-native", "tunnel-runtime", "evidence",
  // Per-turn rewind snapshots (checkpoints.ts): shadow-git history, not user data; taken again after restore.
  "checkpoints",
  ".openmausbot-server-child", "environment-id", "sessions.json", "tunnel-account.json",
  "team-computers.json", ...LINK_STATE_FILES, // this place's links to the person's other places (workspace-backup-policy.ts linkStateFile)
  // Slack messages a Cloud took from the Admin (team-slack.ts): this machine's own, of no use anywhere else.
  "team-slack-messages.json", "team-direct",
  "openmausbot-server.lease", "box-create-requests.lock", "messages.db-wal", "messages.db-shm",
  "runtime.db-wal", "runtime.db-shm", "registry.db", "registry.db-wal", "registry.db-shm", "registry.db-journal", "registry.generation", "registry-history.json", "bots.before-rows.json", "groups.before-rows.json", "registry-backups", // thread rows and their copies (workspace-backup-policy.ts threadRowsFile)
  "decider-log",
  "cloud-owner.json", "cloud-limits.json", // this Cloud's owner, and the limits its Admin set for it (host/cloud-turn-cap.ts)
  "sync",
  // "Also use my Claude Code skills": a link to the person's own ~/.claude/skills, made again on each turn.
  "claude-user-skills",
  // The bot box's live sockets and seccomp filter (bot-box/box.ts), made again each time the server starts.
  "box",
  // This machine's own, made again as it is used: the processes its servers started (engine-records.ts), stopped by its next start, the port it bound (listen-url.ts), engines started ahead (engine-prestart-saved.ts, prepared-threads.ts) and cached tool lists (mcp-list-cache.ts).
  "engine-runs", "listen-url.json", "engine-launches.json", "prepared-threads.json", "mcp-lists",
  // Deleted and idle conversations' dependency trees on their way out, what the orphan sweep has seen on this disk and
  // what the idle reclaim shed (host/conversation-folder-cleanup.ts, host/orphan-sweep.ts, host/idle-reclaim.ts).
  ".removing", "orphan-sweep.json", "idle-reclaim.json",
  // A Team Cloud's engine homes (engine-homes/layout.ts): CLI login homes, each audience's own transcripts and the held
  // folder, which no admin reads.
  "engine-homes",
  "waits.json",
  // The data folder's format marker (data-format.ts) describes the folder it is in. Carried into a server older than the
  // one that wrote it, it would stop that server on every start; the destination keeps its own.
  "data-format.json",
  // The doctor's copies of what it repaired, and the version it last ran for (doctor/backup.ts, doctor/start.ts): this
  // folder's own history, and copies of files a backup already holds.
  "doctor-backups", "doctor-state.json",
  // A Cloud server's database copies for its own backup of the volume (cloud-backup-stage.ts), removed when it is packed.
  "backup-stage",
]);
/** Standing instructions and memory, which name paths in prose. */
export const INSTRUCTION_FILE = /^(?:bots\/[^/]+\/SOUL\.md|workspaces\/[^/]+\/(?:MEMORY\.md|memory\/.+\.md))$/;
const WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;
const WINDOWS_PATH = /(?<![\w\\/])(?:[A-Za-z]:|\\\\[^\s"'`<>|\\/]+)[\\/][^\s"'`<>|]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

export function validRelative(path: string): boolean {
  return !!path && path.length <= 4096 && !isAbsolute(path) && !/[\\\0:]/.test(path) &&
    path.split("/").every((part) => !!part && part !== "." && part !== ".." && !/[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const windowsPath = (path: string) => WINDOWS_ROOT.test(path);
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Paths only move between computers of the same kind: no archive name rules, just no traversal. */
const sameKindRelative = (path: string) => !path.includes("\0") && path.split("/").every((part) => !!part && part !== "." && part !== "..");

export function restorePaths(source: string, destination: string, validSuffix: (path: string) => boolean = validRelative) {
  const windows = windowsPath(source);
  const crossing = windows !== windowsPath(destination);
  const root = source.replaceAll("\\", "/").replace(/\/$/, "");
  const fold = (text: string) => windows ? text.toLowerCase() : text;
  const separators = windows ? "[\\\\/]+" : "/+";
  const name = windows ? "[^\\s\"'`<>|\\\\/]+" : "[^\\s\"'`<>|/]+";
  const mention = new RegExp(`(?<![\\w.\\\\/-])${root.split("/").map(literal).join(separators)}((?:${separators}${name})*(?:${separators})?)(?=[.,;:!?)\\]}]*(?:[\\s"'\`<>|]|$))`, windows ? "gi" : "g");
  const runs = new RegExp(separators, "g");
  const separator = windowsPath(destination) ? "\\" : "/";
  const left = new Map<string, string>();
  const bots = new Set<string>();

  const inside = (value: string): string | null => {
    const normalized = value.replaceAll("\\", "/");
    if (fold(normalized.slice(0, root.length)) !== fold(root)) return null;
    if (normalized.length === root.length) return "";
    return normalized[root.length] === "/" ? normalized.slice(root.length + 1) : null;
  };
  const rebase = (value: string): string => {
    const suffix = inside(value);
    if (suffix === null || (suffix && !validSuffix(suffix))) return value;
    return suffix ? join(destination, suffix) : destination;
  };
  const foreign = (value: string) => crossing && inside(value) === null && (windows ? windowsPath(value) : value.startsWith("/"));
  const leave = (path: string) => {
    const key = fold(path.replaceAll("\\", "/"));
    if (left.size < MAX_LEFT_BEHIND && !left.has(key)) left.set(key, path);
  };
  const fields = (value: unknown, definitions: boolean, bot?: string): void => {
    if (Array.isArray(value)) { for (const item of value) fields(item, definitions, bot); return; }
    if (!record(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "object") fields(item, definitions, bot);
      else if (typeof item !== "string" || !PATH_KEYS.has(key)) continue;
      else if (!definitions || !foreign(item)) value[key] = rebase(item);
      else if (FILE_KEYS.has(key)) leave(item);
      else if (FOLDER_KEYS.has(key)) {
        leave(item);
        delete value[key];
        // Engine sessions are tied to the folder they started in, and their files stayed there too.
        if (record(value.resumeCursors)) value.resumeCursors = {};
        if (bot !== undefined) bots.add(bot);
      }
    }
  };
  const text = (value: string): string => {
    if (source === destination) return value;
    const next = value.replace(mention, (_whole, rest: string) => destination + rest.replace(runs, separator));
    if (crossing && windows) {
      for (const [match] of next.matchAll(WINDOWS_PATH)) {
        const path = match.replace(TRAILING_PUNCTUATION, "");
        if (inside(path) === null) leave(path);
      }
    }
    return next;
  };
  const message = (value: unknown): void => {
    if (!record(value)) return;
    for (const field of ["attachments", "images", "fileAttachments", "file", "card"]) fields(value[field], false);
    if (typeof value.text !== "string") return;
    const body = value.text;
    const edits: Array<{ from: number; to: number; text: string }> = [];
    // After a single newline a tag is inline HTML in a Markdown paragraph, though the app's parser shows it as a card.
    const candidates = fromMarkdown(body).children.flatMap((node) => node.type === "html" ? [node] :
      node.type === "paragraph" ? node.children.filter((child) => child.type === "html") : []);
    for (const node of candidates) {
      if (node.position?.start.offset === undefined || node.position.end.offset === undefined || node.position.start.column !== 1) continue;
      const lineEnd = body.indexOf("\n", node.position.end.offset);
      if (body.slice(node.position.end.offset, lineEnd < 0 ? body.length : lineEnd).trim()) continue;
      const parsed = splitTranscriptAttachments(node.value, false);
      if (parsed.display.trim() || !parsed.images.length && !parsed.files.length) continue;
      const next = node.value.replace(/(<attached-(?:image|file)[\t ]+path=")([^"\r\n]*)(")/g, (whole, before: string, encoded: string, after: string) => {
        const attachment = [...parsed.images, ...parsed.files].find((item) => escapeAttribute(item.path) === encoded);
        return attachment ? `${before}${escapeAttribute(rebase(attachment.path))}${after}` : whole;
      });
      if (next !== node.value) edits.push({ from: node.position.start.offset, to: node.position.end.offset, text: next });
    }
    let next = body;
    for (const edit of edits.reverse()) next = next.slice(0, edit.from) + edit.text + next.slice(edit.to);
    value.text = next;
  };
  return {
    fields: (value: unknown) => fields(value, false),
    /** Bots, rooms, routines and settings: a working folder left on another kind of computer is cleared and noted. */
    definitions: (value: unknown, bot?: string) => fields(value, true, bot),
    text,
    message,
    leftBehind: (): WorkspaceLeftBehind | null => left.size || bots.size ? { bots: bots.size, paths: [...left.values()] } : null,
  };
}

/** A top-level `checkpoints/` entry inside an archive. Checkpoints stopped being backed up in the version that added
 * them to EXCLUDED, but archives and recovery journals written before that change still record them: they must stay
 * readable, only skipped when restoring (they can be taken again, and a destination `checkpoints` stays in place).
 * Exactly the lowercase name: a case-variant top-level folder is the user's own data, never checkpoint history. */
export function archiveCheckpointsEntry(path: string): boolean {
  return path === "checkpoints" || path.startsWith("checkpoints/");
}
/** A top-level entry that is `checkpoints` only by case (`Checkpoints`): on a file system that keeps the names apart it
 * is ordinary user data and must be carried like any other folder, never dropped for looking like checkpoint history. */
export function caseVariantCheckpointsEntry(path: string): boolean {
  const top = path.split("/")[0]!;
  return top.toLowerCase() === "checkpoints" && top !== "checkpoints";
}
let preservesCase: boolean | null = null;
/** Whether this host's file system keeps file names apart by case (checked once, by writing a probe file and asking
 * for its all-lowercase name). Where it does not, `Checkpoints` and `checkpoints` are one folder, and a restore that
 * carried both would silently merge user data into the checkpoint history it must not touch. */
export function hostPreservesCase(): boolean {
  if (preservesCase === null) {
    const probe = mkdtempSync(join(tmpdir(), "omb-case-"));
    closeSync(openSync(join(probe, "CaseProbe"), "w"));
    preservesCase = !existsSync(join(probe, "caseprobe"));
    rmSync(probe, { recursive: true, force: true });
  }
  return preservesCase;
}

const USER_HOMES = [/^\/Users\/[^/]+$/, /^\/home\/[^/]+$/, /^[A-Za-z]:\\Users\\[^\\]+$/i];
const homeOf = (dataDir: string) => /^(.+)[\\/]\.openmausbot$/.exec(dataDir)?.[1] ?? null;

/** Both data folders at the default place in a person's home folder of the same kind of computer, under another name:
 * the old home folder and the new one. A Cloud home or a data folder set elsewhere gives null. */
export function movedHome(source: string, destination: string): [string, string] | null {
  const from = homeOf(source), to = homeOf(destination);
  if (!from || !to || !USER_HOMES.some((home) => home.test(from) && home.test(to))) return null;
  const sameHome = from.startsWith("/home/") ? from === to : from.toLowerCase() === to.toLowerCase();
  return sameHome ? null : [from, to];
}

/** restorePaths, and then paths in the old home folder outside the data folder (working folders) move to the new one. */
export function restoreWorkspacePaths(source: string, destination: string): ReturnType<typeof restorePaths> {
  const paths = restorePaths(source, destination);
  const homes = movedHome(source, destination);
  if (!homes) return paths;
  const home = restorePaths(...homes, sameKindRelative);
  return {
    fields: (value) => { paths.fields(value); home.fields(value); },
    definitions: (value, bot) => { paths.definitions(value, bot); home.definitions(value, bot); },
    text: (value) => home.text(paths.text(value)),
    message: (value) => { paths.message(value); home.message(value); },
    leftBehind: paths.leftBehind,
  };
}
