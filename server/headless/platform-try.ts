// The one test message `platform provision` sends as the buyer's backend would: through the endpoint it was issued, with
// the new key. It only reports. Whatever happens here, the bot and its keys stay, and the command still succeeds.
import { randomUUID } from "node:crypto";

type Rec = Record<string, any>;

export interface TryResult {
  status: "completed" | "failed" | "operator_required" | "no_reply" | "refused" | "unreachable" | "skipped";
  reply?: string;
  /** The run's failure code (server/platform/failure.ts), or the route's own refusal. */
  failure?: string;
  /** `loopback`: this server could not reach its own public address, so the test went to the receiver on this machine. */
  via?: "public" | "loopback";
}

export interface TryDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** How long to wait for the reply, and between two looks. */
  waitMs?: number;
  pollMs?: number;
}

const MESSAGE = "This is a setup test. Reply with one short sentence.";
const isLoopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);

/** The platform receiver on this machine for `endpoint`: OMB_WEBHOOK_PORT, else the port after the server's, as the
 * server picks it (server/index.ts). None when the command talks to a server elsewhere. */
function loopbackEndpoint(endpoint: string, serverUrl: string, env: NodeJS.ProcessEnv): string | null {
  const server = new URL(serverUrl);
  if (server.protocol !== "http:" || !isLoopback(server.hostname)) return null;
  const port = Number(env.OMB_WEBHOOK_PORT || Number(server.port || 80) + 1);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? `http://${server.hostname}:${port}${new URL(endpoint).pathname}` : null;
}

/** Whether the platform answers there, asked without a key, so the key never goes to anything else at that address. */
async function answers(request: typeof fetch, base: string, tenant: string): Promise<boolean> {
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" && !isLoopback(url.hostname)) return false;
    const response = await request(`${base}/installation`, { headers: { "x-omb-tenant": tenant }, redirect: "error", signal: AbortSignal.timeout(8_000) });
    return response.status === 401 && (await response.json() as Rec)?.error === "unauthorized";
  } catch {
    return false;
  }
}

export async function tryBot(issued: { endpoint: string; tenant: string; key: string }, serverUrl: string, deps: TryDeps = {}): Promise<TryResult> {
  const request = deps.fetch ?? fetch;
  const endpoint = issued.endpoint.replace(/\/+$/, "");
  let via: "public" | "loopback" = "public";
  let base = endpoint;
  if (!await answers(request, endpoint, issued.tenant)) {
    const local = loopbackEndpoint(endpoint, serverUrl, deps.env ?? process.env);
    if (!local || !await answers(request, local, issued.tenant)) return { status: "unreachable" };
    via = "loopback";
    base = local;
  }
  const headers = { authorization: `Bearer ${issued.key}`, "x-omb-tenant": issued.tenant, "content-type": "application/json", "idempotency-key": randomUUID() };
  const call = async (path: string, body?: Rec): Promise<{ ok: boolean; value: Rec }> => {
    const response = await request(base + path, { method: body ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(35_000), ...(body ? { body: JSON.stringify(body) } : {}) });
    return { ok: response.ok, value: await response.json().catch(() => ({})) as Rec };
  };
  const deadline = Date.now() + (deps.waitMs ?? 60_000);
  try {
    let run = await call("/runs", { subject: "setup-test", resource: "setup-test", message: MESSAGE });
    while (run.ok && (run.value.status === "starting" || run.value.status === "running")) {
      if (Date.now() >= deadline) return { status: "no_reply", via };
      await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? 1_000));
      run = await call(`/runs/${encodeURIComponent(String(run.value.id))}`);
    }
    const code = (value: unknown) => typeof value === "string" && /^[a-z_]{1,64}$/.test(value) ? value : undefined;
    if (!run.ok) return { status: "refused", via, ...(code(run.value.error) ? { failure: run.value.error } : {}) };
    if (run.value.status === "completed") return { status: "completed", via, reply: typeof run.value.reply === "string" ? run.value.reply : "" };
    if (run.value.status === "operator_required") return { status: "operator_required", via };
    return { status: "failed", via, failure: code(run.value.failure) ?? "internal" };
  } catch {
    return { status: "no_reply", via };
  }
}

/** `instead`: another engine's INSTANCE/MODEL that works here when the bot's own does not. */
type At = { botId: string; instanceId?: string; instead?: string; endpoint: string };

/** Every code server/platform/failure.ts sends, in words, with what to do. */
function whyFailed(failure: string | undefined, { botId, instanceId, instead }: At): string {
  const engine = instanceId ?? "its AI";
  switch (failure) {
    case "engine_auth": return instead ? `${engine} has no sign-in that works, but this server's Claude key works for another engine. Use that: openmausbot set-model ${botId} --model ${instead}` : `the AI provider refused the key or the sign-in, or there is none. Give ${engine} a working key: openmausbot help engine set (add --rotate to replace a key)`;
    case "engine_missing": return `${engine}'s program is not installed on this server. Install it with engine set … --install: openmausbot help engine set`;
    case "model_unknown": return `there is no such model, or your AI account can't use it. Pick another: openmausbot models${instanceId ? ` ${instanceId}` : ""}, then openmausbot set-model ${botId} --model INSTANCE/MODEL`;
    case "provider_limit": return "a limit at the AI provider was reached, or its credit ran out. Check your account there";
    case "timeout": return "the AI took too long. Send it a message again";
    case "busy": return "the bot was busy with other conversations. Send it a message again";
    case "usage_limit": return "this customer has used up the limit set for it. Raise it with the SDK: admin.usage.setLimits";
    case "spend_cap": return "a usage cap or spend limit on this server is reached. Raise it in the MausBot app, under Settings → Spending";
    default: return "the server's log has the cause";
  }
}

/** What the command prints about the test, in plain lines. */
export function tryLines(result: TryResult, at: At): string[] {
  const origin = new URL(at.endpoint).origin;
  const kept = "The bot and its keys are saved.";
  const lines = {
    completed: () => [`Test message: the bot replied "${(result.reply ?? "").replace(/\s+/g, " ").trim().slice(0, 300)}"`],
    failed: () => [`warning: the test message failed (${result.failure}): ${whyFailed(result.failure, at)}. ${kept}`],
    operator_required: () => [`warning: the bot asked a question instead of replying to the test message: answer it in the MausBot app. ${kept}`],
    no_reply: () => [`warning: no reply to the test message yet. It may still come: look at the bot in the MausBot app. ${kept}`],
    refused: () => [`warning: the server did not take the test message${result.failure ? ` (${result.failure})` : ""}. ${kept}`],
    unreachable: () => [`warning: no test message was sent, because ${origin} did not answer from this server. Check that address from another computer. ${kept}`],
    skipped: () => ["No test message was sent, because the keys went to standard output. On a server made by the installer, run its install command again: that updates the openmausbot command, which then sends one."],
  }[result.status]();
  if (result.via === "loopback") lines.push(`warning: this server could not reach its own address, ${origin}, so the test went through this machine instead. Check that address from another computer.`);
  return lines;
}
