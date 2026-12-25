import { oneLineOf } from "../terminal/text.ts";
import { COMMAND_NAMES, optionsOf } from "./args.ts";
import { inBotShell } from "./bot-shell.ts";
import { openClient, type HeadlessClient } from "./client.ts";
import { ABOUT, SERVER_COMMANDS, TOP_LEVEL } from "./command-names.ts";
import { ENGINE_KINDS } from "./engine.ts";
import { flagsOf } from "./help.ts";
import { botState } from "./roster.ts";
import { SavedServers } from "./saved-servers.ts";
import { startOfId } from "./view.ts";

type Rec = Record<string, any>;

export interface Offer { value: string; about?: string | undefined }
/** What the shell completes by itself. */
export type Paths = "files" | "folders";

/** What only a server or the sign-ins know, asked for when a word needs it. */
export interface Known {
  fleet(): Promise<Rec>;
  models(): Promise<Rec[]>;
  servers(): ReadonlyArray<{ name: string; label: string; url: string }>;
}

type Kind = "bot" | "room" | "target" | "thread" | "team" | "model" | "engine" | "instance" | "server" | "address" | "members" | "shell" | Paths;

export const SHELLS = ["zsh", "bash", "fish", "powershell"] as const;
export type Shell = (typeof SHELLS)[number];

/** What each value of a command is; the last goes on when `more`. */
const VALUES: Readonly<Record<string, { kinds: readonly Kind[]; more?: true }>> = {
  run: { kinds: ["target"] }, send: { kinds: ["target"] }, wait: { kinds: ["target"] }, messages: { kinds: ["target"] }, interrupt: { kinds: ["target"] }, export: { kinds: ["target"] },
  edit: { kinds: ["bot"] }, "set-model": { kinds: ["bot"] }, stop: { kinds: ["bot"], more: true },
  "bots get": { kinds: ["bot"] }, "bots delete": { kinds: ["bot"], more: true }, "bots pause": { kinds: ["bot"], more: true }, "bots resume": { kinds: ["bot"], more: true }, "bots stop": { kinds: ["bot"], more: true },
  "threads list": { kinds: ["bot"] }, "threads clear": { kinds: ["bot"] }, "threads delete": { kinds: ["bot", "thread"], more: true },
  "threads archive": { kinds: ["bot", "thread"], more: true }, "threads unarchive": { kinds: ["bot", "thread"], more: true },
  "computers start": { kinds: ["bot"] }, "computers sleep": { kinds: ["bot"] },
  use: { kinds: ["server"] }, logout: { kinds: ["server"] }, "engine set": { kinds: ["engine"] }, models: { kinds: ["instance"] }, "team apply": { kinds: ["files"] }, completion: { kinds: ["shell"] },
};

const OPTION_VALUES: Readonly<Record<string, Kind | readonly string[]>> = {
  bot: "bot", channel: "room", thread: "thread", team: "team", section: "team", model: "model", members: "members", url: "address",
  "message-file": "files", "token-file": "files", "key-file": "files", out: "files", export: "folders", "data-dir": "folders",
  "on-input": ["exit", "wait", "stop"], "on-timeout": ["leave", "stop"], effort: ["low", "medium", "high", "xhigh", "max"], phone: ["ios", "android"],
  "run wait": ["job", "turn", "none"], "wait for": ["job", "turn"], "login scope": ["chat"], "token create scope": ["client", "admin"], "run task": ["new", "current"], "send task": ["new", "current"],
};

/** Other spellings of an option, which Tab leaves out. */
const ALSO = new Set(["section", "instance", "jsonl"]);

const MOST_THREADS = 40;

const offersOf = (names: readonly string[], before = ""): Offer[] => names.map((name) => ({ value: name, about: ABOUT[`${before}${name}`] }));
const actionsOf = (head: string): string[] => [
  ...COMMAND_NAMES.filter((name) => name.startsWith(`${head} `)).map((name) => name.slice(head.length + 1)), ...(SERVER_COMMANDS[head] ?? []),
];

