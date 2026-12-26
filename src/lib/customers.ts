// Settings → Customers (GET and POST /api/customers): what its words and choices are made of. New keys come in one answer
// and stay in the component that shows them, never in the store or the browser's storage.
import type { AddCustomerRequest, ChangeCustomerRequest, Customer, CustomerBot, CustomerChanged, CustomersView } from "../../shared/customers";
import { platformKeysText, type PlatformKeys } from "../../shared/platform-keys";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api, ApiError } from "@/state/api";
import type { InstanceInfo } from "@/state/store";
import { instanceCanRun } from "./company-models";
import { localizedRelativeTime } from "./relative-time";

export type ShownCustomers = Extract<CustomersView, { shown: true }>;

/** The tenant ID's rule, as the server checks it. */
export const CUSTOMER_ID = /^[A-Za-z0-9_-]{1,96}$/;

/** Marks that turn the direction of the words around them. */
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/** A bot's name inside other words: its own letters only, and one read right to left set apart from them. */
export function plainName(name: string): string {
  const plain = name.replace(TURNS, "");
  return RIGHT_TO_LEFT.test(plain) ? `\u2068${plain}\u2069` : plain;
}

/** Two bots of a customer with the same name carry their IDs, so that nobody replaces the keys of the wrong one: the start
 * of them, unless that is the same too. */
function namedBots(bots: readonly CustomerBot[]): CustomerBot[] {
  const names = bots.map((bot) => plainName(bot.name)), starts = bots.map((bot) => bot.botId.slice(0, 8));
  const idOf = (at: number) => new Set(starts).size === bots.length ? starts[at] : bots[at]!.botId;
  return bots.map((bot, at) => ({ ...bot, name: names.filter((name) => name === names[at]).length > 1 ? `${names[at]} (${idOf(at)})` : names[at]! }));
}

export function withPlainNames(view: CustomersView): CustomersView {
  return view.shown ? { ...view, customers: view.customers.map((customer) => ({ ...customer, bots: namedBots(customer.bots) })) } : view;
}

/** Another customer whose ID differs from `id` only in capital letters. */
export function twinOf(id: string, customers: readonly Customer[]): string | null {
  return customers.find((one) => one.id !== null && one.id !== id && one.id.toLowerCase() === id.toLowerCase())?.id ?? null;
}

export function customerName(customer: Customer): string {
  return customer.id ?? t(customer.nameLost ? "customers.nameLost" : "customers.unlinked");
}

export type Access = "on" | "partly" | "off" | "hold";

/** One word for a customer with several bots: `partly` while some still answer and others were stopped or are on hold.
 * With one stopped and none on, new keys turn nothing on, as the server settles it. */
export function customerAccess(bots: readonly CustomerBot[]): Access {
  if (bots.every((bot) => bot.state === "on")) return "on";
  if (bots.some((bot) => bot.state === "on")) return "partly";
  return bots.some((bot) => bot.paused) ? "off" : "hold";
}

export const ACCESS_WORD: Record<Access, LocaleKey> = { on: "customers.state.on", partly: "customers.state.partly", off: "customers.state.off", hold: "customers.state.hold" };

/** Parts of one line: a wrapped line keeps each dot behind the part before it. */
export const dotted = (parts: readonly (string | null | undefined | false)[]): string => parts.filter(Boolean).join("\u00a0· ");

/** "42 answered · 1 failed · 2 hours ago", or that nothing came in the last seven days; lines break only between the parts. */
export function activityLine(bots: readonly CustomerBot[], now = Date.now()): string {
  const sum = (key: "answers" | "failures" | "waiting") => bots.reduce((total, bot) => total + bot[key], 0);
  const last = Math.max(0, ...bots.map((bot) => bot.lastActivityAt ?? 0));
  const answers = sum("answers"), failures = sum("failures"), waiting = sum("waiting");
  return dotted([
    answers || failures || waiting || last > now - 7 * 86_400_000 ? t("customers.answered", { count: answers }) : t("customers.quiet"),
    failures > 0 && t("customers.failed", { count: failures }),
    waiting > 0 && t("customers.waiting", { count: waiting }),
    last > 0 && localizedRelativeTime(last, activeLocale(), now),
  ].map((part) => part && part.replaceAll(" ", "\u00a0")));
}

const FAILURES: Record<string, LocaleKey> = {
  engine_auth: "customers.failure.auth", engine_missing: "customers.failure.missing", model_unknown: "customers.failure.model",
  provider_limit: "customers.failure.limit", spend_cap: "customers.failure.limit", usage_limit: "customers.failure.limit", timeout: "customers.failure.timeout", busy: "customers.failure.busy",
};

/** Why a chat failed: a RunFailure code of the SDK in words. */
export const failureWords = (code: string): string => t(FAILURES[code] ?? "customers.failure.internal");

