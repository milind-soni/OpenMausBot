// The shared fixture of server/index*.test.ts: one server on fake engines and stubbed providers per test file,
// started by useIndexServer() and drained between tests by drainSharedServer().
// The config pins one deliberately unknown driver, so the suite is deterministic with or without agent CLIs installed.
import { storedThread } from "./registry.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { afterAll, beforeAll, expect,  } from "vitest";
import { z } from "zod";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { PHONE_SECRET_INFO, phoneSecretAAD, type PhoneSecretContext } from "../phone-secret.ts";
import { workerPort } from "./worker-port.ts";
import { freePortBlock } from "./ports.ts";
import { hostTimeout } from "./host-timeout.ts";

/** The stubs' state the tests set: one object, since a test file cannot assign another module's `let`. */
export const fx = {
  /** Holds a "box_slow" credential check open until released; unset, it takes 150 ms. */
  boatSlowHold: null as Promise<void> | null,
  managedBoatRows: [] as Array<Record<string, unknown>>,
  managedBoatListRowsOverride: null as Array<Record<string, unknown>> | null,
  managedBoatListStatus: 200,
  managedBoatStopDelayMs: 0,
  managedBoatRenameDelayMs: 0,
  managedBoatListGate: null as DeferredGate | null,
  managedBoatCreateGate: null as DeferredGate | null,
  managedBoatDeleteGate: null as DeferredGate | null,
  managedBoatCreateMode: "refuse" as ManagedBoatCreateMode,
  managedBoatCreateId: "bx_cdefghjk",
  managedBoatCreateName: "",
  managedBoatDeletionStatuses: [] as ManagedBoatDeletionStatus[],
  managedBoatLastDeletionStatus: "completed" as ManagedBoatDeletionStatus,
  managedBoatDeletionTarget: "",
  managedBoatDeleteRemovesRow: true,
  connectorAccounts: [] as Array<{ id: string; alias?: string; status: string; toolkit: { slug: string } }>,
  connectorAccountsGate: null as DeferredGate | null,
  connectorBrokerConnectedGate: null as DeferredGate | null,
  // Project keys served by the stubbed marketplace catalog; empty means composio falls back to its curated list.
  connectorCatalogToolkits: [] as Array<{ slug: string; name: string }>,
  // The ak_good project's own auth configs (a Xero OAuth app), and the auth_configs each new Session named.
  connectorAuthConfigs: [] as Array<{ id: string; status: string; is_composio_managed: boolean; toolkit: { slug: string } }>,
};

export const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = join(SERVER_DIR, "..");
export const FAKE_CLAUDE_CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
export const FAKE_MCP_SERVER = join(SERVER_DIR, "testing", "fake-mcp-server.ts");
// Picked, not reserved: useIndexServer() picks again when another process already listens there.
export let PORT = workerPort(18800, 10_000);
export let BASE = `http://127.0.0.1:${PORT}`;
export let WEBHOOK_PORT = workerPort(39000, 10_000);
export let WEBHOOK_BASE = `http://127.0.0.1:${WEBHOOK_PORT}`;
export const TEST_CAPABILITY_KEY = "index-fixture-internal-capability";

export async function mintTestCapability(
  baseUrl: string,
  botId: string,
  threadId: string,
  options: { kind?: "agents" | "connectors" | "computer"; skillAuthoring?: boolean; deliversSavedFiles?: boolean } = {},
): Promise<string> {
  const response = await fetch(`${baseUrl}/api/testing/internal-capability`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openmausbot-test-capability": TEST_CAPABILITY_KEY,
    },
    body: JSON.stringify({
      botId,
      threadId,
      kind: options.kind ?? "agents",
      skillAuthoring: options.skillAuthoring ?? false,
      ...(options.deliversSavedFiles ? { deliversSavedFiles: true } : {}),
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

export const PHONE_SECRET_TEST_IDENTITY = {
  type: "openmausbot:phone-secret-key",
  version: 1,
  keyId: "taWSR_nZ7ojlH_0Z3tar6Q",
  privateKey: {
    kty: "EC",
    crv: "P-256",
    x: "g8FDXb91acXUNkuxNk7dWDQ0aN2zn6On2HeOGOvZOjs",
    y: "bJelczS0LM82rfXV68PmSJhz2ePosj3fL974XckCpDU",
    d: "5B-SwYLGXc04u4v7YLpzFrwj2JjysBFaJevOPl3h3Zg",
  },
} as const;
export const phoneSecretTestSuite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});

export async function sealPhoneSecretForTest(
  context: Omit<PhoneSecretContext, "encapsulatedKey" | "ciphertext">,
  value: string,
): Promise<PhoneSecretContext> {
  const publicKey = await phoneSecretTestSuite.kem.deserializePublicKey(Buffer.concat([
    Buffer.from([4]),
    Buffer.from(PHONE_SECRET_TEST_IDENTITY.privateKey.x, "base64url"),
    Buffer.from(PHONE_SECRET_TEST_IDENTITY.privateKey.y, "base64url"),
  ]));
  const sender = await phoneSecretTestSuite.createSenderContext({
    recipientPublicKey: publicKey,
    info: new TextEncoder().encode(PHONE_SECRET_INFO),
  });
  const ciphertext = await sender.seal(new TextEncoder().encode(value), phoneSecretAAD(context));
  return {
    ...context,
    encapsulatedKey: Buffer.from(sender.enc).toString("base64url"),
    ciphertext: Buffer.from(ciphertext).toString("base64url"),
  };
}

export let child: ChildProcess;
/** stands in for the boat provider so config saving never touches the network */
export let boatStub: Server;
export let boatStubPort = 0;
export const boatRouteCalls: Array<{ method: string; path: string }> = [];
export const boatPromptBodies: Array<Record<string, unknown>> = [];
export let boatSlowRequestCount = 0;
export type DeferredGate = {
  wait: Promise<void>;
  release: () => void;
  entered: Promise<void>;
  enter: () => void;
};
export const deferredGate = (): DeferredGate => {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release, entered, enter };
};
export const managedBoatRejectedTokens = new Set<string>();
export const managedBoatCreateBodies: Array<Record<string, unknown>> = [];
export type ManagedBoatCreateMode = "refuse" | "ambiguous" | "fail-rename" | "success";
export const managedBoatCreatedIds = new Set<string>();
export const managedBoatDeleteConfirmations: Array<{ boxId: string; confirmation?: string }> = [];
export type ManagedBoatDeletionStatus = "pending" | "processing" | "blocked" | "completed";
export const managedBoatDeletionOperationId = "bdop_0123456789abcdef0123456789abcdef";
export let home: string;
export let staticDir: string;
export let fakeClaudeDump: string;
export let fakeClaudePrompts: string;
/** While this file exists, the hanging fake engine ends its turn normally: a finished turn, never a Stop. */
export let fakeClaudeRelease: string;
export let oneShotTextFile: string;
export let oneShotTextDump: string;
export let setupAnswersFile: string;
export let setupAnswersDump: string;
export let fakeDockerFixture: string;
export let fakeVpsFixture: string;
export let fakeDockerLog: string;
export let fakeSshLog: string;
export let fakeSshUnavailable: string;
export let stderr = "";
export const connectorLinkRequests: Array<{ toolkit: string; alias?: string }> = [];
export const connectorSessionAuthConfigs: Array<Record<string, string> | undefined> = [];
export const connectorAuthConfigEdits: Array<{ id: string; body: unknown }> = [];
export const connectorRelayCalls: Array<{ transportSessionId: string; body: any }> = [];
export const browserCapabilityCalls: Array<{ operation: string; authorization?: string; body: any }> = [];
export let browserRevokeFailuresRemaining = 0;
export let browserRegisterDelayMs = 0;

