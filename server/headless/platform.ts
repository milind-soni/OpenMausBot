// The embedded platform's tenant installations, run on the server's own machine: the installation route answers only
// there, or on the private admin origin an operator names (docs/platform-operators.md). The keys an installation is
// issued go to the file --out names, only you can read it, opened before the server is asked so a file that cannot be
// written changes nothing; or, with --out -, to standard output when that is a pipe or a file. Never to a terminal, and
// never in --json output.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, linkSync, lstatSync, openSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isatty } from "node:tty";

import { platformKeysText } from "../../shared/platform-keys.ts";
import { EXIT, flag, HeadlessError, usageError } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";
import { modelIds, readyInstead, unlistedModel } from "./model-names.ts";
import { hostCommand } from "./output.ts";
import { tryBot, tryLines, type TryResult } from "./platform-try.ts";

type Rec = Record<string, any>;
type Issued = { id: string; tenant: string; endpoint: string; key: string; workerKey: string; monitorKey: string; paused?: true };
type Keys = { stdout: true; path: "-" } | { stdout: false; path: string; partial: string; fd: number; force: boolean };

const BOT_ID = /^[\w-]{8,128}$/;
const TENANT = /^[A-Za-z0-9_-]{1,96}$/;
const NEVER = "the new keys are never shown on a terminal";
const KEYS_HINT = "pass --out FILE";

