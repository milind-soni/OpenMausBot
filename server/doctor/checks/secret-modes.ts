// Files holding keys, sign-ins or conversations are the server user's alone (0600). A file others can read (restored
// from an archive, copied by hand) is made owner-only again; its old mode is written down in the backup, and its
// contents are not copied there: a second copy of a secret is what this check is against. Not on Windows, whose files
// have no such bits.
import { chmodSync, lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { under } from "../../bot-box/plan.ts";
import { EMAIL_FILE, EMAIL_KEY_FILE } from "../../email/store.ts";
import { ENGINE_FOLDERS, engineHomesRoot } from "../../engine-homes/layout.ts";
import type { DoctorCheck, DoctorContext } from "../types.ts";

export const SECRET_FILES = [
  "config.json", "sessions.json", "bots.json", "groups.json", "messages.db", "registry.db", "webhooks.json", "tunnel-account.json", "browser-engine-key",
  // The Vault's own files: its key unseals every saved login, secret and TOTP seed, and the two blobs are those secrets.
  "logins-key", "logins.json.enc", "member-secrets.json.enc",
  // The mailbox store's key unseals every saved mailbox password, and the blob is those passwords.
  EMAIL_KEY_FILE, EMAIL_FILE,
  // Plaintext OAuth tokens for the MCP servers a person signed in to.
  "mcp-oauth.json",
  // The same sign-ins sealed by the packaged desktop app.
  "mcp-oauth.sealed",
  // A "Sign in with Boat" connection, where the app is run from source.
  "boat-sign-in.json",
] as const;

const isSignInFile = (file: string) => /auth|cred|\.env/.test(file);

/** Labels for the nested engine sign-ins, for `looksAt`. Their folders are resolved per run in `candidates`. */
const ENGINE_SIGNIN_LABELS = ENGINE_FOLDERS.flatMap((folder) =>
  folder.shared.filter(isSignInFile).map((file) => (folder.home ? `${folder.home}/${file}` : file)),
);

type Candidate = { name: string; path: string };

/** Every file this check guards, at the folder the engines actually read it from: data-dir roots, plus each engine
 * folder's source root exactly as homedSpawn resolves it (an absolute env override, else the real home). */
function candidates(ctx: DoctorContext): Candidate[] {
  const dataDir = resolve(ctx.dataDir);
  const given = ctx.homeDir && isAbsolute(ctx.homeDir) ? resolve(ctx.homeDir) : null;
  const realHome = given && !under(given, engineHomesRoot(dataDir)) ? given : dataDir;
  const out: Candidate[] = SECRET_FILES.map((name) => ({ name, path: join(dataDir, name) }));
  for (const folder of ENGINE_FOLDERS) {
    const named = folder.env ? process.env[folder.env] : undefined;
    const source = named && isAbsolute(named) ? resolve(named) : join(realHome, folder.home);
    if (under(source, engineHomesRoot(dataDir))) continue;
    for (const file of folder.shared.filter(isSignInFile)) {
      out.push({ name: folder.home ? `${folder.home}/${file}` : file, path: join(source, file) });
    }
  }
  return out.filter((candidate, at) => out.findIndex((other) => other.path === candidate.path) === at);
}

type Loose = { name: string; path: string; mode: number };

export function secretModesCheck(platform: NodeJS.Platform = process.platform): DoctorCheck {
  return {
    id: "secret-modes",
    title: "Private files",
    looksAt: [...SECRET_FILES, ...ENGINE_SIGNIN_LABELS].join(", "),
    check(ctx) {
      if (platform === "win32") return { status: "ok", summary: "Not checked on Windows." };
      const loose: Loose[] = [];
      for (const { name, path } of candidates(ctx)) {
        try {
          const stat = lstatSync(path);
          if (stat.isFile() && (stat.mode & 0o077) !== 0) loose.push({ name, path, mode: stat.mode & 0o777 });
        } catch {}
      }
      if (!loose.length) return { status: "ok", summary: "Only the server's user can read them." };
      return { status: "problem", fixable: true, detail: loose,
        summary: `Others can read ${loose.map((file) => `${file.name} (0${file.mode.toString(8)})`).join(", ")}.` };
    },
    fix(_ctx, finding, backup) {
      const loose = finding.detail as Loose[];
      for (const file of loose) {
        backup.note("secret-modes", "made owner-only (0600); the old mode is here", file.path, file.mode);
        chmodSync(file.path, 0o600);
      }
      return `Made ${loose.map((file) => file.name).join(", ")} owner-only.`;
    },
  };
}
