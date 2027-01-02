// Where a Team Cloud's engines keep their state: each audience (audience.ts) has its own engine home, which a spawn for
// that audience's turn gets as HOME, so a conversation's transcript and session files never sit where another audience's
// turn can list them. Only the engines' sign-ins are the team's, reached from every audience's home (sign-ins.ts), except
// a personal plan's sign-in, which is each person's own and stays in their own home (own-sign-ins.ts).
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { Audience } from "../audience.ts";
import { under } from "../bot-box/plan.ts";
import { audienceBrowserSuffix } from "../browser/audience.ts";

export const ENGINE_HOMES_DIR = "engine-homes";
/** Unmatched engine state from before the split; nothing serves it, no box binds it, and it is deleted after HELD_DAYS. */
export const HELD_DIR = ".held";
export const HELD_DAYS = 30;
const MOVED_FOLDERS = ".omb-folders";

/** `team`, `room-<16 hex>` or `member-<16 hex>`: the browsers' keys, short enough for a socket path inside the home. */
export function audienceHomeKey(audience: Audience): string {
  return audience === "team" ? "team" : audienceBrowserSuffix(audience).slice(2);
}

export function engineHomesRoot(dataDir: string): string {
  return join(resolve(dataDir), ENGINE_HOMES_DIR);
}

export function audienceHome(dataDir: string, audience: Audience): string {
  return join(engineHomesRoot(dataDir), audienceHomeKey(audience));
}

const HOME_KEY = /^(?:team|(?:room|member)-[0-9a-f]{16})$/;

/** Every audience's engine home made so far. */
export function audienceHomes(dataDir: string): string[] {
  const root = engineHomesRoot(dataDir);
  try {
    return readdirSync(root).filter((name) => HOME_KEY.test(name)).map((name) => join(root, name));
  } catch {
    return [];
  }
}

/** An engine's own folder: what `env` names when set, else `home` under HOME. `shared` are its sign-in files there. */
export interface EngineFolder {
  env?: string;
  home: string;
  shared: readonly string[];
  /** Those of `shared` a personal plan's sign-in keeps (a Claude subscription): on a Team Cloud each person's own, kept in
   * their own engine home only, never the team's file, copied to another home or bound into another person's box. */
  personal?: readonly string[];
  /** The driver kinds whose engine signs in here; a bot box of any other engine never reads these files. */
  drivers: readonly string[];
  /** Folders of `shared` files the engine replaces by renaming a new file over the old one and keeps nothing else in: on a
   * Team Cloud each audience's is a link to the team's folder itself (sign-ins.ts), as a copy would keep a refresh token the
   * team's has since spent, and a box can rename into a bound folder but not over a bound file. */
  folders?: readonly string[];
  /** True when the engine opens `folders` with `follow_symlinks = false` and requires private `0o700` directories rather
   * than symlinks: a box bind-mounts the team's folder directly at the audience target, and non-boxed runs sync real dirs. */
  noSymlinkFolders?: boolean;
  /** Those of `shared` the engine replaces by temp-file + rename in a folder holding per-audience state: left unbound as
   * regular copies inside a box (so rename never hits EBUSY) and synced back on process exit and next spawn. */
  renameReplaced?: readonly string[];
}

/** kimi-code 2.4.1 (resolveKimiCodeOAuthKey) names a kimi.ai sign-in after its region's OAuth host and API address. */
const KIMI_AI_SIGN_IN = `credentials/kimi-code-env-${createHash("sha256")
  .update(JSON.stringify({ oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" })).digest("hex").slice(0, 16)}.json`;

/** File names as each engine's sign-in keeps them (the drivers' own sign-in checks read the same ones). */
export const ENGINE_FOLDERS: readonly EngineFolder[] = [
  { env: "CLAUDE_CONFIG_DIR", home: ".claude", shared: [".credentials.json"], personal: [".credentials.json"], drivers: ["claudeAgent"] },
  { env: "CODEX_HOME", home: ".codex", shared: ["auth.json", "config.toml"], drivers: ["codex"] },
  { env: "GROK_HOME", home: ".grok", shared: ["auth.json", "config.toml"], drivers: ["grokAgent"] },
  { env: "KIMI_CODE_HOME", home: ".kimi-code", shared: ["credentials/kimi-code.json", KIMI_AI_SIGN_IN, "config.toml"], drivers: ["kimiAgent"],
    // kimi-code 2.5.2 (FileTokenStorage.save) renames a refresh into place and throws when it cannot; its refresh lock
    // (oauth/<name>.lock) has to be one for every audience too.
    folders: ["credentials", "oauth"] },
  // fx 0.0.21 (oauth_session.zig) keeps multi-account entries in logins/<key>.json and tokens in credentials/<id>.json,
  // opening ~/.fx, logins/, and credentials/ with follow_symlinks=false and mode 0o700. All top-level auth files are
  // replaced by temp-file + rename, while settings.json stays per-audience.
  { env: "FX_HOME", home: ".fx", drivers: ["fxAgent"],
    shared: ["auth.json", "logins.json", "chatgpt-auth.json", "grok-auth.json", "google-auth.json", "api-key", "gemini-api-key"],
    renameReplaced: ["auth.json", "logins.json", "chatgpt-auth.json", "grok-auth.json", "google-auth.json", "api-key", "gemini-api-key"],
    folders: ["logins", "credentials"],
    noSymlinkFolders: true },
  { env: "DSH_HOME", home: ".dsh", shared: [".credentials.yaml", ".env"], drivers: ["deepseekAgent"] },
  { env: "FACTORY_HOME_OVERRIDE", home: "", shared: [".factory/auth.v2.file", ".factory/auth.v2.loginkeychain", ".factory/auth.v2.keyring", ".factory/settings.json"], drivers: ["droidAgent"] },
  { env: "XDG_CONFIG_HOME", home: ".config", shared: ["muse/auth.json"], drivers: ["museCode"] },
  { env: "XDG_DATA_HOME", home: ".local/share", shared: ["opencode/auth.json"], drivers: ["opencodeGo"] },
  { env: "XDG_DATA_HOME", home: ".local/share", shared: ["devin/credentials.toml"], drivers: ["devinAgent"] },
  { env: "XDG_CONFIG_HOME", home: ".config", shared: ["devin/credentials.toml"], drivers: ["devinAgent"] },
  { home: ".gemini", shared: ["oauth_creds.json", "google_accounts.json", "settings.json"], drivers: ["geminiAgent"] },
  { env: "PI_CODING_AGENT_DIR", home: ".pi/agent", shared: ["auth.json"], drivers: ["piAgent"] },
  // Copilot CLI 1.0.129 keeps its logins, and on a server without a keychain their tokens, in this one file.
  { env: "COPILOT_HOME", home: ".copilot", shared: ["config.json"], drivers: ["copilotAgent"] },
];

