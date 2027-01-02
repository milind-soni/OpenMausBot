import { cpSync, lstatSync, readdirSync, readlinkSync, realpathSync, rmSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ATOMIC_TEMP } from "./atomic.ts";
import { parseStoredConfig } from "./config.ts";
import { inSecretFolder } from "./secret-folder.ts";

// Connection sections stay on the destination whole: a restored URL must never redirect an API key kept from that device.
const PORTABLE_CONFIG_KEYS = [
  "profile", "language", "budgets", "billing", "rooms", "threads",
  "localVm", "features", "browserProfiles",
] as const;

export function portableWorkspaceConfig(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workspace configuration in backup.");
  const config = parseStoredConfig(value as Parameters<typeof parseStoredConfig>[0]);
  return {
    ...Object.fromEntries(PORTABLE_CONFIG_KEYS.filter((key) => config[key] !== undefined).map((key) => [key, config[key]])),
    ...(config.threadTitles?.followUp === undefined ? {} : { threadTitles: { followUp: config.threadTitles.followUp } }),
  };
}

// Computer sharing opens routes and a desktop connector here: a restore never turns it on or off.
const DESTINATION_FEATURES = ["sharedComputers"] as const;

export function restoredWorkspaceConfig(portable: unknown, destination: unknown): Record<string, unknown> {
  if (!destination || typeof destination !== "object" || Array.isArray(destination)) throw new Error("Invalid destination workspace configuration; connections were not changed.");
  const merged = { ...destination } as Record<string, unknown>;
  for (const key of PORTABLE_CONFIG_KEYS) delete merged[key];
  delete merged.threadTitles;
  const restored = { ...merged, ...portableWorkspaceConfig(portable) };
  const model = (destination as { threadTitles?: { model?: unknown } }).threadTitles?.model;
  if (model !== undefined) restored.threadTitles = { ...(restored.threadTitles as object | undefined), model };
  const own = (destination as { features?: Record<string, unknown> }).features ?? {};
  const features: Record<string, unknown> = { ...(restored.features as Record<string, unknown> | undefined) };
  for (const key of DESTINATION_FEATURES) {
    delete features[key];
    if (own[key] !== undefined) features[key] = own[key];
  }
  // What the person chose here stands, as after a move home; a computer where they never chose takes the backup's.
  if (own.appWatch !== undefined) features.appWatch = own.appWatch;
  if (Object.keys(features).length) restored.features = features;
  else delete restored.features;
  return restored;
}

/** A mailbox store or key as a backup made before their exclusion can carry them: read, never installed. */
export function legacyMailboxCredentialPath(path: string): boolean {
  return /^(?:email\.json\.enc|email-key)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path.toLowerCase());
}

/** The thread rows (docs/design/threads-in-sqlite.md): registry.db, its WAL, shared memory and journal, the evidence file
 * registry.generation, and the copies kept of the registry (bots.before-rows.json, groups.before-rows.json,
 * registry-backups/, and what setAsideRegistryCopy names), named by the top folder entry of a path. A backup never carries
 * them (EXCLUDED): bots.json and groups.json hold every thread, and the team-private filter rewrites only those. One that
 * does (made by 0.1.195 or 0.1.196 on a folder a later release used) is restored without them, never refused for them,
 * and a restore moves the destination's own into its safety copy instead of keeping them beside the restored threads. */
export const threadRowsFile = (path: string): boolean => {
  const top = path.split("/")[0]!;
  return /^(?:registry\.db(?:-wal|-shm|-journal)?|registry\.generation|registry-history\.json|registry-stop\.json|bots\.before-rows\.json|groups\.before-rows\.json|registry-backups)$/i.test(top) || setAsideRegistryCopy(top);
};

/** Per-turn shadow git rewind history (server/checkpoints.ts): lives in top-level checkpoints/ and stays on the machine
 * it was recorded on. A backup never carries it (EXCLUDED), and a restore keeps the destination's own checkpoints/ in
 * place. An archive made before this exclusion is read, never installed, and never refused for it. Exact lowercase
 * top-level match only, so a case-variant Checkpoints folder on a case-sensitive host is never silently dropped. */
