// A person asks a bot in chat to move to another place of their own, and the bot raises one card: where to, what
// changes, and Move. The bot only asks; the person's click starts the move the "Move to" menu starts, run by the app on
// their computer. A client that doesn't know `moveAsk` draws the card's title, subtitle and options.

/** The bots' tool that raises the card. */
export const ASK_TO_MOVE_TOOL = "ask_to_move";
/** The card's tool name: no engine has a tool by this name, and "Always allow" is never offered for it. */
export const MOVE_ASK_TOOL = "move_bot";

export type MovePlaceKind = "my-cloud" | "own-server" | "home-computer" | "this-computer";
/** `key`: as the app on the person's computer names the place (`computer`, `cloud`, or `s` and 8 hex). `state`: whether it
 * can take a bot now; `setup`, there is no My Cloud yet. */
export interface MovePlace {
  key: string;
  kind: MovePlaceKind;
  name: string;
  state: "ready" | "update" | "shared" | "offline" | "setup";
}

/** "asking" until an answer; "waiting" once Move was pressed, while the bot finishes its reply; "moving" from when the
 * app starts the move; "moved" once the bot lives there. "overtaken": the person wrote before it started. "ended": the
 * conversation was stopped, or its bot arrived by another move. */
export type MoveAskState = "asking" | "waiting" | "moving" | "moved" | "declined" | "cancelled" | "overtaken" | "ended";

export interface MoveAskCard {
  state: MoveAskState;
  /** Where to, in the person's words, when they named a place. */
  to?: string;
  /** What the bot goes on with once it is there. */
  note: string;
  /** The place the card goes to: suggested to a phone, then the one the person confirmed. */
  place?: Pick<MovePlace, "key" | "kind" | "name">;
  /** What the app on the computer read of the bot's project, for a phone: whether a yes there takes it along, and the lines
   * that say so; `folder`: which folder that is, for the app to compare, never shown. Null, it works in no folder; missing, not read yet, and a phone can't confirm. */
  code?: { goes: boolean; lines: string[]; folder?: string } | null;
  /** There was nowhere to go yet when it was asked: the card offers a My Cloud. */
  offer?: true;
  /** The bot itself goes nowhere (every place has its own MausBot, and a Chief stays with its team): the card only offers
   * a My Cloud, and never becomes a move. */
  stays?: true;
  /** Why the last try didn't start, in the app's words. */
  error?: string;
  /** The request ids it had before it asked again: a yes to one of those is a yes to what it said then. */
  was?: string[];
  /** The computer whose app runs the move the person confirmed, by its server's id: a place's `key` is that computer's
   * own word for it, so `computer` is that one, and no other computer's app goes on with this card. */
  by?: string;
  /** Confirmed on the phone paired with that computer, so its app takes the move up from here. */
  phone?: true;
  /** When it was answered Not now. */
  declinedAt?: number;
  /** Once moved: whether the bot went on by itself. False when the person wrote first, or it couldn't. */
  wentOn?: boolean;
  /** Ended because its bot arrived: word that it was this card's move after all still counts. */
  landed?: true;
}

export interface MoveAskField {
  /** A bot the person asked to move asks them to confirm it. */
  moveAsk?: MoveAskCard;
}

/** The card can still turn into a move: a person's new line cancels it. */
export const moveAskOpen = (state: MoveAskState): boolean => state === "asking" || state === "waiting";