/** What keeps a bot from answering its customer now, else what its last chat ran into. */
export function botProblem(bot: CustomerBot): string | null {
  if (bot.detached) return t("customers.bot.detached");
  if (bot.blocked) return t(bot.blocked === "missing_journal" ? "customers.bot.noHistory" : "customers.bot.hold");
  if (bot.unavailable) return t("customers.bot.unavailable");
  return bot.lastFailure ? t("customers.bot.lastFailure", { reason: failureWords(bot.lastFailure) }) : null;
}

const REFUSALS: Record<string, LocaleKey> = {
  customer_exists: "customers.error.exists", engine_cannot: "customers.error.engine", left_behind: "customers.error.leftBehind",
  tenant_limit: "settings.licence.customersFull", tenant_licence_required: "settings.licence.customersFree",
  no_such_customer: "customers.error.gone", recovery_required: "customers.bot.hold", server_only: "customers.bot.detached",
  delete_bot_first: "customers.error.detached", reconcile_before_disable: "customers.error.running", customer_off: "customers.error.off",
  busy: "customers.error.busy", spend_cap: "customers.failure.limit", too_many_tests: "customers.error.tests", no_such_test: "customers.error.testLost",
  instructions_too_long: "customers.error.instructions", unavailable: "customers.bot.unavailable", missing_journal: "customers.bot.noHistory",
  nothing_to_change: "customers.error.gone", admin_origin_required: "customers.error.gone", not_used_here: "customers.error.gone", forbidden: "customers.error.gone",
  own_page_required: "customers.locked.ownPage", https_required: "customers.locked.https", confirm_on_server: "customers.locked.confirm",
  session_ended: "customers.error.signedOut", bot_on_page: "customers.error.botOnPage",
};

/** Sends one change. `api` reads an answer that was cut off as an empty one, which would lose new keys without a word. */
export async function changeCustomers(path: "/api/customers" | "/api/customers/change", request: AddCustomerRequest | ChangeCustomerRequest): Promise<CustomerChanged> {
  const changed = await api<CustomerChanged>(path, { method: "POST", body: JSON.stringify(request) });
  if (!Array.isArray(changed.keys) || !changed.view) throw new Error("answer cut off");
  return changed;
}

/** No answer of this server's came back (connection lost, a proxy's own error page, an answer cut off): the change may have been made. */
export const answerLost = (error: unknown): boolean => !(error instanceof ApiError) || typeof error.body?.error !== "string";

/** A refused change in plain words; the server's own when it gave a sentence and no code. `lost`: the words when no answer came. */
export function refusalWords(error: unknown, lost = t("customers.error.lost")): string {
  if (answerLost(error)) return lost;
  const body = error instanceof ApiError ? error.body : undefined;
  if (body?.error === "refused" && typeof body.words === "string") return body.words;
  return refusalCodeWords(typeof body?.error === "string" ? body.error : "", { bot: typeof body?.bot === "string" ? body.bot : "" });
}

export function refusalCodeWords(code: string, params: { bot?: string } = {}): string {
  return t(Object.hasOwn(REFUSALS, code) ? REFUSALS[code]! : "customers.error.other", { bot: plainName(params.bot ?? "") });
}

export interface ModelGroup { instanceId: string; name: string; models: { id: string; label: string }[] }

/** The AIs a customer's bot can use here with their models, and the ones set up or almost set up that can't, with why. */
export function customerModels(instances: readonly InstanceInfo[], engines: readonly string[]): { groups: ModelGroup[]; cannot: { name: string; why: string }[] } {
  const groups: ModelGroup[] = [];
  const cannot: { name: string; why: string }[] = [];
  for (const instance of instances) {
    const { instanceId, displayName: name } = instance;
    const runs = instanceCanRun(instance);
    const models = instance.models.options.filter((model) => !model.orgBlocked && !model.needsCliUpdate).map(({ id, label }) => ({ id, label }));
    if (engines.includes(instanceId) && runs && models.length) groups.push({ instanceId, name, models });
    else if (engines.includes(instanceId)) {
      cannot.push({ name, why: instance.policy?.reason ?? t(instance.snapshot.state !== "available" ? "customers.model.notInstalled" : "customers.model.signedOut") });
    } else if (runs) cannot.push({ name, why: t("customers.model.cannot") });
  }
  return { groups, cannot };
}

/** The keys as a file, in the format of `openmausbot platform --out`. */
export function downloadKeys(keys: PlatformKeys): void {
  const url = URL.createObjectURL(new Blob([platformKeysText(keys)], { type: "application/json" }));
  Object.assign(document.createElement("a"), { href: url, download: `${keys.tenant}-${keys.botId}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