/** Folder variables that move with HOME besides those above. */
const OTHER_FOLDER_ENV = ["HERMES_HOME", "OPENCODE_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

export interface SharedFile {
  /** The team's file. */
  source: string;
  /** Where the audience's engine looks for it. */
  target: string;
  /** True when the engine replaces this file by rename, so a box must not bind-mount the file directly (EBUSY). */
  noBind?: boolean;
}

export interface HomedSpawn {
  env: Record<string, string | undefined>;
  home: string;
  /** The engine folders the environment names inside `home`, to exist before the spawn. */
  folders: string[];
  shared: SharedFile[];
  /** The personal plans' sign-ins: `source` where the server's own would be, `target` this home's own (EngineFolder.personal). */
  personal: SharedFile[];
  /** The team's sign-in folders (EngineFolder.folders), each linked where the audience's engine looks for it. */
  signInFolders: SignInFolder[];
}

export interface SignInFolder extends SharedFile {
  /** Its `shared` files, kept as copies like any other where the folder cannot be linked. */
  files: SharedFile[];
  /** True when the engine rejects symlinks for this folder and requires a direct bind mount / real `0o700` directory. */
  noSymlink?: boolean;
}

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** The spawn's environment with HOME and every engine folder it names moved into `home`. A folder in the server's HOME
 * keeps its place there; any other gets one of its own. Sign-ins are named from where the engine would have kept them. */
export function homedSpawn(env: Record<string, string | undefined>, input: { dataDir: string; serverHome: string; home: string }): HomedSpawn {
  const dataDir = resolve(input.dataDir), home = resolve(input.home);
  const given = env.HOME && isAbsolute(env.HOME) ? resolve(env.HOME) : null;
  const realHome = given && !under(given, engineHomesRoot(dataDir)) ? given : resolve(input.serverHome);
  const out: Record<string, string | undefined> = { ...env, HOME: home };
  const folders: string[] = [];
  const moved = (variable: string, value: string): string => {
    const path = resolve(value);
    if (under(path, home)) return path;
    if (under(path, realHome) && !under(path, dataDir)) return join(home, relative(realHome, path));
    return join(home, MOVED_FOLDERS, `${variable}-${short(path)}`);
  };
  const variables = [...new Set([...ENGINE_FOLDERS.flatMap((folder) => (folder.env ? [folder.env] : [])), ...OTHER_FOLDER_ENV])];
  for (const variable of variables) {
    const value = env[variable];
    if (!value || !isAbsolute(value)) continue;
    out[variable] = moved(variable, value);
    folders.push(out[variable]!);
  }
  const shared: SharedFile[] = [], personal: SharedFile[] = [], signInFolders: SignInFolder[] = [];
  for (const folder of ENGINE_FOLDERS) {
    const named = folder.env ? env[folder.env] : undefined;
    const set = named !== undefined && isAbsolute(named);
    const source = set ? resolve(named) : join(realHome, folder.home);
    const target = set ? out[folder.env!]! : join(home, folder.home);
    if (under(source, engineHomesRoot(dataDir))) continue;
    for (const name of folder.folders ?? []) {
      const entry: SignInFolder = { source: join(source, name), target: join(target, name), files: [], ...(folder.noSymlinkFolders ? { noSymlink: true } : {}) };
      if (!signInFolders.some((known) => known.target === entry.target)) signInFolders.push(entry);
    }
    for (const file of folder.shared) {
      const entry: SharedFile = {
        source: join(source, file),
        target: join(target, file),
        ...(folder.renameReplaced?.includes(file) ? { noBind: true } : {}),
      };
      const linked = signInFolders.find((known) => under(entry.target, known.target));
      const list = folder.personal?.includes(file) ? personal : linked ? linked.files : shared;
      if (!list.some((known) => known.target === entry.target)) list.push(entry);
    }
  }
  return { env: out, home, folders, shared, personal, signInFolders };
}