export const checkpointHistoryPath = (path: string): boolean => path === "checkpoints" || path.startsWith("checkpoints/");

/** This place's links to the person's other places (server/bot-link/): its record of them, the links that ended before
 * their Cloud heard, the rooms they share, which may run commands here, and files waiting to cross. Each names this
 * place and its peers by their identities, so it is true only of the folder it was written in: a backup never carries
 * them (EXCLUDED), and a restore keeps the destination's own. A Cloud's record restored on the computer it links would
 * name that computer as another place, offline for good. One a backup made before this exclusion carries is read,
 * never installed, and never refused for it. Named by the top folder entry of a path. */
export const LINK_STATE_FILES = ["bot-link.json", "bot-link-ended.json", "bot-link-rooms.json", "bot-link-commands.json", "bot-link-files"] as const;
export const linkStateFile = (path: string): boolean => (LINK_STATE_FILES as readonly string[]).includes(path.split("/")[0]!.toLowerCase());

/** A copy the server sets aside of a registry file it would not use (an unaccepted file, a damaged database), and what
 * a recovery choice replaced (`….aside-<time>`: the database with its log and shared memory, the generation file, a
 * registry file; registry-aside.ts), by name prefix. */
export const setAsideRegistryCopy = (name: string): boolean => /^(?:bots\.json\.unaccepted-|groups\.json\.unaccepted-|registry\.db\.damaged-|(?:bots\.json|groups\.json|registry\.db|registry\.generation)\.aside-|(?:bots\.json|groups\.json|registry\.db)\.placing-)/i.test(name);

