// The embedded platform's tenant installations, run on the server's own machine: the installation route answers only
// there, or on the private admin origin an operator names (docs/platform-operators.md). The keys an installation is
// issued go to a file only you can read, or to standard output when that is a pipe or a file, never to a terminal, and
// are never part of --json output.
import { closeSync, existsSync, fchmodSync, fstatSync, openSync, writeSync } from "node:fs";
import { isatty } from "node:tty";

import { EXIT, flag, HeadlessError, usageError } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";

type Rec = Record<string, any>;
type Issued = { id: string; tenant: string; endpoint: string; key: string; workerKey: string; monitorKey: string };

const BOT_ID = /^[\w-]{8,128}$/;
const TENANT = /^[A-Za-z0-9_-]{1,96}$/;
const KEYS_HINT = "pass --out FILE, or redirect the output to a file";

function tenantOf(ctx: VerbContext): string {
  const tenant = flag(ctx.flags, "tenant")?.trim();
  if (!tenant || !TENANT.test(tenant)) throw usageError("--tenant is required: up to 96 letters, digits, - or _");
  return tenant;
}

/** Where the keys go, settled before anything changes: a new file, or standard output when it is not a terminal. */
function keysTarget(ctx: VerbContext): string {
  const out = flag(ctx.flags, "out")?.trim() || "-";
  if (out === "-") {
    if (isatty(1)) throw usageError("the new keys are never shown on a terminal", KEYS_HINT);
    return out;
  }
  if (/^\/dev\/(?:stdout|stderr|tty)$/.test(out)) throw usageError("the new keys are never shown on a terminal", KEYS_HINT);
  if (existsSync(out) && ctx.flags.force !== true) throw usageError(`${out} already exists`, "pass --force to replace it");
  return out;
}

