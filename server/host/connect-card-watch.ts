import type { ConnectorCardData } from "../../shared/connector-card.ts";
import { SIGN_IN_WATCH_MS } from "../../shared/connect-link.ts";

/** Composio's hosted sign-in ends in the person's browser and tells this server nothing, so someone has to ask. */
const QUIET_MS = 10_000;
const EAGER_FOR_MS = 2 * 60 * 1_000;
const LATER_QUIET_MS = 30_000;
const MOST_WATCHED = 50;

export interface CardPlace {
  botId: string;
  threadId: string;
  messageId: string;
}

export interface ConnectCardWatchDeps<Status> {
  card(at: CardPlace): ConnectorCardData | undefined;
  read(slugs: string[]): Promise<Status>;
  settle(at: CardPlace, asked: ConnectorCardData, status: Status): void;
  /** False while this server may not start work: the watch waits without asking. */
  ready(): boolean;
}

interface Watch {
  at: CardPlace;
  slug: string;
  alias: string | undefined;
  /** Whether the press this watch stands for would still be allowed. */
  stands(): boolean;
  pressedAt: number;
  askedAt: number;
}

const waits = (card: ConnectorCardData | undefined, watch: Pick<ConnectorCardData, "slug" | "alias">): card is ConnectorCardData =>
  card?.status === "authorizing" && card.slug === watch.slug && card.alias === watch.alias
  && !card.dismissed && !card.superseded && !card.resumed;

const dueAt = (watch: Watch): number =>
  watch.askedAt + (watch.askedAt - watch.pressedAt < EAGER_FOR_MS ? QUIET_MS : LATER_QUIET_MS);

/** Asks whether a pressed Connect card's sign-in finished while no screen asks. A stopped card is followed too: its
 * connection is kept, and nothing is parked on it to carry on. */
export function createConnectCardWatch<Status>(deps: ConnectCardWatchDeps<Status>) {
  const watches = new Map<string, Watch>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking = false;
  const keyOf = (at: CardPlace) => `${at.threadId}:${at.messageId}`;

  function arm(soonest = 1_000): void {
    clearTimeout(timer);
    timer = undefined;
    if (asking || !watches.size) return;
    const next = Math.min(...[...watches.values()].map(dueAt));
    timer = setTimeout(() => void ask(), Math.min(LATER_QUIET_MS, Math.max(soonest, next - Date.now())));
    timer.unref();
  }

  function open(key: string, watch: Watch): ConnectorCardData | null {
    if (watches.get(key) !== watch) return null;
    const card = deps.card(watch.at);
    if (Date.now() - watch.pressedAt < SIGN_IN_WATCH_MS && waits(card, watch) && watch.stands()) return card;
    watches.delete(key);
    return null;
  }

  async function ask(): Promise<void> {
    asking = true;
    let ready = false;
    try {
      ready = deps.ready();
      const waiting = [...watches].flatMap(([key, watch]) => {
        const card = open(key, watch);
        return card ? [{ key, watch, card }] : [];
      });
      const due = ready ? waiting.filter(({ watch }) => Date.now() >= dueAt(watch)) : [];
      if (!due.length) return;
      for (const { watch } of due) watch.askedAt = Date.now();
      const status = await deps.read([...new Set(due.map(({ card }) => card.slug))]).catch(() => null);
      if (!status || !deps.ready()) return;
      for (const { key, watch, card } of due) {
        if (!open(key, watch)) continue;
        deps.settle(watch.at, card, status);
        open(key, watch);
      }
    } catch {
      console.warn("[connect] could not follow a sign-in started from a chat");
    } finally {
      asking = false;
      arm(ready ? undefined : QUIET_MS);
    }
  }

  return {
    /** Connect was pressed and its sign-in started; pressing it again starts over. A press the card no longer waits for,
     * as a later one changed it meanwhile, leaves the later one's watch alone. */
    pressed(at: CardPlace, card: Pick<ConnectorCardData, "slug" | "alias">, stands: () => boolean): void {
      if (!waits(deps.card(at), card)) return;
      const key = keyOf(at), now = Date.now();
      watches.delete(key);
      if (watches.size >= MOST_WATCHED) watches.delete(watches.keys().next().value!);
      watches.set(key, { at, slug: card.slug, alias: card.alias, stands, pressedAt: now, askedAt: now });
      arm();
    },
    /** A screen just asked about this card itself. */
    asked(at: CardPlace): void {
      const watch = watches.get(keyOf(at));
      if (watch) watch.askedAt = Date.now();
    },
  };
}
