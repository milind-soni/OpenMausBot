// agy 1.5.26 keeps one sign-in per computer in the login keychain (service `gemini`, account `antigravity`) as go-keyring's
// JSON, and `id_token_email` in it names the account. Reading the item's attributes raises no dialog, and its ACL trusts
// /usr/bin/security without a password. Elsewhere agy keeps its sign-in in a file or a keyring this module does not read.
// Security: the stored login never leaves this module, only its email does, and no keychain value is logged.
import { execFile, type ExecFileException } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { botBox } from "../bot-box/box.ts";
import { cloudHomeConfigured } from "../cloud-home.ts";
import { hostedWorkspaceConfigured } from "../enterprise.ts";
import { sealedFixture } from "../env-path.ts";

export type ComputerLoginState = "present" | "absent" | "unknown";

export type ComputerLoginUse = "following" | "offered" | "none";

export interface ComputerLogin {
  available(): boolean;
  /** `unknown`: the keychain is locked or did not answer. */
  state(): Promise<ComputerLoginState>;
  /** The Google address of the stored sign-in, else the one the Antigravity app last signed in with. */
  email(): Promise<string | undefined>;
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

export type RunProcess = (file: string, args: readonly string[], options: { timeoutMs: number; maxBytes: number }) => Promise<ProcessResult>;

export interface ComputerLoginDeps {
  platform: NodeJS.Platform;
  run: RunProcess;
  home: () => string;
  now: () => number;
  allowed: () => boolean;
}

const SECURITY = "/usr/bin/security";
const OSASCRIPT = "/usr/bin/osascript";
const SERVICE = "gemini";
const ACCOUNT = "antigravity";
const KEYCHAIN_WAIT_MS = 3_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_APP_STORAGE_BYTES = 1024 * 1024;
const READING_FRESH_MS = 5_000;
const ITEM_NOT_FOUND = 44;
const APP_USERNAME_KEY = "agy.onboarding.lastLoginUsername";

// SecKeychainGetStatus reads the unlock state (bit 0) without ever showing an unlock dialog.
const KEYCHAIN_LOCK_CHECK = [
  'ObjC.import("Security");',
  "function run(argv) {",
  "  var status = Ref();",
  "  var err;",
  "  if (argv.length > 0 && argv[0]) {",
  "    var ref = Ref();",
  "    err = $.SecKeychainOpen(argv[0], ref);",
  '    if (err !== 0) return "error";',
  "    err = $.SecKeychainGetStatus(ref[0], status);",
  "  } else {",
  "    err = $.SecKeychainGetStatus(null, status);",
  "  }",
  '  if (err !== 0) return "error";',
  '  return (status[0] & 1) ? "unlocked" : "locked";',
  "}",
].join("\n");

const KEYCHAIN_PATH = /^keychain:\s+"(.+)"$/mu;
const MODIFIED = /"mdat"<timedate>=0x[0-9A-Fa-f]+\s+"(\d{14})Z/u;
const CREATED = /"cdat"<timedate>=0x[0-9A-Fa-f]+\s+"(\d{14})Z/u;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/u;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

const asEmail = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 320 && EMAIL.test(value.trim()) ? value.trim() : undefined;

/** The stored sign-in as `security -w` prints it: go-keyring's base64 or hex form of a JSON document, which macOS 26 can
 * print as hex again. */
function decodeStoredLogin(output: string): string | null {
  let text = output.trim();
  if (!text.startsWith("{") && !text.startsWith("go-keyring-") && text.length % 2 === 0 && /^[0-9a-f]+$/iu.test(text)) {
    text = Buffer.from(text, "hex").toString("utf8").trim();
  }
  if (text.startsWith("go-keyring-base64:")) {
    const encoded = text.slice("go-keyring-base64:".length);
    const bytes = Buffer.from(encoded, "base64");
    return encoded && bytes.toString("base64") === encoded ? bytes.toString("utf8") : null;
  }
  if (text.startsWith("go-keyring-encoded:")) {
    const encoded = text.slice("go-keyring-encoded:".length);
    return /^(?:[\da-f]{2})+$/iu.test(encoded) ? Buffer.from(encoded, "hex").toString("utf8") : null;
  }
  return text;
}

/** The email a stored sign-in names: `id_token_email` (1.5.26), or the verified email of its `id_token` claims. */
export function emailOfStoredLogin(output: string): string | undefined {
  const document = decodeStoredLogin(output);
  if (document === null || document.length > MAX_OUTPUT_BYTES) return undefined;
  let value: unknown;
  try { value = JSON.parse(document); } catch { return undefined; }
  const login = asRecord(value);
  if (!login) return undefined;
  const direct = asEmail(login.id_token_email);
  if (direct) return direct;
  const idToken = login.id_token ?? asRecord(login.token)?.id_token;
  const part = typeof idToken === "string" ? idToken.split(".")[1] : undefined;
  if (!part || !/^[\w-]+$/u.test(part)) return undefined;
  try {
    const claims = asRecord(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
    return claims?.email_verified === true ? asEmail(claims.email) : undefined;
  } catch {
    return undefined;
  }
}

const runSystem: RunProcess = (file, args, options) => new Promise((resolve) => {
  try {
    execFile(file, [...args], { timeout: options.timeoutMs, maxBuffer: options.maxBytes, windowsHide: true, shell: false, encoding: "utf8" }, (error: ExecFileException | null, stdout) => {
      resolve({
        code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
        stdout: typeof stdout === "string" ? stdout : "",
        timedOut: error?.killed === true,
      });
    });
  } catch {
    resolve({ code: null, stdout: "", timedOut: false });
  }
});

/** Security: this computer's sign-in is its owner's alone. A Cloud, a hosted workspace and a boxed engine are shared,
 * a sealed fixture is cut off from the machine, and the test runner never reads the real keychain. */
export function serverMayUseComputerLogin(env: NodeJS.ProcessEnv = process.env, boxed: () => boolean = () => botBox.enabled()): boolean {
  return !sealedFixture(env) && !env.VITEST && !boxed() && !cloudHomeConfigured(env) && !hostedWorkspaceConfigured(env);
}

export function createComputerLogin(deps: ComputerLoginDeps): ComputerLogin {
  let reading: { at: number; state: ComputerLoginState; revision: string | null } | null = null;
  let reads: Promise<{ state: ComputerLoginState; revision: string | null }> | null = null;
  let stored: { revision: string; email: string | undefined } | null = null;
  let storedRead: { revision: string; email: Promise<string | undefined> } | null = null;

  const available = () => deps.platform === "darwin" && deps.allowed();

  async function unlocked(keychain: string | undefined): Promise<boolean> {
    const result = await deps.run(OSASCRIPT, ["-l", "JavaScript", "-e", KEYCHAIN_LOCK_CHECK, ...(keychain ? ["--", keychain] : [])], { timeoutMs: KEYCHAIN_WAIT_MS, maxBytes: 4 * 1024 });
    return !result.timedOut && result.code === 0 && result.stdout.trim() === "unlocked";
  }

  async function read(): Promise<{ state: ComputerLoginState; revision: string | null }> {
    const found = await deps.run(SECURITY, ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT], { timeoutMs: KEYCHAIN_WAIT_MS, maxBytes: MAX_OUTPUT_BYTES });
    if (found.timedOut) return { state: "unknown", revision: null };
    if (found.code === ITEM_NOT_FOUND) return { state: "absent", revision: null };
    if (found.code !== 0 || !found.stdout) return { state: "unknown", revision: null };
    if (!(await unlocked(KEYCHAIN_PATH.exec(found.stdout)?.[1]))) return { state: "unknown", revision: null };
    const revision = `${CREATED.exec(found.stdout)?.[1] ?? ""}:${MODIFIED.exec(found.stdout)?.[1] ?? ""}`;
    return { state: "present", revision };
  }

  async function current(): Promise<{ state: ComputerLoginState; revision: string | null }> {
    if (reading !== null && deps.now() - reading.at < READING_FRESH_MS) return reading;
    reads ??= read().then((answer) => {
      reading = { at: deps.now(), ...answer };
      return answer;
    }).finally(() => { reads = null; });
    return reads;
  }

  /** Read once for each rewrite of the keychain item, a refusal or a timeout included, so a keychain dialog is not
   * raised twice for the same item. */
  async function storedEmail(revision: string): Promise<string | undefined> {
    if (stored?.revision === revision) return stored.email;
    if (storedRead?.revision === revision) return storedRead.email;
    const email = deps.run(SECURITY, ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"], { timeoutMs: KEYCHAIN_WAIT_MS, maxBytes: MAX_OUTPUT_BYTES })
      .then((result) => result.timedOut || result.code !== 0 ? undefined : emailOfStoredLogin(result.stdout))
      .then((address) => {
        stored = { revision, email: address };
        return address;
      })
      .finally(() => { if (storedRead?.revision === revision) storedRead = null; });
    storedRead = { revision, email };
    return email;
  }

  async function appUsername(): Promise<string | undefined> {
    try {
      const file = join(deps.home(), "Library", "Application Support", "Antigravity", "app_storage.json");
      if ((await stat(file)).size > MAX_APP_STORAGE_BYTES) return undefined;
      return asEmail(asRecord(JSON.parse(await readFile(file, "utf8")))?.[APP_USERNAME_KEY]);
    } catch {
      return undefined;
    }
  }

  return {
    available,
    async state() {
      return available() ? (await current()).state : "absent";
    },
    async email() {
      if (!available()) return undefined;
      const { state, revision } = await current();
      if (state !== "present") return undefined;
      const own = revision === null ? undefined : await storedEmail(revision).catch(() => undefined);
      return own ?? await appUsername();
    },
  };
}

export const computerLogin: ComputerLogin = createComputerLogin({
  platform: process.platform,
  run: runSystem,
  home: homedir,
  now: Date.now,
  allowed: () => serverMayUseComputerLogin(),
});

/** The file in an account's profile folder that holds `left` after Sign out and `joined` after Use this account. */
export const COMPUTER_LOGIN_CHOICE = "computer-login";

type Choice = "left" | "joined";

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

async function chosen(profileDirectory: string): Promise<Choice | undefined> {
  try {
    const text = (await readFile(join(profileDirectory, COMPUTER_LOGIN_CHOICE), "utf8")).trim();
    return text === "left" || text === "joined" ? text : undefined;
  } catch {
    return undefined;
  }
}

async function choose(profileDirectory: string, choice: Choice): Promise<void> {
  await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(profileDirectory, COMPUTER_LOGIN_CHOICE), choice, { mode: 0o600 });
}

export async function computerLoginUse(profileDirectory: string, ownTokenFile: string, followsByDefault: boolean): Promise<ComputerLoginUse> {
  if (!computerLogin.available() || await exists(ownTokenFile) || (await computerLogin.state()) !== "present") return "none";
  const choice = await chosen(profileDirectory);
  return choice === "joined" || (choice === undefined && followsByDefault) ? "following" : "offered";
}

export const leaveComputerLogin = (profileDirectory: string): Promise<void> => choose(profileDirectory, "left");

export const rejoinComputerLogin = (profileDirectory: string): Promise<void> => choose(profileDirectory, "joined");
