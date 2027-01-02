// Files holding keys, sign-ins or conversations are the server user's alone (0600). A file others can read (restored
// from an archive, copied by hand) is made owner-only again; its old mode is written down in the backup, and its
// contents are not copied there: a second copy of a secret is what this check is against. On Windows the owner-only
// boundary is the file's ACL rather than its mode bits, so that platform has its own check.
import { chmodSync, lstatSync } from "node:fs";
import { join } from "node:path";

import { EMAIL_FILE, EMAIL_KEY_FILE } from "../../email/store.ts";
import { ICLOUD_CALENDAR_FILE, ICLOUD_CALENDAR_KEY_FILE } from "../../icloud-calendar/store.ts";
import { CHANNELS_FILE, CHANNELS_KEY_FILE } from "../../channels/store.ts";
import type { DoctorCheck } from "../types.ts";
import { windowsAclCheck } from "./windows-secret-acl.ts";

export const SECRET_FILES = [
  "config.json", "sessions.json", "bots.json", "groups.json", "messages.db", "registry.db", "webhooks.json", "tunnel-account.json", "browser-engine-key",
  "telegram-key", "telegram.json.enc",
  // The Vault's own files: its key unseals every saved login, secret and TOTP seed, and the two blobs are those secrets.
  "logins-key", "logins.json.enc", "member-secrets.json.enc",
  // External chat bot tokens and conversation state, sealed under the channel key.
  CHANNELS_KEY_FILE, CHANNELS_FILE,
  // The mailbox store's key unseals every saved mailbox password, and the blob is those passwords.
  EMAIL_KEY_FILE, EMAIL_FILE,
  // The iCloud Calendar store's key unseals its app-specific password, and the blob is that password.
  ICLOUD_CALENDAR_KEY_FILE, ICLOUD_CALENDAR_FILE,
  // Plaintext OAuth tokens for the MCP servers a person signed in to.
  "mcp-oauth.json",
  // The same sign-ins sealed by the packaged desktop app.
  "mcp-oauth.sealed",
  // A "Sign in with Boat" connection, where the app is run from source.
  "boat-sign-in.json",
] as const;

type Loose = { name: string; path: string; mode: number };

export function secretModesCheck(platform: NodeJS.Platform = process.platform): DoctorCheck {
  if (platform === "win32") return windowsAclCheck({ files: SECRET_FILES });
  return {
    id: "secret-modes",
    title: "Private files",
    looksAt: SECRET_FILES.join(", "),
    check(ctx) {
      const loose: Loose[] = [];
      for (const name of SECRET_FILES) {
        const path = join(ctx.dataDir, name);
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