async function valuesOf(kind: Kind, known: Known, given: readonly string[], typing: string): Promise<Offer[] | Paths> {
  if (kind === "files" || kind === "folders") return kind;
  if (kind === "shell") return SHELLS.map((value) => ({ value }));
  if (kind === "engine") return Object.keys(ENGINE_KINDS).map((value) => ({ value }));
  if (kind === "server") return known.servers().map((server) => ({ value: server.name, about: server.label }));
  if (kind === "address") return known.servers().map((server) => ({ value: server.url, about: server.label }));
  if (kind === "instance") return (await known.models()).map((engine) => ({ value: String(engine.instanceId), about: engine.displayName }));
  if (kind === "model") return (await known.models()).flatMap((engine) => ((engine.models?.options ?? []) as Rec[]).filter((model) => !model.older).map((model) => ({ value: `${engine.instanceId}/${model.id}`, about: model.label })));
  const fleet = await known.fleet();
  const bots: Rec[] = (fleet.bots ?? []).filter((bot: Rec) => !bot.hidden);
  const rooms: Rec[] = (fleet.groups ?? []).filter((room: Rec) => !room.dm);
  const people = bots.map((bot) => ({ value: String(bot.name), about: [bot.title, botState(bot, null)].filter((part) => part && part !== "idle").join(" · ") }));
  const groupChats = rooms.map((room) => ({ value: String(room.name), about: "Group chat" }));
  if (kind === "bot") return people.filter((bot) => !given.includes(bot.value));
  if (kind === "room") return groupChats;
  if (kind === "target") return [...people, ...groupChats];
  if (kind === "team") return [...new Set([...(fleet.sections ?? []), ...bots.map((bot) => bot.section)].filter(Boolean))].map((value) => ({ value: String(value) }));
  if (kind === "members") {
    const chosen = typing.split(",").slice(0, -1);
    return people.filter((bot) => !chosen.includes(bot.value)).map((bot) => ({ value: [...chosen, bot.value].join(","), about: bot.about }));
  }
  const owner = given[0] === undefined ? undefined : bots.find((bot) => bot.id === given[0] || String(bot.name).toLowerCase() === given[0]!.toLowerCase());
  return (owner ? [owner] : [...bots, ...rooms]).flatMap((one) => ((one.tasks ?? []) as Rec[]).map((task) => ({ at: Number(task.updatedAt ?? task.createdAt) || 0, value: startOfId(String(task.threadId)),
    about: [task.title || "Untitled", owner ? "" : one.name].filter(Boolean).join(" · ") }))).filter((thread) => !given.includes(thread.value)).sort((a, b) => b.at - a.at).slice(0, MOST_THREADS);
}

/** What can stand where the last of `words` is being typed. */
export async function offersFor(words: readonly string[], known: Known): Promise<Offer[] | Paths> {
  const typing = words.at(-1) ?? "";
  const before = words.slice(0, -1);
  const [head, action = ""] = before;
  const begun = (offers: Offer[] | Paths) => (typeof offers === "string" ? offers : offers.filter(({ value }) => value.toLowerCase().startsWith(typing.toLowerCase())));
  if (head === undefined) return begun(offersOf(TOP_LEVEL));
  if (head === "help") return begun(before.length === 1 ? [...offersOf(TOP_LEVEL), { value: "all", about: "Every command and option" }] : before.length === 2 ? offersOf(actionsOf(action), `${action} `) : []);
  if (before.length === 1 && !typing.startsWith("-") && actionsOf(head).length) return begun(offersOf(actionsOf(head), `${head} `));
  const verb = COMMAND_NAMES.includes(`${head} ${action}`) ? `${head} ${action}` : head;
  const options = COMMAND_NAMES.includes(verb) ? optionsOf(verb) : new Map(flagsOf(head).map((name) => [name, Object.hasOwn(OPTION_VALUES, name)]));
  const takesValue = (word: string | undefined) => word?.startsWith("--") === true && options.get(word.slice(2)) === true;
  const rest = before.slice(verb.split(" ").length);
  const last = rest.at(-1);
  const given = rest.filter((word, at) => !word.startsWith("--") && !takesValue(rest[at - 1]));
  if (takesValue(last)) {
    const values = OPTION_VALUES[`${verb} ${last!.slice(2)}`] ?? OPTION_VALUES[last!.slice(2)];
    return values === undefined ? [] : begun(typeof values === "string" ? await valuesOf(values, known, [], typing) : values.map((value) => ({ value })));
  }
  if (typing.startsWith("-")) return begun([...options.keys()].filter((name) => !ALSO.has(name) && !rest.includes(`--${name}`)).map((name) => ({ value: `--${name}` })));
  const { kinds, more } = VALUES[verb] ?? { kinds: [] };
  const kind = kinds[given.length] ?? (more ? kinds.at(-1) : undefined);
  const named = rest.some((word) => ["--bot", "--channel", "--thread"].includes(word));
  return kind === undefined || (kind === "target" && named) ? [] : begun(await valuesOf(kind, known, given, typing));
}

