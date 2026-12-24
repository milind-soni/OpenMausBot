// Each Grok Build instance keeps its own sign-in: the API key the SDK's login minted for it, in a private folder of this
// server's data directory. It is never in the engine's HOME, so the bot box never sees it, and never leaves the server
// except in the `authenticate` request to the instance's own engine process.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The SDK's own variables for a key the person set on the instance; the first one set wins, as in the SDK. */
export const GROK_BUILD_KEY_ENV = ["GROK_BUILD_API_KEY", "CURSOR_API_KEY"] as const;

export interface GrokBuildCredential {
  apiKey: string;
  email?: string;
  /** Epoch ms; absent when the key never expires. */
  expiresAt?: number;
}

export function grokBuildDirectory(instanceId: string, dataDir: string): string {
  return join(dataDir, "providers", "grok-build", createHash("sha256").update(instanceId).digest("hex"));
}

export function credentialPath(directory: string): string {
  return join(directory, "credentials.json");
}

/** Where a sign-in in progress writes the key: moved into place only once the sign-in is confirmed. */
export function pendingCredentialPath(directory: string): string {
  return join(directory, "pending.json");
}

export function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Grok Build sign-in storage must be a private folder.");
  if (process.platform !== "win32") chmodSync(directory, 0o700);
}

/** The SDK's stored-credential shape (version 1), read without trusting it. */
export function parseCredential(value: unknown, now = Date.now()): GrokBuildCredential | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const apiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
  if (!apiKey || apiKey.length > 4_096) return null;
  const expiresAt = typeof record.apiKeyExpiresAtMs === "number" && Number.isFinite(record.apiKeyExpiresAtMs) ? record.apiKeyExpiresAtMs : undefined;
  if (expiresAt !== undefined && expiresAt <= now) return null;
  return {
    apiKey,
    ...(typeof record.email === "string" && record.email ? { email: record.email } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/** "unknown": a file is there but cannot be read safely, so sign-out refuses rather than report a removal. */
export function readCredentialFile(path: string, now = Date.now()): GrokBuildCredential | null | "unknown" {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64_000) return "unknown";
    return parseCredential(JSON.parse(readFileSync(path, "utf8")), now);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unknown";
  }
}

export class GrokBuildCredentials {
  readonly directory: string;
  private readonly environment: () => Readonly<Record<string, string | undefined>>;

  constructor(directory: string, environment: () => Readonly<Record<string, string | undefined>>) {
    this.directory = directory;
    this.environment = environment;
  }

  /** A key set on the instance itself, which outranks a sign-in. */
  configuredKey(): string | undefined {
    const env = this.environment();
    for (const name of GROK_BUILD_KEY_ENV) {
      const value = env[name]?.trim();
      if (value) return value;
    }
    return undefined;
  }

  stored(): GrokBuildCredential | null {
    const read = readCredentialFile(credentialPath(this.directory));
    return read === "unknown" ? null : read;
  }

  /** The key a turn and an account read use, and how it was given. */
  current(): { apiKey: string; method: "api-key" | "login"; email?: string } | null {
    const configured = this.configuredKey();
    if (configured) return { apiKey: configured, method: "api-key" };
    const stored = this.stored();
    return stored ? { apiKey: stored.apiKey, method: "login", ...(stored.email ? { email: stored.email } : {}) } : null;
  }

  signInState(): "signed-in" | "signed-out" | "unknown" {
    const read = readCredentialFile(credentialPath(this.directory));
    return read === "unknown" ? "unknown" : read ? "signed-in" : "signed-out";
  }

  clear(): void {
    rmSync(credentialPath(this.directory), { force: true });
    rmSync(pendingCredentialPath(this.directory), { force: true });
  }
}