export function excludedWorkspaceAuthPath(path: string): boolean {
  if (inSecretFolder(path) || /^platform-v1(?:\/|$)/i.test(path)) return true;
  // A portable restore must never replay live deliveries or import worker credentials.
  if (/^automation-queues\.db(?:-journal|-wal|-shm|\.key)?$/i.test(path)) return true;
  if (/^command-allowlist\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // MCP sign-ins, in plain text or sealed under a key only this computer's credential store holds, and the copies set
  // aside: a sealed file another key wrote, a plain file that did not parse.
  if (/^mcp-oauth\.(?:json(?:\.unparsed-\d+)?|sealed(?:\.unreadable-\d+)?)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // Who uploaded each stored file (host/member-uploads.ts): it names private conversations' uploads, and a restored file is
  // a new file with a new time, which that record no longer fits.
  if (/^upload-senders\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A "Sign in with Boat" connection kept by an app run from source: like the pasted key, it never leaves this computer.
  if (/^boat-sign-in\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // Bot API keys saved for teammates on other servers stay on the server they were saved on, like any other credential.
  if (/^remote-teammates\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // Saved website logins and their key never leave the computer they were saved on, nor does the key sealing webhook secrets
  // or the Grok Bot connector's key.
  if (/^(?:logins\.json\.enc|member-secrets\.json\.enc|logins-key|webhook-key|grok-connector-key)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A mailbox's sealed store and the key beside it: together they would restore its passwords in the clear.
  if (legacyMailboxCredentialPath(path)) return true;
  // External chat bot tokens and conversation state stay on the computer they were connected on.
  if (/^(?:channels\.json\.enc|channels-key)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path.toLowerCase())) return true;
  // Restoring the sealed stores alongside their keys would copy the calendar password and Telegram token.
  if (/^(?:icloud-calendar\.json\.enc|icloud-calendar-key|telegram\.json\.enc|telegram-key)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path.toLowerCase())) return true;
  // A Cloud home's connected-apps installation: its connected accounts belong to it, so a copy would share them.
  if (/^connected-apps-installation\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A Team Cloud's kept rules: a restored Cloud asks the Admin for the ones in force now.
  if (/^team-policy\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A Team Cloud member's own installation, keys and sign-ins: theirs, never in the team's backup.
  if (/^people-connections(?:\/|$)/.test(path)) return true;
  // GitHub sign-ins (github/sign-in.ts): each holds its token in plain text for GitHub CLI, and stays on this server.
  if (/^github(?:\/|$)/.test(path)) return true;
  // Host folder grants and desktop deletion records are valid on this computer only.
  if (/^vm-homes\/[a-f0-9]{64}\.(?:folders\.json|cleanup-(?:pending|committed))(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/i.test(path)) return true;
  // A dated copy of the settings file, and the copy of one that could not be understood: they hold the credentials
  // the settings file holds, so they never leave the computer they were taken on.
  if (/^config\.json\.(?:bak\.\d{8}-\d{6}(?:-\d+)?|unreadable-[0-9a-f]{12})(?:\.\d+\.[0-9a-f-]+\.tmp)?$/.test(path)) return true;
  return /^(?:(?:providers|caddy|chrome-profile|\.agent-browser)(?:\/|$)|workspace-credentials\.json$|external-runtimes\.json$|browser-engine-key$)/.test(path) ||
    /^(?:config\.json|webhooks\.json|workspace-credentials\.json|external-runtimes\.json|browser-engine-key|sessions\.json|tunnel-account\.json)\.\d+(?:\.[0-9a-f-]+)?\.tmp$/.test(path) ||
    /^(?:vm-home|vm-homes\/[^/]+)\/\.(?:browser|app)-profiles(?:\/|$)/.test(path);
}

/** Pre-exclusion backups could carry vm-home(s)/.app-profiles; accept canonical lowercase on restore, never install. */
export function legacyVmAppProfilePath(path: string): boolean {
  return /^(?:vm-home|vm-homes\/[^/]+)\/\.app-profiles(?:\/|$)/.test(path);
}

/** Local VM installed binaries and disposable runtime caches under vm-home(s)/ that stay on this computer. */
export function excludedVmHomeRuntimePath(path: string): boolean {
  return /^(?:vm-home|vm-homes\/[^/]+)\/(?:apps|\.cache|\.dbus|\.local\/share\/Trash)(?:\/|$)/.test(path);
}

/** Symlinks to nothing or outside the backup under bot workspaces or local VM homes are omitted with a warning. */
export function canOmitRuntimeLink(path: string): boolean {
  return /^(?:workspaces|vm-home|vm-homes)\//.test(path);
}

/** Live UNIX domain sockets or FIFOs (such as Chromium SingletonSocket) under workspace or local VM folders. */
export function canOmitSpecialFile(path: string, stat: Stats): boolean {
  return (stat.isSocket() || stat.isFIFO()) && /^(?:workspaces|vm-home|vm-homes|task-workspaces)\//.test(path);
}

/** Opt-in core-only backup scope: omits per-thread task workspaces and private desktop home folders. */
export function backupScopeExcluded(path: string, coreOnly?: boolean): boolean {
  return Boolean(coreOnly) && /^(?:task-workspaces|vm-home|vm-homes)(?:\/|$)/i.test(path);
}

/** True when a walk path (archive-relative or physical source-relative) is excluded from export. The server keeps saving
 * small files of its own while an export runs: a save's temp file is gone a moment after the walk lists it. */
export function excludedWalkPath(path: string, coreOnly?: boolean): boolean {
  return ATOMIC_TEMP.test(path) || excludedWorkspaceAuthPath(path) || excludedVmHomeRuntimePath(path) ||
    backupScopeExcluded(path, coreOnly) || ephemeralWorkspaceTokenPath(path) ||
    redownloadedOrgLibraryPath(path) || dataEngineSpillPath(path);
}

/** Top-level directories preserved in place when restoring a core-only backup onto an existing installation. */
export function coreOnlyKeptDir(name: string): boolean {
  return /^(?:task-workspaces|vm-home|vm-homes)$/i.test(name);
}

/** True when a dereferenced symlink target points into an excluded, runtime, dependency, auth, or out-of-scope path. */
export function excludedSymlinkTargetPath(portableRel: string, coreOnly?: boolean): boolean {
  const folded = portableRel.toLowerCase();
  if (/(?:^|\/)(?:node_modules|__pycache__)(?:\/|$)/.test(folded)) return true;
  return checkpointHistoryPath(folded) || excludedWorkspaceAuthPath(portableRel) || excludedWorkspaceAuthPath(folded) ||
    excludedVmHomeRuntimePath(portableRel) || excludedVmHomeRuntimePath(folded) ||
    backupScopeExcluded(portableRel, coreOnly) || backupScopeExcluded(folded, coreOnly) ||
    ephemeralWorkspaceTokenPath(portableRel) || ephemeralWorkspaceTokenPath(folded) ||
    redownloadedOrgLibraryPath(portableRel) || redownloadedOrgLibraryPath(folded) ||
    dataEngineSpillPath(portableRel) || dataEngineSpillPath(folded);
}

const VM_HOME_PRESERVED_DIRS = [".browser-profiles", ".app-profiles", "apps"] as const;

/** Preserves destination local VM profiles and installed desktop apps when preparing a full restore. */
export function preserveDestinationVmHomeDirs(
  dataDir: string,
  prepared: string,
  validName: (name: string) => boolean,
  ensureFolder: (path: string) => void,
): void {
  const exists = (target: string) => {
    try { lstatSync(target); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
      throw error;
    }
  };
  const copyFilter = (src: string) => {
    try {
      const stat = lstatSync(src);
      return !stat.isSocket() && !stat.isFIFO();
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
      throw error;
    }
  };
  const homes = ["vm-home"];
  const vmHomes = join(dataDir, "vm-homes");
  if (exists(vmHomes)) {
    if (!lstatSync(vmHomes).isDirectory()) throw new Error("Stop managed desktops and repair the VM home directory before restoring.");
    for (const name of readdirSync(vmHomes)) if (validName(name) && !excludedWorkspaceAuthPath(`vm-homes/${name}`)) homes.push(`vm-homes/${name}`);
  }
  for (const home of homes) {
    const homePath = join(dataDir, home);
    if (!exists(homePath)) continue;
    if (!lstatSync(homePath).isDirectory()) throw new Error("Stop managed desktops and repair the VM home directory before restoring.");
    for (const preservedDir of VM_HOME_PRESERVED_DIRS) {
      const source = join(dataDir, home, preservedDir);
      if (!exists(source)) continue;
      ensureFolder(join(prepared, home));
      const dest = join(prepared, home, preservedDir);
      if (exists(dest)) rmSync(dest, { recursive: true, force: true });
      cpSync(source, dest, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false, filter: copyFilter });
    }
  }
}

export function redownloadedOrgLibraryPath(path: string): boolean {
  return /^org-library\/(?:catalog\.json(?:\.[0-9a-f-]{36}\.tmp)?$|blobs(?:\/|$))/.test(path);
}

export function ephemeralWorkspaceTokenPath(path: string): boolean {
  return /^(?:hook-tokens(?:\/|$)|sessions\.json\.open$)/.test(path);
}

/** DuckDB's spill folder for a bot's Data tables: scratch space for one query, emptied when the database closes. The
 * database itself (data.duckdb) goes, taken at rest (workspace-backup-databases.ts). */
export function dataEngineSpillPath(path: string): boolean {
  return /^bots\/[^/]+\/data-tmp(?:\/|$)/.test(path);
}

/** Read the link text, never follow it. A link points at the bot's own skill, or at the same-named skill brought in
 * from this computer (imported-skills.ts), which the backup carries. */
export function managedTaskSkillLink(source: string, path: string, roots: string[]): boolean {
  const match = /^task-workspaces\/([^/]+)\/[^/]+\/\.(?:claude|agents|grok)\/skills\/([^/]+)$/.exec(path);
  if (!match) return false;
  let target: string;
  try { target = resolve(dirname(source), readlinkSync(source).replace(/^\\\\\?\\/, "")); } catch { return false; }
  return roots.some((root) => {
    const rel = relative(join(root, "workspaces", match[1], "skills"), target);
    return (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) || relative(join(root, "imported-skills", match[2]), target) === "";
  });
}

/** A folder a project installs and can install again, never carried: node_modules, conversation-local .pnpm-store, and a
 * Python virtual environment (any folder holding pyvenv.cfg, as `python -m venv`, virtualenv, uv and Poetry make them),
 * whose bin/python links to the Python it was made with, outside the workspace. Either may itself be a link. */
export function installedDependencyFolder(source: string, name: string, stat: Stats): boolean {
  if (!stat.isDirectory() && !stat.isSymbolicLink()) return false;
  if (name === "node_modules" || name === ".pnpm-store") return true;
  try { return lstatSync(join(source, "pyvenv.cfg")).isFile(); } catch { return false; }
}

/** Disposable cache directories nested inside bot, conversation, or Linux VM home trees (top-level `.cache` is in EXCLUDED). */
export function nestedCacheFolder(path: string, name: string, stat: Stats): boolean {
  if (!stat.isDirectory() && !stat.isSymbolicLink()) return false;
  if (name === ".cache" && /^(?:workspaces|task-workspaces|vm-home|vm-homes)\//.test(path)) return true;
  return /^(?:vm-home|vm-homes\/[^/]+)\/(?:\.dbus|\.local\/share\/Trash)(?:\/|$)/.test(path);
}

/** A Chromium browser's own profile folder (it holds "Local State"), as a bot's project may keep one: its sign-ins and
 * cookies stay on the computer they were made on, as the app's own browser profiles do, and its caches are large. */
export function browserProfileFolder(source: string, stat: Stats): boolean {
  if (!stat.isDirectory()) return false;
  try { return lstatSync(join(source, "Local State")).isFile(); } catch { return false; }
}

/** Up to three of `paths`, for a note that names what was left out. */
export const examplePaths = (paths: readonly string[]): string => `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""}`;

/** Python's bytecode cache, written again the next time the code runs. */
export const bytecodeCache = (name: string, stat: Stats): boolean => name === "__pycache__" && (stat.isDirectory() || stat.isSymbolicLink());

/** `path` relative to `folder`, or undefined when it is not inside it. */
export function pathUnder(folder: string, path: string): string | undefined {
  const rel = relative(folder, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? undefined : rel;
}

/** A top-level item of the data folder that links to another place (a folder moved to another drive, a Windows
 * junction): the backup follows it, and what is under its target counts as under its name. */
export type FollowedTopLevelLink = { name: string; target: string };

/** Where `target` is in the data folder `root`, also through a followed top-level link; undefined when outside both. */
export function dataRelativePath(root: string, followed: readonly FollowedTopLevelLink[], target: string): string | undefined {
  return dataRelativePaths(root, followed, target, false)[0];
}

/** Every path under which the data folder `root` carries `target`: its own path, its path under each followed top-level
 * link that holds it, and, with `linksInside`, the name of each followed link that points inside it. */
export function dataRelativePaths(root: string, followed: readonly FollowedTopLevelLink[], target: string, linksInside: boolean): string[] {
  const own = pathUnder(root, target);
  const paths = own === undefined ? [] : [own];
  for (const link of followed) {
    const inside = pathUnder(link.target, target);
    if (inside !== undefined) paths.push(inside ? join(link.name, inside) : link.name);
    else if (linksInside && pathUnder(target, link.target) !== undefined) paths.push(link.name);
  }
  return paths;
}

/** True when a new top-level link points at or above a place already followed, which would carry it twice. */
export function carriedTwice(followed: readonly FollowedTopLevelLink[], target: string): boolean {
  return followed.some((link) => pathUnder(target, link.target) !== undefined);
}

/** The top-level items of the data folder `root` (its real path) that link to a place outside it, as the backup follows
 * them. Read before the walk, so a link into one of them is judged the same whatever the names sort like. A dangling
 * link, or one to a folder holding `root`, is left out here; the backup itself refuses both. */
export function topLevelLinksOut(root: string): FollowedTopLevelLink[] {
  const links: FollowedTopLevelLink[] = [];
  for (const name of readdirSync(root)) {
    const source = join(root, name);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    let target: string;
    try { target = realpathSync(source); } catch { continue; }
    if (pathUnder(root, target) === undefined && pathUnder(target, root) === undefined) links.push({ name, target });
  }
  return links;
}

/** A restore request set aside unread at start (workspace-restore-attempts.ts), named for backup `id`: the staged backup
 * stays for it. */
export const SET_ASIDE_REQUEST_PREFIX = "pending-restore.set-aside-";
export function setAsideRequestFor(name: string, id: string): boolean {
  return name.startsWith(`${SET_ASIDE_REQUEST_PREFIX}${id}-`);
}