function writeKeys(target: string, botId: string, issued: Issued, force: boolean): void {
  const text = JSON.stringify({ botId, id: issued.id, tenant: issued.tenant, endpoint: issued.endpoint,
    key: issued.key, workerKey: issued.workerKey, monitorKey: issued.monitorKey }, null, 2) + "\n";
  if (target === "-") {
    writeSync(1, text);
    return;
  }
  const fd = openSync(target, force ? "w" : "wx", 0o600);
  try {
    if (isatty(fd) || fstatSync(fd).isCharacterDevice()) throw usageError("the new keys are never shown on a terminal", KEYS_HINT);
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

async function botStatus(client: HeadlessClient, botId: string): Promise<Rec> {
  return client.json<Rec>(`/api/bots/${encodeURIComponent(botId)}/bot-api`);
}

/** The Bot API on, then the tenant installation; a refused installation leaves the Bot API as it was. */
async function install(client: HeadlessClient, botId: string, tenant: string): Promise<Issued> {
  const path = `/api/bots/${encodeURIComponent(botId)}/bot-api`;
  const status = await botStatus(client, botId);
  if (!status.included) throw new HeadlessError("this server's plan does not include the Bot API, which the platform needs", EXIT.notAllowed);
  if (status.actsAsOwner) throw new HeadlessError(`${botId}'s Bot API key acts as its owner: turn Acts as me off first`, EXIT.notAllowed);
  if (!status.canTakeCalls) {
    throw new HeadlessError(`${botId}'s AI can't take platform calls`, EXIT.notAllowed,
      "choose another AI for this bot (Claude, Codex or an API-key AI): openmausbot set-model BOT --model INSTANCE/MODEL");
  }
  const switched = status.enabled !== true;
  if (switched) await client.json(path, { method: "POST", body: JSON.stringify({ enabled: true }) });
  try {
    return await configure(client, botId, tenant, "enable");
  } catch (error) {
    if (switched) await client.json(path, { method: "POST", body: JSON.stringify({ enabled: false }) }).catch(() => undefined);
    throw error;
  }
}

/** The installation route, read directly: its refusals are codes (docs/platform.md), said here in plain words. */
async function platformPost(client: HeadlessClient, botId: string, body: Rec): Promise<Rec> {
  const response = await client.raw(`/api/bots/${encodeURIComponent(botId)}/bot-api/platform`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const said = await response.json().catch(() => ({})) as Rec;
  if (response.ok) return said;
  const code = typeof said.error === "string" ? said.error : "";
  if (code === "admin_origin_required") {
    throw new HeadlessError("this server takes tenant installation calls only on its own machine or on its private admin origin",
      EXIT.notAllowed, "run this command on the server itself (docs/platform-operators.md)");
  }
  if ((response.status === 403 || response.status === 409) && /^[a-z_]{1,64}$/.test(code) && code !== "forbidden") {
    const words = typeof said.message === "string" ? `${code}: ${said.message}` : code;
    throw new HeadlessError(`the server refused: ${words}`, response.status === 409 ? EXIT.conflict : EXIT.notAllowed,
      "docs/platform.md says what each refusal means");
  }
  throw Object.assign(new Error(`OpenMausBot API error (${response.status}): ${JSON.stringify(said)}`), { status: response.status });
}

async function configure(client: HeadlessClient, botId: string, tenant: string, action: "enable" | "rotate" | "recover"): Promise<Issued> {
  const issued = await platformPost(client, botId, { action, tenant }) as Partial<Issued>;
  if (issued.tenant !== tenant || !issued.id || !issued.endpoint || !issued.key || !issued.workerKey || !issued.monitorKey) {
    throw new HeadlessError(`${botId} is already installed for tenant ${tenant}, so no new keys were issued`, EXIT.conflict,
      "to replace lost keys: openmausbot platform rotate");
  }
  return issued as Issued;
}

/** Whether the bot's engine is ready to answer: a bot whose engine is missing or signed out fails every platform call. */
async function engineNote(client: HeadlessClient, botId: string): Promise<string | undefined> {
  try {
    const bots: Rec[] = (await client.json<Rec>("/api/bots?messages=0")).bots ?? [];
    const instanceId = bots.find((bot) => bot.id === botId)?.modelSelection?.instanceId;
    const listed = await client.json<Rec>("/api/instances");
    const instances: Rec[] = Array.isArray(listed) ? listed : listed.instances ?? [];
    const snapshot = instances.find((instance) => instance.instanceId === instanceId)?.snapshot;
    if (!instanceId || !snapshot || (snapshot.state === "available" && snapshot.authenticated !== false)) return undefined;
    const why = typeof snapshot.reason === "string" ? snapshot.reason : snapshot.state === "available" ? "not signed in" : snapshot.state;
    return `warning: ${botId} runs on ${instanceId}, which is not ready here (${why}). Its platform calls fail until it is: openmausbot engine list`;
  } catch {
    return undefined;
  }
}

function modelSelection(ctx: VerbContext): { instanceId: string; model: string } | undefined {
  const model = flag(ctx.flags, "model")?.trim();
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) throw usageError("--model must be INSTANCE/MODEL, such as openai/gpt-5.5", "openmausbot models lists them");
  return { instanceId: model.slice(0, slash), model: model.slice(slash + 1) };
}

async function provision(ctx: VerbContext, client: HeadlessClient, botId: string, tenant: string): Promise<{ issued: Issued; name: string }> {
  const name = flag(ctx.flags, "name")?.trim();
  if (!name) throw usageError("--name is required (the new bot's name)");
  const title = flag(ctx.flags, "title")?.trim();
  const instructions = flag(ctx.flags, "instructions")?.trim();
  const selection = modelSelection(ctx);
  // As the SDK's provision makes it: seen by admins only, no computer, browser, apps or MCP servers, and approvals asked.
  await client.json("/api/bots", { method: "POST", body: JSON.stringify({ id: botId, visibility: "admins", useDefaults: false, settings: {
    name, ...(title ? { title } : {}), ...(instructions ? { soul: instructions } : {}), ...(selection ? { modelSelection: selection } : {}),
    computer: "off", browser: false, approvalMode: "ask", composio: false, mcpServers: [],
  } }) });
  try {
    return { issued: await install(client, botId, tenant), name };
  } catch (error) {
    await client.json(`/api/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }).catch(() => undefined);
    throw error;
  }
}

export async function platformVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const action = ctx.verb.split(" ")[1] as "provision" | "install" | "rotate" | "recover" | "disable";
  const botId = ctx.positionals[0]?.trim() ?? "";
  if (!BOT_ID.test(botId)) throw usageError("give the bot's id (8 to 128 letters, digits, - or _)", `openmausbot platform ${action} BOT --tenant TENANT`);
  const tenant = tenantOf(ctx);
  const client = await ctx.client();
  if (action === "disable") {
    await platformPost(client, botId, { action: "disable", tenant });
    return { result: { ok: true, botId, tenant, action }, exitCode: EXIT.done,
      human: [`Turned off ${botId}'s installation for tenant ${tenant}: its keys no longer work and its platform history is deleted.`] };
  }
  const target = keysTarget(ctx);
  let issued: Issued;
  let created: string | undefined;
  if (action === "provision") ({ issued, name: created } = await provision(ctx, client, botId, tenant));
  else if (action === "install") issued = await install(client, botId, tenant);
  else issued = await configure(client, botId, tenant, action);
  writeKeys(target, botId, issued, ctx.flags.force === true);
  const note = action === "provision" || action === "install" ? await engineNote(client, botId) : undefined;
  const done = action === "provision" ? `Created ${created} (${botId}) and installed it for tenant ${tenant}.`
    : action === "install" ? `Installed ${botId} for tenant ${tenant}.`
      : action === "rotate" ? `New keys for ${botId}, tenant ${tenant}: the old ones no longer work.`
        : `Recovered ${botId} for tenant ${tenant} with new keys.`;
  const human = [done, `Installation ${issued.id} at ${issued.endpoint}`,
    target === "-" ? "The keys went to standard output." : `The keys are in ${target}, which only you can read. They are not shown again.`,
    ...(note ? [note] : [])];
  const result = { ok: true, botId, tenant, action, installation: issued.id, endpoint: issued.endpoint, keys: target === "-" ? "stdout" : target };
  if (target !== "-") return { result, exitCode: EXIT.done, human };
  // Standard output holds the keys: the words go to standard error.
  for (const line of human) ctx.io.err(line);
  return { result, exitCode: EXIT.done, human: [], printed: true };
}
