// The GitHub Copilot engine process: an ACP agent on stdio (newline-delimited JSON-RPC) whose sessions run on the
// official `@microsoft/copilot-sdk`, which starts the person's own Copilot CLI. OpenMausBot starts it like any ACP
// engine, so the bot box, engine homes and its MCP servers apply.
//   bridge.js [probe | login | logout] --cli <absolute path> [--cli-arg=<arg>]… [--app-version <version>]
// With a command it does that one thing about the GitHub account and ends.
import { parseArgs } from "node:util";
import { readStdioLines } from "../../stdio-lines.ts";
import { followParent } from "../follow-parent.ts";
import { readAccount, signIn, SignInError, signOut } from "./account.ts";
import { CopilotHost, type AcpPeer } from "./host.ts";
import { asBridgeError, errorText, loadSdk, startCopilot, stopCopilot, within, type CopilotCommand, type CopilotSdk } from "./sdk.ts";

const PROBE_MS = 20_000;

interface Message {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { message?: unknown };
}

const write = (message: Record<string, unknown>) => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };

function serve(sdk: CopilotSdk, command: CopilotCommand, version: string): void {
  const waiting = new Map<number, { resolve(result: unknown): void; reject(error: Error): void }>();
  let lastId = 0;
  const peer: AcpPeer = {
    notify: (method, params) => write({ method, params }),
    request: (method, params) => new Promise((resolve, reject) => {
      waiting.set(++lastId, { resolve, reject });
      write({ id: lastId, method, params });
    }),
  };
  let closing = false;
  const client = startCopilot({
    sdk, command, version, env: process.env, cwd: process.cwd(),
    // Nothing here works without it; OpenMausBot starts the next turn on a new process.
    ended: () => {
      if (closing) return;
      process.stderr.write("copilot: GitHub Copilot stopped unexpectedly\n");
      process.exit(1);
    },
  });
  const host = new CopilotHost({ sdk, client, env: process.env, peer });
  readStdioLines(process.stdin, (line) => {
    let message: Message;
    try { message = JSON.parse(line) as Message; } catch { return; }
    const { id, method } = message;
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (typeof method !== "string") {
      const waiter = waiting.get(id as number);
      waiting.delete(id as number);
      if (message.error) waiter?.reject(new Error(String(message.error.message)));
      else waiter?.resolve(message.result);
    } else if (id === undefined) {
      host.notified(method, params);
    } else {
      host.request(method, params).then(
        (result) => write({ id, result }),
        (error: unknown) => {
          const { code, message: text, data } = asBridgeError(error);
          write({ id, error: { code, message: text, ...(data ? { data } : {}) } });
        },
      );
    }
  }, () => {
    closing = true;
    void host.closeAll().finally(() => process.exit(0));
  });
}

const print = (line: string) => new Promise<void>((resolve) => { process.stdout.write(`${line}\n`, () => resolve()); });

/** `probe` prints an AccountReading as JSON; `login` prints the page and code to sign in with, then waits for it. */
async function errand(name: string, sdk: CopilotSdk, command: CopilotCommand, version: string, keepInFile: boolean): Promise<void> {
  const { env } = process, cwd = process.cwd();
  const client = await startCopilot({ sdk, command, version, env, cwd });
  try {
    switch (name) {
      case "probe": return await print(JSON.stringify(await within(readAccount(client, env), PROBE_MS, "GitHub Copilot took too long to answer.")));
      case "login": return await signIn({ client, env, cwd, keepInFile, show: (page, code) => { void print(`To authenticate, visit ${page} and enter code ${code}`); } });
      case "logout": return await signOut(client, env);
      default: throw new Error(`There is no command ${name}`);
    }
  } finally {
    await stopCopilot(client);
  }
}

async function main(): Promise<void> {
  const { positionals: [name], values } = parseArgs({
    allowPositionals: true,
    options: {
      cli: { type: "string" },
      "cli-arg": { type: "string", multiple: true },
      "app-version": { type: "string" },
      "keep-in-file": { type: "boolean" },
      "sdk-module": { type: "string" },
    },
  });
  if (!values.cli) throw new Error("--cli names no Copilot CLI");
  followParent();
  const sdk = await loadSdk(values["sdk-module"]);
  const command = { path: values.cli, args: values["cli-arg"] ?? [] };
  const version = values["app-version"] || "0.0.0";
  if (name === undefined) return serve(sdk, command, version);
  await errand(name, sdk, command, version, values["keep-in-file"] === true);
  process.exit(0);
}

main().catch((error: unknown) => {
  // The first line is for the server, which has the words for it; the second only for a log.
  const failure = error instanceof SignInError ? error.failure : asBridgeError(error).data?.copilot;
  process.stderr.write(`failed: ${String(failure)}\ncopilot: ${errorText(error)}\n`, () => process.exit(1));
});