function tenantOf(ctx: VerbContext): string {
  const tenant = flag(ctx.flags, "tenant")?.trim();
  if (!tenant || !TENANT.test(tenant)) throw usageError("--tenant is required: up to 96 letters, digits, - or _");
  return tenant;
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? "error";

/** Where the keys go, settled before the server is asked: a new private file beside FILE, written once the keys are issued
 * and then renamed to FILE; or standard output when it is not a terminal. A link at FILE is never followed. */
function openKeys(ctx: VerbContext): Keys {
  const out = flag(ctx.flags, "out")?.trim();
  // Never by default: keys on standard output end up in a terminal's scrollback or a job's log. `--out -` asks for it.
  if (!out) throw usageError("--out FILE is required: where to keep the new keys", "or --out - to send them to standard output, which must not be a terminal");
  if (out === "-") {
    if (isatty(1)) throw usageError(NEVER, KEYS_HINT);
    return { stdout: true, path: "-" };
  }
  if (out.startsWith("/dev/")) throw usageError(NEVER, KEYS_HINT);
  const force = ctx.flags.force === true;
  let found: ReturnType<typeof lstatSync> | undefined;
  try { found = lstatSync(out); } catch (error) {
    if (code(error) !== "ENOENT") throw usageError(`${out} cannot be checked (${code(error)})`, "name a file in a folder you can write to");
  }
  if (found?.isDirectory()) throw usageError(`${out} is a folder`, "name a file for the keys");
  if (found?.isSymbolicLink()) throw usageError(`${out} is a link`, "name the file itself: a link is never followed");
  if (found && !found.isFile()) throw usageError(`${out} is not a file`, "name a file for the keys");
  if (found && !force) throw usageError(`${out} already exists`, "pass --force to replace it");
  const folder = dirname(resolve(out));
  try {
    if (!statSync(folder).isDirectory()) throw Object.assign(new Error(), { code: "ENOTDIR" });
  } catch (error) {
    throw usageError(`${folder} is not a folder that exists (${code(error)})`, "name a file in a folder that exists");
  }
  const partial = join(folder, `.${basename(out)}.${randomBytes(6).toString("hex")}.partial`);
  let fd: number;
  try {
    fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    throw usageError(`${out} cannot be written (${code(error)})`, "name a file in a folder you can write to");
  }
  if (process.platform !== "win32") fchmodSync(fd, 0o600);
  return { stdout: false, path: out, partial, fd, force };
}

/** Every byte, or a throw: a disk that fills up can take a part without an error. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at);
}

/** Nothing was issued: the empty file goes. */
function dropKeys(keys: Keys): void {
  if (keys.stdout) return;
  try { closeSync(keys.fd); } catch {}
  try { unlinkSync(keys.partial); } catch {}
}

/** The issued keys, written where `openKeys` settled. If that fails now, after the server issued them, they go to a new
 * private file in the temporary folder and the error names it; if even that fails, it says how to issue new ones. */
function writeKeys(keys: Keys, botId: string, issued: Issued): void {
  const text = platformKeysText({ botId, ...issued });
  const again = `issue new ones with: openmausbot platform rotate ${botId} --tenant ${issued.tenant} --out FILE`;
  if (keys.stdout) {
    try { writeAll(1, text); } catch (error) {
      throw new HeadlessError(`the new keys for ${botId} could not be written to standard output (${code(error)}), so they are lost`, EXIT.failed, again);
    }
    return;
  }
  try {
    writeAll(keys.fd, text);
    closeSync(keys.fd);
    if (keys.force) renameSync(keys.partial, keys.path);
    else { linkSync(keys.partial, keys.path); unlinkSync(keys.partial); }
  } catch (error) {
    dropKeys(keys);
    const rescue = join(tmpdir(), `openmausbot-keys-${botId}-${randomBytes(6).toString("hex")}.json`);
    try {
      const fd = openSync(rescue, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try { writeAll(fd, text); } finally { closeSync(fd); }
    } catch {
      throw new HeadlessError(`the new keys for ${botId} could not be saved to ${keys.path} (${code(error)}), so they are lost`, EXIT.failed, again);
    }
    throw new HeadlessError(`the new keys for ${botId} could not be saved to ${keys.path} (${code(error)}); they are in ${rescue} instead, which only you can read`,
      EXIT.failed, "move them to your secret manager, then delete that file");
  }
}

/** What to do when a bot's AI can't take platform calls: up to three models of AIs that can and are ready, as --model takes
 * them, or how to add one. A server too old to say which can gets the general words. */
async function useAnother(client: HeadlessClient, botId: string, made: boolean): Promise<string> {
  const instances: Rec[] = await client.json<Rec>("/api/instances").then((listed) => listed.instances ?? [], () => []);
  if (!instances.some((item) => typeof item.capabilities?.guestTurns === "boolean")) {
    return made ? "pass --model INSTANCE/MODEL with an engine that can: Claude, Codex or an API-key AI (openmausbot models lists them)"
      : `give it an engine that can (Claude, Codex or an API-key AI): openmausbot set-model ${botId} --model INSTANCE/MODEL`;
  }
  const ready = instances.filter((item) => item.enabled !== false && item.capabilities?.guestTurns === true
    && item.snapshot?.state === "available" && item.snapshot.unverified !== true && item.snapshot.authenticated !== false)
    .flatMap((item) => { const model = item.models?.default || modelIds(item)[0]; return model ? [`${item.instanceId}/${model}`] : []; }).slice(0, 3);
  if (!ready.length) {
    return "no AI on this server can take them yet. Add an API key with openmausbot engine set openai (openmausbot help engine set shows how), "
      + "or sign in to Claude or Codex here, then run this command again";
  }
  return made ? `run it again with an AI that can and is ready here: ${ready.map((model) => `--model ${model}`).join(" or ")}`
    : `give it an AI that can and is ready here: openmausbot set-model ${botId} --model ${ready.join(" or ")}`;
}

/** The bot's engine and what the server says about it: a bot whose engine is missing or signed out fails every call. */
async function engineOf(client: HeadlessClient, botId: string): Promise<{ instanceId?: string; ready: boolean; why?: string; absent?: true; unlisted?: string; instead?: string }> {
  try {
    const bots: Rec[] = (await client.json<Rec>("/api/bots?messages=0")).bots ?? [];
    const selection: Rec | undefined = bots.find((bot) => bot.id === botId)?.modelSelection;
    const instanceId: string | undefined = selection?.instanceId;
    const listed = await client.json<Rec>("/api/instances");
    const instances: Rec[] = Array.isArray(listed) ? listed : listed.instances ?? [];
    const instance = instances.find((item) => item.instanceId === instanceId);
    const snapshot = instance?.snapshot;
    if (!instanceId) return { ready: true };
    if (!snapshot) return { instanceId, ready: false, why: "it is not set up on this server", ...(instance ? {} : { absent: true as const }) };
    const unlisted = typeof selection?.model === "string" ? unlistedModel(instance, selection.model) : null;
    if (snapshot.state === "available" && snapshot.authenticated !== false) return { instanceId, ready: true, ...(unlisted ? { unlisted } : {}) };
    const other = readyInstead(instances, instanceId);
    const models = other && instances.find((item) => item.instanceId === other);
    const instead = models && `${other}/${modelIds(models).includes(selection?.model) ? selection?.model : models.models?.default}`;
    return { instanceId, ready: false, ...(unlisted ? { unlisted } : {}), ...(instead ? { instead } : {}), why: typeof snapshot.reason === "string" ? snapshot.reason : snapshot.state === "available" ? "not signed in" : String(snapshot.state) };
  } catch {
    return { ready: true };
  }
}

const switchApi = (client: HeadlessClient, botId: string, enabled: boolean) =>
  client.json<Rec>(`/api/bots/${encodeURIComponent(botId)}/bot-api`, { method: "POST", body: JSON.stringify({ enabled }) });

/** The Bot API on, then the tenant installation. A refused installation switches off only a Bot API this call switched on
 * (the switch that issues a key); `stuck` hears what stopped that. */
async function install(client: HeadlessClient, botId: string, tenant: string, made: "default" | "chosen" | false, stuck: (error: unknown) => void): Promise<Issued> {
  const status = await client.json<Rec>(`/api/bots/${encodeURIComponent(botId)}/bot-api`);
  if (!status.included) throw new HeadlessError("this server's plan does not include the Bot API, which the platform needs", EXIT.notAllowed);
  if (status.actsAsOwner) throw new HeadlessError(`${botId}'s Bot API key acts as its owner: turn Acts as me off first`, EXIT.notAllowed);
  if (!status.canTakeCalls) {
    const engine = await engineOf(client, botId);
    const which = made === "default" ? `no --model was given, and this server's default AI, ${engine.instanceId},`
      : engine.instanceId ? `its engine, ${engine.instanceId},` : "its engine";
    // The server says this by the kind of engine, so for one it has, a missing install or sign-in is never the reason.
    const why = made === "default" && !engine.instanceId ? "no --model was given, and this server has no AI ready"
      : engine.absent ? `${which} is not ready here (${engine.why})` : `${which} can't take platform calls`;
    throw new HeadlessError(`${botId} cannot be installed: ${why}`, EXIT.notAllowed, await useAnother(client, botId, made !== false));
  }
  if (status.enabled === true) return configure(client, botId, tenant, "enable");
  const switched = await switchApi(client, botId, true);
  try {
    return await configure(client, botId, tenant, "enable");
  } catch (error) {
    if (typeof switched.key === "string") await switchApi(client, botId, false).catch(stuck);
    else stuck(new Error("its Bot API was switched on by someone else meanwhile"));
    throw error;
  }
}

const SDK_PLAN_URL = "https://mausbot.com/enterprise";
const SDK_LICENCE_HELP = "https://docs.openmausbot.com/docs/self-hosting/sdk-setup";

/** Plain words for the installation route's refusals; the rest keep the usual ones (client.ts `explain`). */
const REFUSALS: Record<string, string> = {
  tenant_mismatch: "this bot is installed for another tenant",
  recovery_required: "this installation is on hold after a restore: use platform recover",
  not_restored: "this installation is not on hold, so there is nothing to recover: use platform rotate for new keys",
  missing_journal: "this installation's platform journal is missing: restore it, or use platform recover (docs/platform-operations.md)",
  reconcile_before_disable: "a step of this installation is still executing: settle it before turning the installation off",
  tenant_bound: "this bot's Bot API belongs to its tenant installation",
  credential_mismatch: "this installation's keys do not match its journal",
};

/** The installation route, read directly so its refusal codes survive. */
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
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (code === "tenant_licence_required") {
    throw new HeadlessError(`this server allows one tenant without an SDK licence, and it has ${count(said.used) && said.used > 1 ? said.used : "one"}`,
      EXIT.notAllowed, `for more, get the MausBot SDK plan (${SDK_PLAN_URL}). If you have it, its licence is missing or out of date here: ${SDK_LICENCE_HELP}`);
  }
  if (code === "tenant_limit" && count(said.limit) && count(said.used)) {
    throw new HeadlessError(`this server's licence allows ${said.limit} ${said.limit === 1 ? "tenant" : "tenants"}, and ${said.used} already have installations`,
      EXIT.notAllowed, `remove a tenant's installations, or ask us for a licence that allows more: ${SDK_PLAN_URL}`);
  }
  if ((response.status === 403 || response.status === 409) && /^[a-z_]{1,64}$/.test(code) && code !== "forbidden") {
    const words = REFUSALS[code] ?? (typeof said.message === "string" ? said.message : `the server refused (${code})`);
    throw new HeadlessError(words, response.status === 409 ? EXIT.conflict : EXIT.notAllowed);
  }
  throw Object.assign(new Error(`OpenMausBot API error (${response.status}): ${JSON.stringify(said)}`), { status: response.status });
}

async function configure(client: HeadlessClient, botId: string, tenant: string, action: "enable" | "rotate" | "recover"): Promise<Issued> {
  const issued = await platformPost(client, botId, { action, tenant }) as Partial<Issued>;
  if (issued.tenant !== tenant || !issued.id || !issued.endpoint || !issued.key || !issued.workerKey || !issued.monitorKey) {
    throw new HeadlessError(`${botId} is already installed for tenant ${tenant}, so no new keys were issued`, EXIT.conflict,
      `to replace lost keys: openmausbot platform rotate ${botId} --tenant ${tenant} --out FILE`);
  }
  return issued as Issued;
}

function modelSelection(ctx: VerbContext): { instanceId: string; model: string } | undefined {
  const model = flag(ctx.flags, "model")?.trim();
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) throw usageError("--model must be INSTANCE/MODEL, such as openai/gpt-6.2-sol", "openmausbot models lists them");
  return { instanceId: model.slice(0, slash), model: model.slice(slash + 1) };
}