export const managedBoatNameForFixture = (botId: string): string => {
  // boat.ts scopes provider names to the server installation, whose HOME differs from this process's: derive the row from its id.
  const environmentId = readFileSync(join(home, ".openmausbot", "environment-id"), "utf8").trim();
  const environmentScope = createHash("sha256").update(environmentId).digest("hex").slice(0, 12);
  const botPrefix = botId.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, "") || "bot";
  const botHash = createHash("sha256").update(botId).digest("hex").slice(0, 6);
  return `ogb-${environmentScope}-${botPrefix}-${botHash}`;
};

export const managedVpsNameForFixture = (botId: string): string => {
  const botPrefix = botId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "bot";
  const botHash = createHash("sha256").update(botId).digest("hex").slice(0, 12);
  return `openmausbot-vps-${botPrefix}-${botHash}`;
};

export const expectStoppedTestServerCleanly = (serverChild: ChildProcess, capturedStderr: string): void => {
  // POSIX SIGTERM reaches the graceful-shutdown handler (exit 0); on Windows Node maps it to TerminateProcess and reports
  // signalCode instead. Accept only that exact Windows shape, so a crash or SIGKILL escalation still fails.
  const requestedWindowsStop = process.platform === "win32"
    && serverChild.exitCode === null
    && serverChild.signalCode === "SIGTERM";
  expect(serverChild.exitCode === 0 || requestedWindowsStop, capturedStderr).toBe(true);
};

export const waitForIsolatedServer = async (
  serverChild: ChildProcess,
  port: number,
  capturedStderr: () => string,
): Promise<void> => {
  // A guard against a hung boot, not a measure of it: a cold Windows start of the server can pass 20 s.
  const deadline = Date.now() + hostTimeout(20_000);
  let lastObservedHealth = "none";
  for (;;) {
    if (serverChild.exitCode !== null || serverChild.signalCode !== null) {
      throw new Error(
        `isolated server exited before becoming healthy `
        + `(code=${String(serverChild.exitCode)}, signal=${String(serverChild.signalCode)}).\n${capturedStderr()}`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.status === 200) {
        const health = await response.json() as { app?: unknown; pid?: unknown; static?: unknown };
        lastObservedHealth = JSON.stringify(health);
        if (health.app === "openmausbot" && health.pid === serverChild.pid && health.static === true) {
          // The port answers while the startup hooks still run; a SIGTERM in that window kills the child outright
          // because the graceful-shutdown handler installs only once boot completes. The webhook receiver status
          // reports `starting` until the hooks and the receiver bind settle — the same flag the launchers wait on.
          const ingress = await fetch(`http://127.0.0.1:${port}/api/webhooks`)
            .then((webhooks) => (webhooks.ok ? webhooks.json() : null))
            .then((body) => (body as { ingress?: { starting?: unknown } } | null)?.ingress)
            .catch(() => null);
          if (ingress?.starting !== true) return;
          lastObservedHealth = `${lastObservedHealth} ingress=${JSON.stringify(ingress)}`;
        }
      }
    } catch {
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `isolated server never became healthy (last health: ${lastObservedHealth}).\n${capturedStderr()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

export const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

/** A conversation's saved title: a bot's main thread shows as Main on the wire until a person names it. */
export const storedTitle = (botId: string, threadId: string): string | undefined => {
  try {
    return storedThread(join(home, ".openmausbot"), botId, threadId)?.title;
  } catch {
    return undefined;
  }
};

export const releaseTurn = async (botId: string) => {
  writeFileSync(fakeClaudeRelease, "release");
  try {
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
      .find((candidate: { id: string }) => candidate.id === botId)?.busy, { timeout: 10_000, interval: 20 }).toBe(false);
  } finally {
    rmSync(fakeClaudeRelease, { force: true });
  }
};

export const asPairedPerson = async (label: string) => {
  const opened = await api("POST", "/api/auth/pairing", {});
  expect(opened.status).toBe(200);
  const paired = await fetch(`${BASE}/api/auth/pair`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": label },
    body: JSON.stringify({ code: opened.body.code }),
  });
  const body = await paired.json() as any;
  expect(paired.status).toBe(200);
  return {
    token: body.token as string,
    label: body.session.label as string,
    call: async (method: string, path: string, payload?: unknown) => {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${body.token}`, ...(payload ? { "content-type": "application/json" } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      return { status: res.status, body: await res.json() as any };
    },
  };
};

export const chiefRoomRequest = async (baseUrl: string, token: string, route: "create-room" | "manage-room", body: unknown) => {
  const response = await fetch(`${baseUrl}/api/internal/${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

export const delayedJsonBody = async (
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  const raw = JSON.stringify(body);
  const req = request(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(raw),
      expect: "100-continue",
      ...headers,
    },
  });
  const response = new Promise<{ status: number; body: any }>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) });
        } catch (error) {
          reject(error);
        }
      });
    });
  });
  // A failed assertion may destroy the held request before finish is called.
  void response.catch(() => {});
  const accepted = once(req, "continue");
  req.flushHeaders();
  await accepted;
  return {
    finish: () => { req.end(raw); return response; },
    close: () => req.destroy(),
  };
};

export const claudePrompts = (file = fakeClaudePrompts): string[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
export const COMPUTER_FREE_NOTE = "OpenMausBot computer update: the computer this conversation waited for is free again. Continue the task that parked waiting for it.";

/** The running turn's first screen call, which is what takes a cloud computer; the answer waits while another turn has it. */
export const reachForComputer = async () => {
  const dump = await readJsonFileWhenReady<{ mcpConfig: { mcpServers: { computer: { env: Record<string, string> } } } }>(fakeClaudeDump);
  const env = dump.mcpConfig.mcpServers.computer.env;
  return fetch(`${env.OMB_HARNESS_URL}/api/internal/computer/mcp`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.OMB_MCP_TOKEN_COMPUTER}` },
    body: JSON.stringify({ method: "tools/call", params: { name: "screenshot", arguments: {} } }),
  }).catch(() => undefined);
};

export const readJsonFileWhenReady = async <T = unknown>(file: string, timeout = 5_000): Promise<T> => {
  let parsed: unknown;
  await expect.poll(() => {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
      return true;
    } catch {
      return false;
    }
  }, { timeout }).toBe(true);
  return parsed as T;
};

export const storedMessageCount = (threadId: string): number => {
  const db = new DatabaseSync(join(home, ".openmausbot", "messages.db"), { readOnly: true });
  try {
    const row = z.object({ count: z.number() }).parse(
      db.prepare("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?").get(threadId),
    );
    return row.count;
  } finally {
    db.close();
  }
};

export const uploadAvatar = async (mime = "image/png"): Promise<string> => {
  const response = await fetch(`${BASE}/api/attachments`, {
    method: "POST",
    headers: { "content-type": mime },
    body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  });
  expect(response.status).toBe(201);
  const saved = (await response.json()) as { path: string };
  const name = saved.path.replaceAll("\\", "/").split("/").pop();
  if (!name) throw new Error("attachment response did not include a filename");
  return `/api/attachments/${name}`;
};

export const statusWithHeaders = (headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: PORT, path: "/api/bots", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });

/** Starts this file's server before its first test and stops it after its last.
 *
 * The starter bot is a Chief of Staff on a fresh server, and a Chief takes a turn of its own when a routine fails and
 * adopts every new section. When this suite was one file, an early test (a team-goal lead in index.test.ts) moved the
 * Chief role to a bot it then deleted, and every later test ran with no Chief. Each file starts that way too, unless it
 * asks for the starter as it comes (`starterChief`), as index.test.ts does since that test is its own. */