const words = (text: string) => ` ${text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const KIND_WORDS: ReadonlyArray<readonly [MovePlaceKind, RegExp]> = [
  ["this-computer", / (?:this (?:computer|mac|pc|laptop|machine)|my (?:laptop|computer|mac|macbook|pc)|back here|here) /],
  ["my-cloud", / (?:my cloud|the cloud|cloud) /],
  ["home-computer", / (?:home|house|other (?:computer|mac|pc|machine)|mac mini|desktop) /],
  ["own-server", / (?:server|vps|box) /],
];

/** Words that say what kind of place it is, never which one: "my server" is not "Studio server" when there are two. */
const KIND_ONLY = /\b(?:cloud|server|vps|box|home|house|other|computer|mac|macbook|pc|laptop|machine|desktop)\b/gu;

/** The one place the person's words name, by its name first and then by its kind; null when none or several fit. */
export function matchMovePlace(said: string | undefined, places: readonly MovePlace[]): MovePlace | null {
  const asked = words(said ?? "").replace(/^ (?:the|my|our) (?=.*\p{L}.* )(?!cloud |laptop |computer |mac |macbook |pc )/u, " ");
  if (!asked.trim()) return null;
  const only = (found: readonly MovePlace[]) => (found.length === 1 ? found[0]! : null);
  const named = places.filter((place) => words(place.name).trim());
  const exact = named.filter((place) => words(place.name) === asked);
  if (exact.length) return only(exact);
  const within = named.filter((place) => asked.includes(words(place.name)) || (asked.replace(KIND_ONLY, "").trim() && words(place.name).includes(asked)));
  if (within.length) return only(within);
  const kinds = new Set(KIND_WORDS.filter(([, pattern]) => pattern.test(asked)).map(([kind]) => kind));
  return kinds.size ? only(places.filter((place) => kinds.has(place.kind))) : null;
}

const STAYS_ON: readonly MovePlaceKind[] = ["my-cloud", "own-server", "home-computer"];

/** The place the card opens on: the one the person named when it can take the bot; with none named, the best place that
 * can and keeps running: My Cloud, a server, then another computer. Null: the person picks from the list. */
export function suggestMovePlace(said: string | undefined, places: readonly MovePlace[]): MovePlace | null {
  if (said?.trim()) {
    const named = matchMovePlace(said, places);
    return named?.state === "ready" ? named : null;
  }
  for (const kind of STAYS_ON) {
    const found = places.find((place) => place.kind === kind && place.state === "ready");
    if (found) return found;
  }
  return null;
}

/** The card's words for a client that doesn't draw `moveAsk`, English only, mirroring src/locales/en.json. */
export const MOVE_ASK_WORDS = {
  "placeMove.confirm.title": "Move {bot} to {place}?",
  "placeMove.back.title": "Move {bot} to this computer?",
  "moveAsk.where": "Where should {bot} move?",
  "moveAsk.onComputer": "To move {bot}, open this chat in the app on your computer.",
  "moveAsk.onPhone": "It starts once {bot} is done answering. Keep your computer awake until the move is done.",
  "moveAsk.stays": "{bot} works only while your computer is on",
  "moveAsk.staysOpen": "To answer, open this chat in the app on your computer.",
  "placeMove.row.waitingBot": "Moves to {place} once it's done answering",
  "placeMove.row.waitingBotHere": "Moves here once it's done answering",
  "placeMove.row.moving": "Moving to {place}…",
  "placeMove.row.movingHere": "Moving to this computer…",
  "moveAsk.moved": "{bot} moved to {place}.",
  "moveAsk.overtaken": "Not moved, because you wrote a new message.",
  "moveAsk.cancelled": "Move cancelled.",
  "computerAsk.action.notNow": "Not now",
  "computerAsk.state.ended": "No longer needed",
} as const;
export type MoveAskKey = keyof typeof MOVE_ASK_WORDS;

export function moveAskText(key: MoveAskKey, params: Record<string, string> = {}): string {
  return MOVE_ASK_WORDS[key].replace(/\{(\w+)\}/g, (whole, name: string) => params[name] ?? whole);
}

/** What the card says of itself once it no longer asks, as a catalog key; null while it asks. */
export function moveAskOutcome(card: Pick<MoveAskCard, "state" | "place">): MoveAskKey | null {
  const here = card.place?.kind === "this-computer";
  switch (card.state) {
    case "waiting": return here ? "placeMove.row.waitingBotHere" : "placeMove.row.waitingBot";
    case "moving": return here ? "placeMove.row.movingHere" : "placeMove.row.moving";
    // What happened, which stays true once the bot goes on elsewhere; a page that knows where it lives now says so instead.
    case "moved": return "moveAsk.moved";
    case "declined": return "computerAsk.action.notNow";
    case "cancelled": return "moveAsk.cancelled";
    case "overtaken": return "moveAsk.overtaken";
    case "ended": return "computerAsk.state.ended";
    default: return null;
  }
}
