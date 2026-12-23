// SuperGrok's weekly pool, read the way Grok's own terminal reads it for `/usage`: the `x.ai/billing` ACP extension of
// `grok agent stdio` (xai-org/grok-build crates/codegen/xai-grok-shell/src/extensions/billing.rs). The CLI makes the
// signed-in call itself; MausBot only checks that auth.json is there. `grok usage <session-id>` is not this: it prints
// one session's token counts.
import { homeProgramsDistrusted } from "./bot-box/program-trust.ts";
import { stripProviderCredentialEnv, stripWorkspaceCredentialEnv } from "./credential-env.ts";
import { GROK_INITIALIZE_META } from "./drivers/acp/grok-signals.ts";
import { grokHome, grokSignedIn } from "./drivers/acp/grok.ts";
import { augmentedPath } from "./env-path.ts";
import { withEngineTelemetryChoice } from "./privacy.ts";
import { killCliTree, spawnCli } from "./procs.ts";

export const GROK_USAGE_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const METHOD_NOT_FOUND = -32601;
/** ACP sends an extension method with a leading underscore; some grok builds answer only the bare name. */
const BILLING_METHODS = ["_x.ai/billing", "x.ai/billing"] as const;

let billingAgent: ReturnType<typeof spawnCli> | undefined;

interface RpcReply { id?: unknown; result?: unknown; error?: { code?: unknown } }

/** The billing reply (`{config, subscription_tier, …}`), or null when the account is signed out, the CLI has no billing
 * method, or it fails, stalls or answers something else. No session is opened and no prompt is sent. */
export function readGrokUsage(cli: string, baseEnv: NodeJS.ProcessEnv, timeoutMs = GROK_USAGE_TIMEOUT_MS): Promise<unknown> {
  // The agent reads configuration from its home before the ACP handshake, outside the bot box.
  if (billingAgent || homeProgramsDistrusted()) return Promise.resolve(null);
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: augmentedPath() };
  stripProviderCredentialEnv(env);
  stripWorkspaceCredentialEnv(env);
  if (!grokSignedIn(env)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      // --no-leader: a one-off process of its own, not attached to (or starting) Grok's shared leader.
      child = spawnCli(cli, ["agent", "--no-leader", "stdio"], { env: withEngineTelemetryChoice(env), cwd: grokHome(env), stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve(null);
      return;
    }
    billingAgent = child;
    const release = () => {
      if (billingAgent === child) billingAgent = undefined;
    };
    child.once("close", release);
    if (process.platform === "win32") child.once("exit", release);
    let settled = false, buffer = "", received = 0, method = 0;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void killCliTree(child, 2_000).then(stopped => {
        if (stopped) release();
        resolve(stopped ? value : null);
      }, () => resolve(null));
    };
    const send = (id: number, name: string, params: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: name, params })}\n`);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    child.once("error", () => finish(null));
    child.once("close", () => finish(null));
    child.stdin.on("error", () => finish(null));
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_OUTPUT_BYTES) return finish(null);
      buffer += chunk.toString("utf8");
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let reply: RpcReply;
        try {
          reply = JSON.parse(line) as RpcReply;
        } catch {
          continue;
        }
        // A request or notification from the agent can carry an id of its own; only replies answer ours.
        if (!reply || typeof reply !== "object" || "method" in reply) continue;
        if (reply.id === 1) {
          if (reply.error || !reply.result) return finish(null);
          send(2, BILLING_METHODS[method]!, {});
        } else if (reply.id === 2) {
          if (reply.error?.code === METHOD_NOT_FOUND && method + 1 < BILLING_METHODS.length) {
            send(2, BILLING_METHODS[++method]!, {});
            continue;
          }
          if (reply.error?.code === METHOD_NOT_FOUND) return finish({ unsupported: true });
          return finish(reply.error ? null : reply.result ?? null);
        }
      }
    });
    send(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      _meta: { ...GROK_INITIALIZE_META, startupHints: { nonInteractive: true } },
    });
  });
}
