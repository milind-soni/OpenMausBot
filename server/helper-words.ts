// The server operator's own words for MausBot's first messages: welcome.json in the data folder, or the file
// OMB_WELCOME_FILE names, read at start. What it leaves out, MausBot says in its own words.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { HelperIntroField, HelperWords } from "../shared/default-bot.ts";
import { DATA_DIR } from "./config.ts";
import { helperIntroMessage } from "./default-bot.ts";
import type { BotRecord, Store } from "./store.ts";

type WordsByLanguage = NonNullable<HelperIntroField["helperWords"]>;

/** As many as MausBot's own intro, whose arrival the app times part by part. */
export const INTRO_MESSAGES_MAX = 3;
export const MESSAGE_CHARS_MAX = 600;

const oneLine = (text: string): string => text.replace(/[\p{Cc}\s]+/gu, " ").trim();

/** Always one line: a model may read the transcript as "User: …" and "Assistant: …" lines, and a line break here could
 * put words in the person's mouth. */
const message = z.string().transform(oneLine)
  .pipe(z.string().min(1, "a message must not be empty").max(MESSAGE_CHARS_MAX, `a message is ${MESSAGE_CHARS_MAX} characters at most`));

const welcomeSchema = z.record(
  z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/),
  z.object({
    intro: z.array(message).min(1).max(INTRO_MESSAGES_MAX, `the intro is ${INTRO_MESSAGES_MAX} messages at most`).optional(),
    followup: z.object({ own: message.optional(), backup: message.optional(), none: message.optional() }).strict().optional(),
  }).strict(),
  { error: (issue) => (issue.code === "invalid_key" ? "a language is its lowercase tag, such as en, id or pt-br" : undefined) },
);

/** `notice`: one line for the server's log, null when there is no file. */
export function loadHelperWords(env: NodeJS.ProcessEnv = process.env): { words: WordsByLanguage | null; notice: string | null } {
  const file = env.OMB_WELCOME_FILE || join(DATA_DIR, "welcome.json");
  if (!env.OMB_WELCOME_FILE && !existsSync(file)) return { words: null, notice: null };
  const refused = (why: string) => ({ words: null, notice: `welcome: ${file}: ${oneLine(why)}; MausBot keeps its own words` });
  try {
    const parsed = welcomeSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) return { words: parsed.data, notice: `welcome: ${Object.keys(parsed.data).join(", ")} (from ${file})` };
    const issue = parsed.error.issues[0]!;
    return refused([issue.path.join("."), issue.message].filter(Boolean).join(": "));
  } catch (error) {
    return refused(error instanceof Error ? error.message : String(error));
  }
}

/** What the model and clients without `helperWords` read: the English, else the first language given. */
export function storedWords(words: WordsByLanguage | null | undefined): HelperWords | undefined {
  return words ? words.en ?? Object.values(words)[0] : undefined;
}

/** Puts the file's words on MausBot's intro, or takes them off again, while nobody has opened its chat. A conversation
 * that has started keeps the words it began with. Never throws: a server that can't save them starts all the same. */
export function introduceInHelperWords(store: Pick<Store, "messagesTail" | "patchMessage">, maus: BotRecord, { words, notice } = loadHelperWords()): void {
  if (notice) console.log(notice);
  try {
    const [intro, ...since] = store.messagesTail(maus.threadId, 2).messages;
    if (!intro?.helperIntro || since.length || maus.welcomed || (!words && !intro.helperWords)) return;
    const own = helperIntroMessage(maus).card!;
    const [title = own.title, ...rest] = storedWords(words)?.intro ?? [own.title, own.subtitle];
    const subtitle = rest.join(" ");
    store.patchMessage(maus.threadId, intro.id, { helperWords: words ?? undefined, text: `${title} ${subtitle}`.trim(), card: { ...intro.card!, title, subtitle } });
  } catch (error) {
    console.warn(`welcome: could not update MausBot's first messages, so they stay as they were: ${oneLine(error instanceof Error ? error.message : String(error))}`);
  }
}
