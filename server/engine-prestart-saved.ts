// Each bot's last launch kept across restarts, so the first conversation after the app starts can start its engine
// ahead as later ones do. Security invariant: no bearer is ever written. Each is replaced by a placeholder that the
// prestart fills with the new conversation's own bearer, and a launch that still holds anything shaped like a secret
// after that is not kept at all.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { writeFileAtomic } from "./atomic.ts";

export interface SavedLaunch {
  instanceId: string;
  threadId: string;
  shape: string;
  /** The turn's input as JSON, without the message and without anything that resumes a session. */
  input: string;
  bearers: Array<{ slot: string; grants: string; token: string }>;
}

/** A launch's bearers as OpenMausBot mints them (randomBytes(24) as hex), or a key-shaped value of any kind; a placeholder
 * in an authorization header (connected apps) is not one. */
const SECRET_VALUE = /\b[a-f0-9]{40,}\b|\bsk-[A-Za-z0-9_-]{16,}|\bBearer\s+(?!omb-bearer-)[A-Za-z0-9._-]{16,}/;
/** An environment entry named like a credential, unless its value is a placeholder or a file's path. */
const SECRET_NAME = /"(?:[A-Z0-9]+_)*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|AUTH|AUTHORIZATION|CREDENTIALS?|COOKIE)(?:_[A-Z0-9]+)*":"(?!omb-bearer-|\/|[A-Za-z]:\\\\)[^"]+"/;
const PLACEHOLDER = /^omb-bearer-[a-f0-9]{16}-\d{1,3}$/;
const MOST = 32;

/** The bot's own MCP servers: their launch carries the person's own keys after the Vault lookup, in names and shapes no
 * pattern can know (NOTION_KEY, a database URL with its password, an x-api-key header), so a launch that mounts any is
 * never kept. Connected apps and this computer carry only OpenMausBot's own bearers, which become placeholders. */
const KEYED_SERVERS = ["custom"] as const;

function mountsKeyedServer(input: string): boolean {
  try {
    const mounted = (JSON.parse(input) as { integrations?: Record<string, unknown> } | null)?.integrations ?? {};
    return KEYED_SERVERS.some((name) => {
      const value = mounted[name];
      return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0)
        && !(typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
    });
  } catch { return true; }
}

/** The launch with each bearer replaced by a placeholder, or null when anything secret would remain. */
export function redactLaunch(launch: SavedLaunch): SavedLaunch | null {
  if (mountsKeyedServer(launch.input)) return null;
  let input = launch.input;
  const salt = randomBytes(8).toString("hex");
  const bearers = launch.bearers.map((bearer, index) => {
    const token = `omb-bearer-${salt}-${index}`;
    input = input.replaceAll(bearer.token, token);
    return { slot: bearer.slot, grants: bearer.grants, token };
  });
  if (SECRET_VALUE.test(input) || SECRET_NAME.test(input) || bearers.some((bearer) => SECRET_VALUE.test(bearer.grants))) return null;
  return { ...launch, input, bearers };
}

const PACKED = "deflate:";
const MAX_INPUT_BYTES = 1024 * 1024;

function packInput(input: string): string {
  if (input.length < 4096 || Buffer.byteLength(input) > MAX_INPUT_BYTES) return input;
  const packed = PACKED + deflateRawSync(input, { level: 1 }).toString("base64");
  return packed.length < input.length ? packed : input;
}

function parseLaunch(value: unknown): SavedLaunch | null {
  const raw = value as Partial<SavedLaunch> | null;
  if (!raw || typeof raw.instanceId !== "string" || typeof raw.threadId !== "string" || typeof raw.shape !== "string" || typeof raw.input !== "string"
    || !Array.isArray(raw.bearers) || !raw.bearers.every((bearer) => bearer && typeof bearer.slot === "string" && typeof bearer.grants === "string" && PLACEHOLDER.test(bearer.token))) return null;
  let input = raw.input;
  try {
    if (input.startsWith(PACKED)) {
      const data = Buffer.from(input.slice(PACKED.length), "base64");
      input = inflateRawSync(data, { maxOutputLength: MAX_INPUT_BYTES }).toString("utf8");
    }
    JSON.parse(input);
  } catch { return null; }
  return { instanceId: raw.instanceId, threadId: raw.threadId, shape: raw.shape, input, bearers: raw.bearers };
}

/** Reads and writes the kept launches; writes are coalesced and never throw. */
export function savedLaunches(file: string | undefined, saveDelayMs = 1_000) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    load(): Map<string, SavedLaunch> {
      const out = new Map<string, SavedLaunch>();
      if (!file) return out;
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        let dropped = false;
        for (const [botId, value] of Object.entries(saved ?? {}).slice(-MOST)) {
          const launch = parseLaunch(value);
          // A file an earlier build wrote may hold a launch of the bot's own MCP servers with its keys: never use it,
          // and write the file again at once without it.
          if (launch && mountsKeyedServer(launch.input)) { dropped = true; continue; }
          if (launch && /^[\w-]{1,64}$/.test(botId)) out.set(botId, launch);
        }
        if (dropped) {
          const kept: Record<string, SavedLaunch> = {};
          for (const [botId, launch] of out) kept[botId] = launch;
          writeFileAtomic(file, JSON.stringify(kept), { mode: 0o600, durable: true });
        }
      } catch {}
      return out;
    },
    save(launches: () => ReadonlyMap<string, SavedLaunch>): void {
      if (!file || timer) return;
      timer = setTimeout(() => {
        timer = null;
        const kept: Record<string, SavedLaunch> = {};
        for (const [botId, launch] of launches()) {
          const redacted = redactLaunch(launch);
          if (redacted) kept[botId] = { ...redacted, input: packInput(redacted.input) };
        }
        try { writeFileAtomic(file, JSON.stringify(kept), { mode: 0o600, durable: false }); } catch {}
      }, saveDelayMs);
      timer.unref?.();
    },
  };
}