/** As the SDK's provision makes it: seen by admins only, no computer, browser, apps or MCP servers, and approvals asked. A
 * refused installation takes the bot back, but only once its Bot API is off; when that cannot be done it says so. */
async function provision(ctx: VerbContext, client: HeadlessClient, botId: string, tenant: string): Promise<{ issued: Issued; name: string }> {
  const name = flag(ctx.flags, "name")?.trim();
  if (!name) throw usageError("--name is required (the new bot's name)");
  const title = flag(ctx.flags, "title")?.trim();
  const instructions = flag(ctx.flags, "instructions")?.trim();
  const selection = modelSelection(ctx);
  try {
    await client.json("/api/bots", { method: "POST", body: JSON.stringify({ id: botId, visibility: "admins", useDefaults: false, settings: {
      name, ...(title ? { title } : {}), ...(instructions ? { soul: instructions } : {}), ...(selection ? { modelSelection: selection } : {}),
      computer: "off", browser: false, approvalMode: "ask", composio: false, mcpServers: [],
    } }) });
  } catch (error) {
    if ((error as { status?: unknown }).status !== 409) throw error;
    throw new HeadlessError(`a bot with the id ${botId} already exists here`, EXIT.conflict,
      `choose another id, or install that bot with: openmausbot platform install ${botId} --tenant ${tenant} --out FILE`);
  }
  let stuck: unknown;
  let left = false;
  try {
    return { issued: await install(client, botId, tenant, selection ? "chosen" : "default", (error) => { stuck = error ?? new Error("unknown"); }), name };
  } catch (error) {
    if (stuck === undefined) await client.json(`/api/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }).catch((cleanup: unknown) => { stuck = cleanup; });
    left = stuck !== undefined;
    if (!left) throw error;
    const refused = error instanceof HeadlessError ? error : new HeadlessError(error instanceof Error ? error.message : String(error));
    const why = stuck instanceof Error ? stuck.message : String(stuck);
    throw new HeadlessError(`${refused.message}; the bot ${botId} it made is still on the server (${why})`, refused.exitCode,
      `remove it when its Bot API is off: openmausbot bots delete ${botId} --yes`);
  }
}

/** The SDK's `disable`: the tenant installation off, then the bot's ordinary Bot API. */
async function disable(client: HeadlessClient, botId: string, tenant: string): Promise<VerbOutcome> {
  const status = await client.json<Rec>(`/api/bots/${encodeURIComponent(botId)}/bot-api`);
  if (!status.tenantBound) throw new HeadlessError(`${botId} has no tenant installation to turn off`, EXIT.notFound);
  await platformPost(client, botId, { action: "disable", tenant });
  const human = [`Turned off ${botId}'s installation for tenant ${tenant}: its keys no longer work and its platform history is deleted.`];
  try {
    await switchApi(client, botId, false);
    human.push(`${botId}'s Bot API is off too.`);
  } catch {
    human.push(`warning: ${botId}'s Bot API is still on: switch it off in its settings before deleting the bot.`);
  }
  return { result: { ok: true, botId, tenant, action: "disable" }, exitCode: EXIT.done, human };
}

/** The test message, after the keys are written. It never fails the command. With --out - it is sent only when the caller
 * says it keeps the keys as they arrive: the installer's command of 0.1.217 and older drops them when it is stopped, and
 * update.sh does not replace that command. */
async function sendTest(ctx: VerbContext, client: HeadlessClient, issued: Issued, keys: Keys): Promise<TryResult> {
  if (keys.stdout && ctx.env.OMB_KEYS_KEPT !== "1") return { status: "skipped" };
  if (ctx.flags.quiet !== true && ctx.flags.json !== true) {
    ctx.output.say(`Sending the bot one test message. This can take a minute; ${keys.stdout ? "if you stop it, the keys are still saved" : `the keys are already saved in ${keys.path}`}.`);
    ctx.output.working("Waiting for its reply…");
  }
  return (ctx.tryBot ?? tryBot)(issued, client.baseUrl, { env: ctx.env }).catch((): TryResult => ({ status: "unreachable" }));
}

export async function platformVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const action = ctx.verb.split(" ")[1] as "provision" | "install" | "rotate" | "recover" | "disable";
  const botId = ctx.positionals[0]?.trim() ?? "";
  if (!BOT_ID.test(botId)) throw usageError("give the bot's id (8 to 128 letters, digits, - or _)", `openmausbot platform ${action} BOT --tenant TENANT`);
  const tenant = tenantOf(ctx);
  const client = await ctx.client();
  if (action === "disable") return disable(client, botId, tenant);
  const keys = openKeys(ctx);
  let issued: Issued;
  let created: string | undefined;
  try {
    if (action === "provision") ({ issued, name: created } = await provision(ctx, client, botId, tenant));
    else if (action === "install") {
      let stuck: unknown;
      issued = await install(client, botId, tenant, false, (error) => { stuck = error; }).catch((error: unknown) => {
        if (stuck === undefined) throw error;
        const refused = error instanceof HeadlessError ? error : new HeadlessError(error instanceof Error ? error.message : String(error));
        throw new HeadlessError(`${refused.message}; ${botId}'s Bot API, switched on for it, is still on (${stuck instanceof Error ? stuck.message : String(stuck)})`,
          refused.exitCode, refused.hint);
      });
    }
    else issued = await configure(client, botId, tenant, action);
  } catch (error) {
    dropKeys(keys);
    throw error;
  }
  writeKeys(keys, botId, issued);
  const engine: Awaited<ReturnType<typeof engineOf>> = action === "provision" || action === "install" ? await engineOf(client, botId) : { ready: true };
  const tried = action === "provision" && ctx.flags["no-test"] !== true && !issued.paused ? await sendTest(ctx, client, issued, keys) : undefined;
  // Only a model the caller named: the server's own default is its business.
  const unlisted = action === "provision" && flag(ctx.flags, "model") && tried?.status !== "completed" ? engine.unlisted : undefined;
  const done = action === "provision" ? `Created ${created} (${botId}) and installed it for tenant ${tenant}.`
    : action === "install" ? `Installed ${botId} for tenant ${tenant}.`
      : action === "rotate" ? `New keys for ${botId}, tenant ${tenant}: the old ones no longer work.`
        : `Recovered ${botId} for tenant ${tenant} with new keys.`;
  // With --out - it does not say where the keys went: only the caller, such as the installer's command, knows.
  const human = [done, `Installation ${issued.id} at ${issued.endpoint}`,
    ...(keys.stdout ? [] : [`The keys are in ${keys.path}, which only you can read. They are not shown again.`]),
    ...(unlisted ? [`warning: ${unlisted}`] : []),
    ...(issued.paused ? [`warning: ${botId} is paused, so these keys don't work yet. Turn tenant ${tenant} on in Settings → Customers.`] : []),
    // A reply shows the engine works, whatever its last check said.
    ...(engine.ready || tried?.status === "completed" ? [] : [`warning: ${botId} runs on ${engine.instanceId}, which is not ready here (${engine.why}). Its platform calls fail until it is: openmausbot engine list${engine.instead ? `. This server's Claude key works for another engine, so use that: openmausbot set-model ${botId} --model ${engine.instead}` : ""}`]),
    ...(tried ? tryLines(tried, { botId, endpoint: issued.endpoint, ...(engine.instanceId ? { instanceId: engine.instanceId } : {}), ...(engine.instead ? { instead: engine.instead } : {}) }) : [])]
    .map((line) => line.startsWith("warning: ") ? hostCommand(line, ctx.env) : line);
  const result = { ok: true, botId, tenant, action, installation: issued.id, endpoint: issued.endpoint, keys: keys.path === "-" ? "stdout" : keys.path,
    ...(unlisted ? { warnings: [unlisted] } : {}), ...(tried ? { test: tried } : {}) };
  if (keys.path !== "-") return { result, exitCode: EXIT.done, human };
  // Standard output holds the keys: the result goes to standard error, as JSON with --json, and --quiet drops the words.
  if (ctx.flags.json === true) ctx.io.err(JSON.stringify(result, null, 2));
  else if (ctx.flags.quiet !== true) for (const line of human) ctx.io.err(line);
  return { result, exitCode: EXIT.done, human: [], printed: true };
}