export function useIndexServer(options: { starterChief?: boolean; hooks?: string[] } = {}): void {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-api-test-"));
    writeFileSync(join(home, "fake-agent-browser"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    staticDir = join(home, "static");
    fakeClaudeDump = join(home, "fake-claude-dump.json");
    fakeClaudePrompts = join(home, "fake-claude-prompts.jsonl");
    fakeClaudeRelease = join(home, "fake-claude-release");
    oneShotTextFile = join(home, "fake-claude-one-shot.txt");
    oneShotTextDump = join(home, "fake-claude-one-shot-dump.json");
    setupAnswersFile = join(home, "fake-claude-setup-answers.txt");
    setupAnswersDump = join(home, "fake-claude-setup-answers-dump.json");
    const fakeDockerDir = join(home, "fake-docker-bin");
    const fakeDockerProgram = join(fakeDockerDir, "docker-empty.mjs");
    fakeDockerFixture = join(home, ".openmausbot", "fake-unmanaged-container");
    fakeVpsFixture = join(home, ".openmausbot", "fake-vps-container.json");
    fakeDockerLog = join(home, ".openmausbot", "fake-docker-calls.log");
    fakeSshLog = join(home, ".openmausbot", "fake-ssh-calls.log");
    fakeSshUnavailable = join(home, ".openmausbot", "fake-ssh-unavailable");
    mkdirSync(fakeDockerDir, { recursive: true });
    writeFileSync(fakeDockerProgram, [
      'import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";',
      'const args = process.argv.slice(2);',
      `const fixture = ${JSON.stringify(fakeDockerFixture)};`,
      `const vpsFixture = ${JSON.stringify(fakeVpsFixture)};`,
      `const log = ${JSON.stringify(fakeDockerLog)};`,
      'if (existsSync(vpsFixture) && args[0] === "-H") {',
      '  appendFileSync(log, `${args.join(" ")}\\n`);',
      '  const spec = JSON.parse(readFileSync(vpsFixture, "utf8"));',
      '  if (args[2] === "container" && args[3] === "ls") { process.stdout.write(`${spec.id.slice(0, 12)}\\n`); process.exit(0); }',
      '  if (args[2] === "container" && args[3] === "inspect") {',
      '    process.stdout.write(JSON.stringify([{ Id: spec.id, Name: `/${spec.name}`, Config: { Labels: { "com.openmausbot.vps": "1", "com.openmausbot.container": spec.name } }, State: { Status: "exited", Running: false } }]));',
      '    process.exit(0);',
      '  }',
      '  if (args[2] === "rm" && args[3] === "-f" && args[4] === spec.id) { rmSync(vpsFixture, { force: true }); process.exit(0); }',
      '  process.exit(127);',
      '}',
      'if (existsSync(fixture)) {',
      '  appendFileSync(log, `${args.join(" ")}\\n`);',
      '  const raw = readFileSync(fixture, "utf8").trim();',
      '  let spec = null; try { spec = JSON.parse(raw); } catch {}',
      '  const expected = spec?.name ?? raw;',
      '  if (args[0] === "info") { process.stdout.write("29\\n"); process.exit(0); }',
      '  if (args[0] === "inspect" && args[1] === expected) {',
      '    const labels = spec?.managed ? { "com.openmausbot.local-vm": "1", "com.openmausbot.workspace": "1", "com.openmausbot.local-vm-target": spec.targetLabel } : {};',
      '    process.stdout.write(JSON.stringify([{ Config: { Image: "fixture", Labels: labels }, State: { Running: false }, Mounts: spec?.workspace ? [{ Type: "bind", Source: spec.workspace, Destination: "/home/cua/workspace", RW: true }] : [] }]));',
      '    process.exit(0);',
      '  }',
      '  if (args[0] === "rm" && args.at(-1) === expected && spec?.managed) { rmSync(fixture, { force: true }); process.exit(0); }',
      '  process.exit(127);',
      '}',
      'if (args[0] === "-H" && args[2] === "container" && args[3] === "ls") process.exit(0);',
      'process.stderr.write("fixture docker is unavailable for this command\\n");',
      'process.exit(127);',
    ].join("\n"));
    if (process.platform === "win32") {
      writeFileSync(
        join(fakeDockerDir, "docker.cmd"),
        '@echo off\r\nnode "%~dp0\\docker-empty.mjs" %*\r\n',
      );
    } else {
      writeFileSync(
        join(fakeDockerDir, "docker"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeDockerProgram)} "$@"\n`,
        { mode: 0o755 },
      );
      chmodSync(join(fakeDockerDir, "docker"), 0o755);
      const fakeSshProgram = join(fakeDockerDir, "ssh-empty.mjs");
      writeFileSync(fakeSshProgram, [
        'import { appendFileSync, existsSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        `appendFileSync(${JSON.stringify(fakeSshLog)}, JSON.stringify(args) + "\\n");`,
        `if (existsSync(${JSON.stringify(fakeSshUnavailable)})) { console.error("ssh: connect to host fixture-vps port 22: Connection refused"); process.exit(255); }`,
        'if (args[0] === "-F") args.splice(0, 2);',
        'if (args.length === 4 && args.slice(0, 3).join(" ") === "-O check --") process.exit(255);',
        'if (args.length === 8 && args.slice(0, 6).join(" ") === "-o BatchMode=yes -o PermitLocalCommand=no -T --" && args[7] === "true") process.exit(0);',
        'console.error("unexpected fixture SSH command"); process.exit(127);',
      ].join("\n"));
      writeFileSync(
        join(fakeDockerDir, "ssh"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeSshProgram)} "$@"\n`,
        { mode: 0o755 },
      );
    }
    // a fleet of exactly one unknown driver: no CLI probes, no network
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Packaged OpenMausBot</title>");
    writeFileSync(join(staticDir, "manifest.webmanifest"), '{"name":"Fixture web app","display":"standalone","start_url":"/"}');
    writeFileSync(join(staticDir, "assets", "smoke.css"), "body { color: white; }");
    writeFileSync(
      join(home, ".openmausbot", "config.json"),
      JSON.stringify({
        // this suite owns the one-shot's reply file (FAKE_CLAUDE_TEXT_FILE below); the setup card's tests turn its answers on
        features: { browser: false, smartSetupChoices: false },
        instances: {
          ghost: { driver: "not-a-real-driver", displayName: "Ghost" },
          claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
          // A known Codex target keeps the approval-mode routes on the trusted desktop boundary; its missing CLI keeps it unselected.
          codex: { driver: "codex", displayName: "Fixture Codex", config: { cli: join(home, "missing-codex") } },
          // A live engine without computer tools (no key, so never available): places that need a computer refuse it.
          plainApi: { driver: "openai-compat", displayName: "Fixture plain model", config: { tools: false } },
        },
      }),
    );
    writeFileSync(
      join(home, ".openmausbot", "groups.json"),
      JSON.stringify([
        {
          id: "test-dm",
          threadId: "test-dm-thread",
          name: "Private channel",
          memberIds: ["test-bot-a", "test-bot-b"],
          defaultResponder: { kind: "mentions" },
          bulletin: "",
          unread: false,
          createdAt: 1,
          dm: true,
        },
        {
          id: "test-stranded-room",
          threadId: "test-stranded-room-thread",
          name: "Stranded room",
          memberIds: ["test-bot-a"],
          defaultResponder: { kind: "member", botId: "test-bot-a" },
          bulletin: "",
          unread: false,
          createdAt: 3,
        },
        {
          id: "test-cancel-room",
          threadId: "test-cancel-room-thread",
          name: "Cancel room",
          memberIds: ["test-bot-a"],
          defaultResponder: { kind: "member", botId: "test-bot-a" },
          tasks: [{ threadId: "test-cancel-room-thread", title: "Cancel room", createdAt: 4, updatedAt: 4 }],
          bulletin: "",
          unread: false,
          createdAt: 4,
        },
        {
          id: "test-pinned-room",
          threadId: "test-pinned-room-thread",
          name: "Pinned room",
          memberIds: ["test-bot-a"],
          defaultResponder: { kind: "member", botId: "test-bot-a" },
          bulletin: "",
          unread: false,
          createdAt: 2,
          pinnedCwd: null,
        },
        {
          id: "test-linked-file-room",
          threadId: "test-linked-file-room-thread",
          name: "Linked file room",
          // Bot A authored the stored links before being removed from this room.
          memberIds: ["test-bot-b"],
          defaultResponder: { kind: "member", botId: "test-bot-b" },
          bulletin: "",
          unread: false,
          createdAt: 5,
          dm: true,
          pinnedCwd: null,
        },
        {
          id: "test-goal-restart-room",
          threadId: "test-goal-restart-thread",
          name: "Restarted goal room",
          memberIds: ["test-bot-a"],
          defaultResponder: { kind: "member", botId: "test-bot-a" },
          bulletin: "",
          unread: false,
          createdAt: 6,
        },
      ]),
    );
    writeFileSync(
      join(home, ".openmausbot", "bots.json"),
      JSON.stringify([
        {
          id: "test-bot-seed",
          threadId: "test-bot-seed-thread",
          name: "Seeded fixture bot",
          title: "",
          description: "",
          soul: "",
          soulHash: createHash("sha256").update("").digest("hex"),
          notifications: true,
          color: "purple",
          unread: false,
          modelSelection: { instanceId: "ghost", model: "ghost-1" },
          resumeCursors: {},
          createdAt: 0,
          tasks: [{
            threadId: "test-bot-seed-thread",
            title: "Seeded fixture bot",
            createdAt: 0,
            updatedAt: 0,
            resumeCursors: {},
            modelSelection: { instanceId: "ghost", model: "ghost-1" },
            unread: false,
          }],
        },
        {
          id: "test-bot-a",
          threadId: "test-bot-a-thread",
          name: "Test bot A",
          title: "",
          description: "",
          soul: "",
          soulHash: createHash("sha256").update("").digest("hex"),
          notifications: true,
          color: "purple",
          unread: false,
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
          resumeCursors: {},
          createdAt: 1,
          tasks: [{
            threadId: "test-bot-a-thread",
            title: "Test bot A",
            createdAt: 1,
            updatedAt: 1,
            resumeCursors: {},
            modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
            unread: false,
          }],
        },
      ]),
    );
    writeFileSync(
      join(home, ".openmausbot", "messages-test-bot-seed-thread.json"),
      JSON.stringify({
        activeLeafId: "test-bot-seed-greeting",
        messages: [{
          id: "test-bot-seed-greeting",
          at: 1,
          parentId: null,
          role: "bot",
          kind: "text",
          text: "Hi, I'm Seeded fixture bot. What would you like me to do?",
        }],
      }),
    );

    const linkedWorkspace = join(home, ".openmausbot", "workspaces", "test-bot-a");
    const linkedFile = join(linkedWorkspace, "phone report.md");
    const linkedImage = join(linkedWorkspace, "preview.png");
    const privateAttachments = join(home, ".openmausbot", "attachments");
    const userAttachment = join(privateAttachments, "shared-notes.pdf");
    const generatedImage = join(privateAttachments, "generated.png");
    mkdirSync(linkedWorkspace, { recursive: true });
    mkdirSync(privateAttachments, { recursive: true, mode: 0o700 });
    writeFileSync(linkedFile, "# Phone-ready report\n");
    writeFileSync(linkedImage, "png preview bytes");
    const linkedVideo = join(linkedWorkspace, "clip.mp4");
    writeFileSync(linkedVideo, "0123456789".repeat(100));
    writeFileSync(generatedImage, "generated image bytes");
    writeFileSync(userAttachment, "%PDF shared from the phone\n", { mode: 0o600 });
    // A picture a bot saved outside the room's folders, and the copy attach_file made of it.
    const outsideImage = join(home, "Downloads", "sideboard.png");
    const deliveredImage = join(privateAttachments, "5e1dbd0a-7c3a-4f1e-9b2d-6a0c4f8e2b71.png");
    mkdirSync(join(home, "Downloads"), { recursive: true });
    writeFileSync(outsideImage, "outside photo bytes");
    writeFileSync(deliveredImage, "delivered photo bytes");
    writeFileSync(
      join(home, ".openmausbot", "messages-test-linked-file-room-thread.json"),
      JSON.stringify({
        activeLeafId: "user-outside-file-message",
        messages: [
          {
            id: "linked-file-message",
            at: 5,
            parentId: null,
            role: "bot",
            kind: "text",
            text: `[Open the report](<${pathToFileURL(linkedFile).href}>)`,
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "prose-file-message",
            at: 6,
            parentId: "linked-file-message",
            role: "bot",
            kind: "text",
            text: `I saved another copy at ${linkedFile}.`,
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "linked-image-message",
            at: 6.5,
            parentId: "prose-file-message",
            role: "bot",
            kind: "text",
            text: `![Preview](<${pathToFileURL(linkedImage).href}>)`,
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "user-attached-file-message",
            at: 7,
            parentId: "linked-image-message",
            role: "user",
            kind: "text",
            text: `<attached-file path="${userAttachment}" name="Trip notes.exe" />`,
          },
          {
            id: "generated-image-message", at: 7.1, role: "bot", kind: "text",
            parentId: "user-attached-file-message",
            attachments: [{ kind: "image", path: generatedImage, mime: "image/png" }],
          },
          {
            id: "outside-generated-image-message", at: 7.2, role: "bot", kind: "text",
            parentId: "generated-image-message",
            attachments: [{ kind: "image", path: linkedImage, mime: "image/png" }],
          },
          {
            id: "not-image-attachment-message", at: 7.3, role: "bot", kind: "text",
            parentId: "outside-generated-image-message",
            attachments: [{ kind: "image", path: userAttachment, mime: "image/png" }],
          },
          {
            id: "user-outside-file-message",
            at: 8,
            parentId: "not-image-attachment-message",
            role: "user",
            kind: "text",
            text: `<attached-file path="${linkedFile}" />`,
          },
          // A side branch: a reply showing an outside picture, alone and then after attach_file delivered it.
          {
            id: "outside-image-message", at: 9, parentId: "user-outside-file-message", role: "bot", kind: "text",
            text: `Heidi, 51 – Sideboard\n\n![Sideboard](<${pathToFileURL(outsideImage).href}>)\n\nEinschätzung`,
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          { id: "photo-request-message", at: 10, parentId: "outside-image-message", role: "user", kind: "text", text: "Show me the photo" },
          {
            id: "delivered-image-message", at: 11, parentId: "photo-request-message", role: "bot", kind: "text", text: "",
            attachments: [{ kind: "image", path: deliveredImage, mime: "image/png", name: "sideboard.png" }],
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "delivered-image-reply-message", at: 12, parentId: "delivered-image-message", role: "bot", kind: "text",
            text: `Heidi, 51 – Sideboard\n\n![Sideboard](<${pathToFileURL(outsideImage).href}>)\n\nEinschätzung`,
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "linked-video-message", at: 13, parentId: "delivered-image-reply-message", role: "bot", kind: "text",
            text: `[Clip](<${pathToFileURL(linkedVideo).href}>) and [notes](<${pathToFileURL(linkedFile).href}>)`,
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "handoff-result-card", at: 14, parentId: "linked-video-message", role: "bot", kind: "activity",
            roomRequest: { id: "handoff-request", phase: "result" },
            attachments: [{ kind: "file", path: deliveredImage, mime: "image/png", name: "returned.png" }],
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "plain-activity-card", at: 15, parentId: "handoff-result-card", role: "bot", kind: "activity",
            tool: { name: "Did something", ok: true },
          },
        ],
      }),
    );

    // Goal orchestration is process-local: this durable card stands for a goal whose process exited before it settled.
    writeFileSync(
      join(home, ".openmausbot", "messages-test-goal-restart-thread.json"),
      JSON.stringify({
        activeLeafId: "settled-routine-goal-card",
        messages: [
          {
            id: "restarted-goal-card",
            at: 5,
            parentId: null,
            role: "bot",
            kind: "goal.run",
            text: "Goal in progress: Test bot A is coordinating this goal.",
            goalRun: {
              runId: "restarted-goal-run",
              goal: "Prepare the report",
              status: "working",
              coordinatorBotId: "test-bot-a",
              coordinatorName: "Test bot A",
              turnCount: 2,
              maxTurns: 12,
              startedAt: 4,
            },
          },
          {
            id: "settled-routine-goal-card",
            at: 6,
            parentId: "restarted-goal-card",
            role: "bot",
            kind: "goal.run",
            text: "Goal in progress: Test bot A is coordinating this goal.",
            goalRun: {
              runId: "settled-routine-goal-run",
              goal: "Ship the report",
              status: "working",
              coordinatorBotId: "test-bot-a",
              coordinatorName: "Test bot A",
              turnCount: 3,
              maxTurns: 12,
              startedAt: 5,
            },
          },
        ],
      }),
    );
    writeFileSync(
      join(home, ".openmausbot", "routines.json"),
      JSON.stringify({
        version: 1,
        routines: [],
        runs: [{
          id: "settled-routine-goal-run",
          routineId: "settled-routine",
          routineName: "Settled room goal",
          prompt: "Ship the report",
          target: "room-goal",
          goalStatus: "completed",
          groupId: "test-goal-restart-room",
          botId: "test-bot-a",
          runOn: "maus",
          scheduledFor: 5,
          status: "completed",
          manual: false,
          triggerSource: "schedule",
          threadId: "test-goal-restart-thread",
          startedAt: 5,
          finishedAt: 6,
          output: "The scheduled report shipped successfully.",
          createdAt: 5,
        }],
      }),
    );

    // An approval that outlived its turn: the card is durable, but busyBotId is in-memory only.
    writeFileSync(
      join(home, ".openmausbot", "messages-test-stranded-room-thread.json"),
      JSON.stringify({
        activeLeafId: "stranded-card",
        messages: [
          {
            id: "stranded-card",
            at: 3,
            parentId: null,
            role: "bot",
            kind: "options",
            card: {
              title: "Approval needed",
              subtitle: "rm -rf /tmp/scratch",
              options: ["Allow", "Deny"],
              requestId: "stranded-request",
              tool: "Bash",
              allowKey: "Bash:rm",
            },
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
        ],
      }),
    );

    // An unanswered approval, so "Cancel turn" has something open to close.
    writeFileSync(
      join(home, ".openmausbot", "messages-test-cancel-room-thread.json"),
      JSON.stringify({
        activeLeafId: "cancel-question-card",
        messages: [
          {
            id: "cancel-card",
            at: 4,
            parentId: null,
            role: "bot",
            kind: "options",
            card: {
              title: "Approval needed",
              subtitle: "rm -rf /tmp/scratch",
              options: ["Allow", "Deny"],
              requestId: "cancel-request",
              tool: "Bash",
              allowKey: "Bash:rm",
            },
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
          {
            id: "cancel-question-card",
            at: 5,
            parentId: "cancel-card",
            role: "bot",
            kind: "options",
            card: {
              title: "Your bot has a question",
              subtitle: "Which file should I update?",
              options: ["README", "Guide"],
              requestId: "cancel-question-request",
              requestType: "question",
            },
            from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
          },
        ],
      }),
    );

    boatStub = createServer(async (req, res) => {
      if (req.url?.startsWith("/v1/capabilities/")) {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        const operation = req.url.split("/").pop() ?? "";
        browserCapabilityCalls.push({
          operation,
          authorization: Array.isArray(req.headers.authorization) ? undefined : req.headers.authorization,
          body,
        });
        if (req.headers.authorization !== `Bearer ${"c".repeat(64)}`) {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "unauthorized" }));
        }
        if (operation === "revoke" && browserRevokeFailuresRemaining > 0) {
          browserRevokeFailuresRemaining -= 1;
          res.writeHead(503, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "temporary failure" }));
        }
        if (operation === "register" && browserRegisterDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, browserRegisterDelayMs));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(operation === "register" ? { ok: true, expiresAt: body.expiresAt } : { ok: true }));
      }
      if (req.url?.startsWith("/api/v3.1/connected_accounts") || req.url?.startsWith("/api/v3/toolkits")) {
        if (req.url.startsWith("/api/v3.1/connected_accounts") && fx.connectorAccountsGate) {
          const gate = fx.connectorAccountsGate;
          fx.connectorAccountsGate = null;
          gate.enter();
          await gate.wait;
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          items: req.url.startsWith("/api/v3.1/connected_accounts") ? fx.connectorAccounts : fx.connectorCatalogToolkits,
        }));
      }
      if (req.url?.startsWith("/api/v3.1/auth_configs") && req.headers["x-api-key"] === "ak_good") {
        const id = req.url.match(/^\/api\/v3\.1\/auth_configs\/([\w-]+)/)?.[1];
        if (req.method === "PATCH" && id) {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          connectorAuthConfigEdits.push({ id, body: JSON.parse(raw) });
        }
        const found = id ? fx.connectorAuthConfigs.find((config) => config.id === id) : undefined;
        res.writeHead(id && !found ? 404 : 200, { "content-type": "application/json" });
        return res.end(JSON.stringify(id ? found ?? { error: { message: "Auth config not found" } } : { items: fx.connectorAuthConfigs }));
      }
      if (req.url?.startsWith("/api/v3.1/tool_router/session")) {
        if (req.headers["x-api-key"] !== "ak_good") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "invalid project key" } }));
        }
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        if (req.url.includes("/toolkits")) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ items: [{ slug: "gmail", connected_account: { id: "ca_personal", status: "ACTIVE" } }] }));
        }
        if (req.url.endsWith("/link")) {
          connectorLinkRequests.push(body);
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ redirect_url: "https://connect.composio.dev/fixture-only" }));
        }
        if (req.method === "POST" || req.method === "PATCH") connectorSessionAuthConfigs.push(body.auth_configs);
        res.writeHead(201, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          session_id: "trs_config_test",
          mcp: { type: "http", url: "https://app.composio.dev/tool_router/v3/trs_config_test/mcp" },
          config: { user_id: body.user_id },
        }));
      }
      if (req.url?.startsWith("/broker/v1/connectors/connected") && fx.connectorBrokerConnectedGate) {
        const gate = fx.connectorBrokerConnectedGate;
        fx.connectorBrokerConnectedGate = null;
        gate.enter();
        await gate.wait;
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ services: {}, complete: true }));
      }
      if (req.url?.startsWith("/broker/v1/mcp")) {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : null;
        connectorRelayCalls.push({
          transportSessionId: typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : "",
          body,
        });
        const requestId = body && typeof body === "object" && "id" in body ? (body as { id: unknown }).id : null;
        // The grant editor's inventory walks the same handshake a mounted bot performs: initialize, then tools/list.
        if (body && typeof body === "object" && (body as { method?: unknown }).method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp-session-grants" });
          return res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "composio-stub", version: "1" },
            },
          }));
        }
        if (body && typeof body === "object" && (body as { method?: unknown }).method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            result: {
              tools: [
                { name: "GMAIL_SEND_EMAIL", description: "Send  an email" },
                // A repeat listing must not duplicate the picker entry.
                { name: "GMAIL_SEND_EMAIL", description: "duplicate listing" },
                { name: "GMAIL_FETCH_EMAILS", description: "Fetch emails" },
                { name: "SLACK_POST_MESSAGE", description: "a".repeat(300) },
                // Platform meta-tools, connection flows and names without a service prefix are never per-tool grants.
                { name: "COMPOSIO_SEARCH_TOOLS", description: "meta" },
                { name: "GMAIL_MANAGE_CONNECTIONS", description: "flow" },
                { name: "gmail_send_email", description: "bad case" },
                { name: "PLATFORM", description: "no service" },
              ],
            },
          }));
        }
        // Google's answer, as Composio relays it, when the connection lacks a permission the action needs.
        const calledTool = body && typeof body === "object" ? ((body as { params?: { name?: unknown } }).params?.name) : undefined;
        if (calledTool === "GMAIL_CREATE_FILTER") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            result: {
              content: [{ type: "text", text: JSON.stringify({
                successful: false,
                error: "403 Forbidden: {\"error\":{\"code\":403,\"message\":\"Request had insufficient authentication scopes.\",\"status\":\"PERMISSION_DENIED\",\"details\":[{\"reason\":\"ACCESS_TOKEN_SCOPE_INSUFFICIENT\",\"domain\":\"googleapis.com\"}]}}",
              }) }],
              isError: true,
            },
          }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          result: { content: [{ type: "text", text: "relay-ok" }] },
        }));
      }
      if (
        req.headers.authorization === "Bearer box_slow"
        && new URL(req.url ?? "/", "http://box.invalid").pathname === "/sandboxes"
      ) {
        boatSlowRequestCount += 1;
        await (fx.boatSlowHold ?? new Promise((resolve) => setTimeout(resolve, 150)));
      }
      if (
        req.headers.authorization === "Bearer box_route" ||
        req.headers.authorization === "Bearer box_route_rotated"
      ) {
        const method = req.method ?? "GET";
        const path = req.url ?? "/";
        const requestUrl = new URL(path, "http://box.invalid");
        boatRouteCalls.push({ method, path });
        if (managedBoatRejectedTokens.has(String(req.headers.authorization))) {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ ok: false, code: "unauthorized" }));
        }
        if (method === "GET" && requestUrl.pathname === "/sandboxes") {
          const listGate = fx.managedBoatListGate;
          if (listGate) {
            listGate.enter();
            await listGate.wait;
          }
          res.writeHead(fx.managedBoatListStatus, { "content-type": "application/json" });
          return res.end(JSON.stringify(
            fx.managedBoatListStatus === 200
              ? { ok: true, sandboxes: fx.managedBoatListRowsOverride ?? fx.managedBoatRows, pageInfo: { nextCursor: null } }
              : { ok: false, message: "fixture list unavailable" },
          ));
        }
        if (method === "GET" && requestUrl.pathname === `/deletion-operations/${managedBoatDeletionOperationId}`) {
          fx.managedBoatLastDeletionStatus = fx.managedBoatDeletionStatuses.shift() ?? fx.managedBoatLastDeletionStatus;
          if (fx.managedBoatLastDeletionStatus === "completed" && fx.managedBoatDeletionTarget) {
            fx.managedBoatRows = fx.managedBoatRows.filter((row) => row.id !== fx.managedBoatDeletionTarget);
            managedBoatCreatedIds.delete(fx.managedBoatDeletionTarget);
          }
          return res.end(JSON.stringify({
            ok: true,
            type: "deletion.operation",
            operation: {
              id: managedBoatDeletionOperationId,
              kind: "sandbox",
              targetId: fx.managedBoatDeletionTarget,
              status: fx.managedBoatLastDeletionStatus,
            },
          }));
        }
        res.setHeader("content-type", "application/json");
        res.statusCode = 200;
        if (method === "POST" && /^\/sandboxes\/[^/]+\/prompt$/.test(path)) {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          boatPromptBodies.push(JSON.parse(raw));
          return res.end(JSON.stringify({ ok: true }));
        }
        if (method === "POST" && path === "/sandboxes") {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          managedBoatCreateBodies.push(raw ? JSON.parse(raw) : {});
          if (fx.managedBoatCreateGate) {
            fx.managedBoatCreateGate.enter();
            await fx.managedBoatCreateGate.wait;
          }
          if (fx.managedBoatCreateMode === "ambiguous") {
            res.statusCode = 503;
            return res.end(JSON.stringify({ ok: false, message: "provider outcome is unknown" }));
          }
          if (fx.managedBoatCreateMode === "fail-rename" || fx.managedBoatCreateMode === "success") {
            managedBoatCreatedIds.add(fx.managedBoatCreateId);
            res.statusCode = 201;
            return res.end(JSON.stringify({
              ok: true,
              sandbox: { id: fx.managedBoatCreateId, state: "idle" },
            }));
          }
          return res.end(JSON.stringify({ ok: false, message: "fixture refused create" }));
        }
        if (method === "GET" && path === "/sandboxes/route-box") {
          return res.end(JSON.stringify({ ok: true, sandbox: { id: "route-box", state: "running" } }));
        }
        if (method === "POST" && path === "/sandboxes/route-box/commands") {
          return res.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
        }
        if (method === "POST" && path === "/sandboxes/route-box/desktop?vnc=1") {
          return res.end(JSON.stringify({ ok: true, desktopUrl: "https://desktop.invalid/route-box" }));
        }
        const boatMatch = requestUrl.pathname.match(/^\/sandboxes\/(bx_[23456789abcdefghjkmnpqrstuvwxyz]{8})$/);
        if (method === "GET" && boatMatch) {
          const row = fx.managedBoatRows.find((candidate) => candidate.id === boatMatch[1]);
          const exists = row ?? (managedBoatCreatedIds.has(boatMatch[1]!)
            ? { id: boatMatch[1], name: `provider-${boatMatch[1]}`, state: "idle" }
            : null);
          if (!exists) {
            res.statusCode = 404;
            return res.end(JSON.stringify({ ok: false, message: "not found" }));
          }
          return res.end(JSON.stringify({ ok: true, sandbox: exists }));
        }
        if (method === "PATCH" && boatMatch) {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const requestedName = raw ? JSON.parse(raw).name : undefined;
          if (fx.managedBoatRenameDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, fx.managedBoatRenameDelayMs));
          }
          if (fx.managedBoatCreateMode === "fail-rename") {
            res.statusCode = 503;
            return res.end(JSON.stringify({ ok: false, message: "rename unavailable" }));
          }
          fx.managedBoatRows = [
            ...fx.managedBoatRows.filter((candidate) => candidate.id !== boatMatch[1]),
            { id: boatMatch[1], name: fx.managedBoatCreateName || requestedName, state: "idle" },
          ];
          return res.end(JSON.stringify({ ok: true, sandbox: fx.managedBoatRows.at(-1) }));
        }
        const desktopMatch = requestUrl.pathname.match(/^\/sandboxes\/(bx_[23456789abcdefghjkmnpqrstuvwxyz]{8})\/desktop$/);
        if (method === "POST" && desktopMatch) {
          return res.end(JSON.stringify({ ok: true, desktopUrl: `https://desktop.invalid/${desktopMatch[1]}` }));
        }
        const commandMatch = requestUrl.pathname.match(/^\/sandboxes\/(bx_[23456789abcdefghjkmnpqrstuvwxyz]{8})\/commands$/);
        if (method === "POST" && commandMatch) {
          return res.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
        }
        const stopMatch = requestUrl.pathname.match(/^\/sandboxes\/(bx_[23456789abcdefghjkmnpqrstuvwxyz]{8})\/stop$/);
        if (method === "POST" && stopMatch) {
          if (fx.managedBoatStopDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, fx.managedBoatStopDelayMs));
          }
          fx.managedBoatRows = fx.managedBoatRows.map((row) => row.id === stopMatch[1] ? { ...row, state: "archived" } : row);
          return res.end(JSON.stringify({ ok: true }));
        }
        const deleteMatch = requestUrl.pathname.match(/^\/sandboxes\/(bx_[23456789abcdefghjkmnpqrstuvwxyz]{8})$/);
        if (method === "DELETE" && deleteMatch) {
          if (fx.managedBoatCreateMode === "fail-rename" && managedBoatCreatedIds.has(deleteMatch[1]!)) {
            res.statusCode = 503;
            return res.end(JSON.stringify({ ok: false, message: "cleanup unavailable" }));
          }
          const confirmation = Array.isArray(req.headers["x-ascii-confirm-delete"])
            ? req.headers["x-ascii-confirm-delete"][0]
            : req.headers["x-ascii-confirm-delete"];
          managedBoatDeleteConfirmations.push({ boxId: deleteMatch[1], confirmation });
          if (confirmation !== deleteMatch[1]) {
            res.statusCode = 409;
            return res.end(JSON.stringify({ ok: false, message: "confirmation mismatch" }));
          }
          const deleteGate = fx.managedBoatDeleteGate;
          if (deleteGate) {
            deleteGate.enter();
            await deleteGate.wait;
          }
          if (fx.managedBoatDeleteRemovesRow) {
            fx.managedBoatRows = fx.managedBoatRows.filter((row) => row.id !== deleteMatch[1]);
            managedBoatCreatedIds.delete(deleteMatch[1]!);
          }
          res.statusCode = 202;
          if (fx.managedBoatDeletionStatuses.length || !fx.managedBoatDeleteRemovesRow) {
            fx.managedBoatDeletionTarget = deleteMatch[1]!;
            fx.managedBoatLastDeletionStatus = fx.managedBoatDeletionStatuses.shift() ?? "pending";
            return res.end(JSON.stringify({
              ok: true,
              type: "deletion.operation",
              operation: {
                id: managedBoatDeletionOperationId,
                kind: "sandbox",
                targetId: deleteMatch[1],
                status: fx.managedBoatLastDeletionStatus,
              },
            }));
          }
          return res.end(JSON.stringify({ ok: true, type: "deletion.operation" }));
        }
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.headers.authorization === "Bearer box_unavailable") {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, message: "fixture outage" }));
      }
      const ok = req.headers.authorization === "Bearer box_good" || req.headers.authorization === "Bearer box_slow";
      const directBoatRead = /^\/sandboxes\/bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/.test(req.url ?? "");
      res.writeHead(ok && directBoatRead ? 404 : ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(
        ok && directBoatRead
          ? { ok: false, message: "not found" }
          : ok
            ? { ok: true, sandboxes: [] }
            : { ok: false, code: "unauthorized" },
      ));
    });
    await new Promise<void>((r) => boatStub.listen(0, "127.0.0.1", r));
    boatStubPort = (boatStub.address() as { port: number }).port;

    // Emulates only our temporary browser executable (also on Windows, where the marker is not executable).
    const browserPrelude = `data:text/javascript,${encodeURIComponent(`
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import path from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = childProcess.spawn;
      const base = ${JSON.stringify(home)};
      childProcess.spawn = function(command, args, options) {
        if (command !== process.env.OMB_AGENT_BROWSER_PATH) return spawn(command, args, options);
        const program = 'const fs = require("node:fs"); const path = require("node:path"); '
          + 'const base = ' + JSON.stringify(base) + '; '
          + 'fs.appendFileSync(path.join(base, "browser-calls.jsonl"), JSON.stringify({args: process.argv.slice(1), session: process.env.AGENT_BROWSER_SESSION}) + "\\\\n"); '
          + 'if (process.argv[1] === "session" && process.argv[2] === "list") fs.writeSync(1, JSON.stringify({ success: true, data: { sessions: [] } })); '
          + 'process.exit(fs.existsSync(path.join(base, "browser-clear-fails")) ? 1 : 0);';
        return spawn(process.execPath, ["-e", program, ...args], options);
      };
      const read = fs.read;
      fs.read = Object.defineProperties(function(input, ...args) {
        const gate = path.join(base, "browser-upload-read-gate");
        if (!fs.existsSync(gate) || fs.fstatSync(input).ino !== fs.statSync(fs.readFileSync(gate, "utf8")).ino) {
          return read(input, ...args);
        }
        fs.rmSync(gate);
        fs.writeFileSync(gate + ".entered", "");
        const timer = setInterval(() => {
          if (!fs.existsSync(gate + ".release")) return;
          clearInterval(timer);
          read(input, ...args);
        }, 10);
      }, Object.getOwnPropertyDescriptors(read));
      syncBuiltinESMExports();
    `)}`;
    const start = () => spawn(process.execPath, ["--import", browserPrelude, ...["exit-with-parent.mjs", ...(options.hooks ?? [])].flatMap((hook) => ["--import", pathToFileURL(join(SERVER_DIR, "testing", hook)).href]), join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        HOME: home,
        USERPROFILE: home,
        OMB_PORT: String(PORT),
        OMB_WEBHOOK_PORT: String(WEBHOOK_PORT),
        // The fixture picked these ports: a child that relocates would have the
        // driver's checks answered by a foreign server, so it must fail instead.
        OMB_PORT_PINNED: "1",
        OMB_EXTRA_PATH: fakeDockerDir,
        OMB_BOAT_API: `http://127.0.0.1:${boatStubPort}`,
        OMB_COMPOSIO_API: `http://127.0.0.1:${boatStubPort}/api/v3.1`,
        OMB_COMPOSIO_TOOLKITS_API: `http://127.0.0.1:${boatStubPort}/api/v3`,
        // A managed connected-apps broker on the stub, so relayed MCP frames are observable without any network.
        OMB_COMPOSIO_BROKER_URL: `http://127.0.0.1:${boatStubPort}/broker`,
        OMB_COMPOSIO_BROKER_TOKEN: "a".repeat(64),
        OMB_STATIC_DIR: staticDir,
        // A stand-in binary the fake engines never run: the turn only has to mount it.
        OMB_AGENT_BROWSER_PATH: join(home, "fake-agent-browser"),
        // Production uses 15 s; the real timer path stays, but fast.
        OMB_SSE_HEARTBEAT_MS: "50",
        FAKE_CLAUDE_MODE: "hang",
        FAKE_CLAUDE_DUMP: fakeClaudeDump,
        FAKE_CLAUDE_PROMPTS: fakeClaudePrompts,
        FAKE_CLAUDE_RELEASE: fakeClaudeRelease,
        // The one-shot text helper fails until a test writes its reply file, and its dump never overwrites a turn's.
        FAKE_CLAUDE_TEXT_FILE: oneShotTextFile,
        FAKE_CLAUDE_TEXT_DUMP: oneShotTextDump,
        FAKE_CLAUDE_SETUP_FILE: setupAnswersFile,
        FAKE_CLAUDE_SETUP_DUMP: setupAnswersDump,
        // the real CLI runs Manual for these even when asked for auto
        FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS: "claude-haiku-4-5",
        OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Only this file's own server counts as up: a port another process already listens on answers health too, and
    // the tests would then run against that server. Such a start exits on EADDRINUSE and goes again on new ports.
    for (let attempt = 1; ; attempt++) {
      PORT = await freePortBlock([0, 1], 18_800, 10_000);
      BASE = `http://127.0.0.1:${PORT}`;
      WEBHOOK_PORT = PORT + 1;
      WEBHOOK_BASE = `http://127.0.0.1:${WEBHOOK_PORT}`;
      stderr = "";
      child = start();
      child.stderr!.on("data", (c) => (stderr += c));
      // A guard against a hung boot (one that crashed exits and is seen at once): a cold Windows start can pass 20 s.
      const deadline = Date.now() + hostTimeout(options.hooks?.length ? 60_000 : 20_000);
      let up = false;
      while (!up) {
        try {
          const res = await fetch(`${BASE}/api/health`);
          if (res.ok) up = ((await res.json()) as { pid?: unknown }).pid === child.pid;
        } catch {
        }
        if (up) break;
        if (child.exitCode !== null || child.signalCode !== null) break;
        if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
        await new Promise((r) => setTimeout(r, 150));
      }
      if (up) {
        // "starting" is the receiver's not-yet answer, not its failure: the
        // launchers wait it out, and the fixture waits it out on the same clock.
        let status = (await api("GET", "/api/webhooks")).body.ingress;
        while (status?.starting && child.exitCode === null && child.signalCode === null && Date.now() <= deadline) {
          await new Promise((r) => setTimeout(r, 150));
          status = (await api("GET", "/api/webhooks")).body.ingress;
        }
        if (status?.available) break;
        stderr += `\n${status?.error ?? "webhook receiver unavailable"}`;
        await waitForExit(child, { signal: "SIGTERM" });
      }
      if (attempt < 3 && /EADDRINUSE/.test(stderr)) {
        continue;
      }
      throw new Error(`server exited ${child.exitCode ?? child.signalCode}. stderr:\n${stderr}`);
    }
    if (!options.starterChief) {
      for (const bot of (await api("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; chiefOfStaff?: boolean }>) {
        if (bot.chiefOfStaff) expect((await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: false })).status).toBe(200);
      }
    }
  }, hostTimeout(90_000));

  afterAll(async () => {
    boatStub?.close();
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });
}