/** A word as it stands on the line, without its quotes and backslashes. */
export function unquoted(word: string): string {
  let out = "";
  let quote = "";
  for (let at = 0; at < word.length; at++) {
    const letter = word[at]!;
    if (quote === "'" ? letter === "'" : quote ? letter === quote : letter === "'" || letter === '"') quote = quote ? "" : letter;
    else if (letter === "\\" && quote !== "'" && at + 1 < word.length) out += word[++at]!;
    else out += letter;
  }
  return out;
}

/** Security invariant: bash runs what it is given back, so a name can only ever be text there. */
export function quotedForBash(value: string, typed: string): string {
  if (typed.startsWith('"')) return value.replace(/[\\"$`]/g, "\\$&");
  if (typed.startsWith("'")) return value.replaceAll("'", "'\\''");
  return value.replace(/[\s!"#$&'()*;<>?[\\\]^`{|}~]/g, "\\$&");
}

const PATIENCE_MS = 900;

function knownHere(env: NodeJS.ProcessEnv): Known {
  const saved = inBotShell(env) ? null : new SavedServers({ env });
  let opening: Promise<HeadlessClient> | undefined;
  const client = () => (opening ??= openClient({}, { env, ...(saved ? { saved } : {}) }, false));
  return {
    fleet: async () => (await client()).json("/api/bots?messages=0"),
    models: async () => ((await (await client()).tool("list_available_models", {})).instances ?? []).filter((engine: Rec) => engine.snapshot?.state === "available"),
    servers: () => saved?.list().servers ?? [],
  };
}

/** `__complete SHELL -- WORD…`, which the shell scripts call on Tab: an offer a line, or nothing at all. PowerShell says
 * how many words there are instead, because it passes neither an empty last one nor a -- to a script. */
export async function answerTab(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, write: (text: string) => void = (text) => { process.stdout.write(text); }): Promise<number> {
  const [shell, ...rest] = argv;
  const typed = rest.slice(shell === "powershell" ? 1 : rest.indexOf("--") + 1);
  while (typed.length < Number(rest[0])) typed.push("");
  const words = shell === "zsh" || shell === "bash" ? typed.map(unquoted) : typed;
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<Offer[]>((resolve) => { timer = setTimeout(() => resolve([]), PATIENCE_MS); });
  const offers = await Promise.race([offersFor(words, knownHere(env)), patience]).catch((): Offer[] => []);
  clearTimeout(timer);
  if (typeof offers === "string") write(`:${offers}\n`);
  else {
    write(offers.map(({ value, about }) => {
      const word = oneLineOf(value);
      return `${shell === "bash" ? quotedForBash(word, typed.at(-1) ?? "") : word}\t${oneLineOf(about ?? "")}\n`;
    }).join(""));
  }
  return 0;
}
