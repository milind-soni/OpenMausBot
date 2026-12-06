/** An app account was just (re)connected: connect cards still open for that same app and account, in any conversation of the last week, show it connected, and work parked on them carries on.
 * An automation's question that asked in words for that app (NEEDS INPUT, no card) stops waiting once every app it names is connected. */
import type { WireMessage as Message } from "../../shared/wire.ts";
import { NEEDS_YOU_WINDOW_MS } from "../../shared/today.ts";

export interface ConnectCardSettleDeps {
  threadsWithCards(since: number): readonly string[];
  messagesFor(threadId: string): readonly Message[];
  patchMessage(threadId: string, messageId: string, patch: Partial<Message>): unknown;
  /** Continues the turn parked on these cards once every card of its request is connected. */
  resume(threadId: string, resumeKey: string): unknown;
  now(): number;
}

export interface RoutineAppAsksDeps extends Pick<ConnectCardSettleDeps, "threadsWithCards" | "messagesFor" | "patchMessage" | "now"> {
  /** The apps a question can name, by label or slug. */
  apps: ReadonlyArray<{ slug: string; label: string }>;
  /** Which of these apps are connected now. */
  connected(slugs: string[]): Promise<ReadonlySet<string>>;
}

const accountKey = (alias: string | undefined) => alias?.trim().toLowerCase() ?? "";

/** Returns how many cards it settled. MCP sign-in cards, and cards dismissed, superseded, stopped or resumed, are left as they are. */
export function settleOpenConnectCards(deps: ConnectCardSettleDeps, slug: string, alias?: string): number {
  const app = slug.toLowerCase();
  const account = accountKey(alias);
  let settled = 0;
  const since = deps.now() - NEEDS_YOU_WINDOW_MS;
  for (const threadId of deps.threadsWithCards(since)) {
    const resumeKeys = new Set<string>();
    for (const message of deps.messagesFor(threadId)) {
      const card = message.kind === "connector" ? message.connector : undefined;
      if (!card || message.at < since || card.source === "mcp" || card.slug.toLowerCase() !== app || accountKey(card.alias) !== account) continue;
      if (card.status === "connected" || card.dismissed || card.superseded || card.stopped || card.resumed) continue;
      deps.patchMessage(threadId, message.id, { connector: { ...card, status: "connected", error: undefined } });
      resumeKeys.add(card.resumeKey);
      settled++;
    }
    for (const resumeKey of resumeKeys) deps.resume(threadId, resumeKey);
  }
  return settled;
}

const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wholeWord = (name: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${escaped(name)}($|[^\\p{L}\\p{N}])`, "iu");
const routineAsk = (message: Message) => message.role === "bot" && message.kind === "text" && message.automation?.needsYou === true && message.automation.copyOf === undefined;

/** Returns how many questions it settled: those naming one of `slugs` whose every named app is connected now. */
export async function settleRoutineAppAsks(deps: RoutineAppAsksDeps, slugs: readonly string[]): Promise<number> {
  const apps = new Set(slugs.map((slug) => slug.toLowerCase()));
  const since = deps.now() - NEEDS_YOU_WINDOW_MS;
  const patterns = deps.apps.map((one) => ({ slug: one.slug.toLowerCase(), words: [wholeWord(one.label), wholeWord(one.slug)] }));
  const asks = deps.threadsWithCards(since).flatMap((threadId) => deps.messagesFor(threadId).flatMap((message) => {
    if (message.at < since || !routineAsk(message)) return [];
    const named = patterns.filter((one) => one.words.some((word) => word.test(message.text ?? ""))).map((one) => one.slug);
    return named.some((one) => apps.has(one)) ? [{ threadId, id: message.id, named }] : [];
  }));
  if (!asks.length) return 0;
  const connected = await deps.connected([...new Set(asks.flatMap((ask) => ask.named))]);
  let settled = 0;
  for (const ask of asks) {
    const message = deps.messagesFor(ask.threadId).find((row) => row.id === ask.id);
    if (!message || !routineAsk(message) || !ask.named.every((named) => connected.has(named))) continue;
    const { needsYou: _settled, ...automation } = message.automation!;
    deps.patchMessage(ask.threadId, ask.id, { automation });
    settled++;
  }
  return settled;
}

type ServiceStatus = { connected?: boolean; accounts?: ReadonlyArray<{ alias?: string; status: string }> } | undefined;

/** The host's two moments an account connects: a connect card's own check, and Settings asking about apps it is connecting. */
export function createConnectCardSettle(deps: ConnectCardSettleDeps & { routineAsks?: Pick<RoutineAppAsksDeps, "apps" | "connected"> }) {
  const asks = (slugs: string[]) => {
    if (deps.routineAsks && slugs.length) void settleRoutineAppAsks({ ...deps, ...deps.routineAsks }, slugs).catch((error) => console.warn("[connect] could not settle automation questions:", error));
  };
  return {
    card(slug: string, alias?: string) {
      asks([slug]);
      return settleOpenConnectCards(deps, slug, alias);
    },
    services(services: Record<string, ServiceStatus>) {
      for (const [slug, service] of Object.entries(services)) {
        if (service?.connected) settleOpenConnectCards(deps, slug);
        for (const account of service?.accounts ?? []) if (account.alias && /^active$/i.test(account.status)) settleOpenConnectCards(deps, slug, account.alias);
      }
      asks(Object.keys(services).filter((slug) => services[slug]?.connected));
    },
  };
}