/** One shared server and store: drain busy holds between tests so a leak fails in its own test, not the next one's 409. */
export async function drainSharedServer(): Promise<void> {
    // One shared server and store: drain busy holds between tests so a leak fails in its own test, not the next one's 409.
    fx.managedBoatListGate?.release();
    fx.managedBoatListGate = null;
    fx.managedBoatCreateGate?.release();
    fx.managedBoatCreateGate = null;
    fx.managedBoatDeleteGate?.release();
    fx.managedBoatDeleteGate = null;
    fx.connectorBrokerConnectedGate?.release();
    fx.connectorBrokerConnectedGate = null;
    const deadline = Date.now() + 15_000;
    let stuck = { bots: [] as string[], groups: [] as string[], computers: [] as string[] };
    while (Date.now() < deadline) {
      const state = (await api("GET", "/api/bots?messages=0")).body;
      // A bare interrupt reaches only the bot's default thread, so interrupt each busy task's thread explicitly.
      const bots = state.bots as Array<{
        id: string;
        busy?: boolean;
        tasks?: Array<{ threadId: string; busy?: boolean }>;
      }>;
      stuck = {
        bots: bots.filter((bot) => bot.busy).map((bot) => bot.id),
        groups: (state.groups as Array<{ id: string; busyBotId?: string | null }>)
          .filter((group) => group.busyBotId).map((group) => group.id),
        computers: Object.entries((state.computerControl ?? {}) as Record<string, { held?: boolean }>)
          .filter(([, snapshot]) => snapshot?.held).map(([id]) => id),
      };
      if (!stuck.bots.length && !stuck.groups.length && !stuck.computers.length) break;
      for (const id of stuck.groups) await api("POST", `/api/groups/${id}/interrupt`, {}).catch(() => undefined);
      for (const id of stuck.bots) {
        const busyThreads = bots.find((bot) => bot.id === id)?.tasks
          ?.filter((task) => task.busy).map((task) => task.threadId) ?? [];
        if (busyThreads.length) {
          for (const threadId of busyThreads) {
            await api("POST", `/api/bots/${id}/interrupt`, { threadId }).catch(() => undefined);
          }
        } else {
          await api("POST", `/api/bots/${id}/interrupt`, {}).catch(() => undefined);
        }
      }
      for (const id of stuck.computers) await api("POST", `/api/bots/${id}/computer/control`, { action: "release" }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (stuck.bots.length || stuck.groups.length || stuck.computers.length) {
      throw new Error(
        "leaked busy holds past this test (drain timed out): " +
        `bots=[${stuck.bots.join(", ")}] groups=[${stuck.groups.join(", ")}] computers=[${stuck.computers.join(", ")}]`,
      );
    }
    // The same 409s defeat the finally blocks that reset config, so scrub a leftover pasted token here too.
    const config = (await api("GET", "/api/config")).body;
    if (config.box?.configured) await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    if (config.vps?.configured) await api("PUT", "/api/config", { vps: { sshAlias: "" } }).catch(() => undefined);
}

// The computer wait ceiling the two parking tests' own servers run (OMB_COMPUTER_WAIT_MAX_MS); the server's least.
export const COMPUTER_WAIT_CEILING_MS = 1_000;

export const imagePromptText = (prompt: { message: { content: string | Array<{ type: string; text?: string }> } }) =>
  typeof prompt.message.content === "string"
    ? prompt.message.content
    : prompt.message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");

export async function signInThroughBrowser(name: string) {
  const started = await api("POST", `/api/mcp/servers/${name}/sign-in`);
  expect(started.status).toBe(200);
  await fetch(started.body.auth.authorizationUrl, { redirect: "follow" });
  let auth = started.body.auth;
  for (let i = 0; i < 50 && auth.phase === "waiting"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    auth = (await api("GET", `/api/mcp/servers/${name}/sign-in/${auth.flowId}`)).body.auth;
  }
  expect(auth.phase).toBe("succeeded");
}
/** Where mcp.agentcard.sh serves its RFC 9728 document: on its own origin, which is how sign-in finds it when initialize is not refused. */
export const protectedResourceOf = (oauth: { issuer: string }) =>
  ({ "/.well-known/oauth-protected-resource/mcp": (origin: string) => ({ resource: `${origin}/mcp`, authorization_servers: [oauth.issuer] }) });
export const serverListing = async (name: string) => ((await api("GET", "/api/mcp/servers")).body.servers as Array<{ name: string }>).find((server) => server.name === name);

/** Decision rows are appended fire-and-forget, so wait for a match. */
export const waitForConnectorRows = async (pred: (row: any) => boolean, ms = 15_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const rows: any[] = (await api("GET", "/api/decisions?limit=500")).body.decisions ?? [];
    if (rows.some(pred)) return rows;
    if (Date.now() > deadline) return rows;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};
