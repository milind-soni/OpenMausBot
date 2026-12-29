import { MENTION_PICKS_MAX, resolveMentions } from "../../../shared/room-mentions.ts";
import { Editor } from "../../terminal/editor.ts";

/** As the app counts a long paste. */
const LONG = { characters: 900, lines: 12 };
const PASTED = /^<pasted-text(?: index="\d+")?>\n([\s\S]*?)\n<\/pasted-text>$/gm;
/** What no text needs: every control but a new line and a tab. */
const CONTROLS = /[^\P{Cc}\n\t]/gu;

/** What a person writes to one conversation, kept while they look at another. */
export class Draft {
  readonly editor = new Editor();
  /** The first row that shows when they do not all fit. */
  top = 0;
  /** The words that did not go through, and the id they went with: the same words go again under the same one. */
  private failed: { text: string; sendId: string } | undefined;
  private pastes = 0;
  private readonly picks = new Map<string, { id: string; name: string }>();
  private walk: { at: number; mine: string; shown: string } | undefined;

  get empty(): boolean {
    return !this.editor.text.trim();
  }

  paste(text: string): void {
    const kept = text.replace(/\r\n?/g, "\n").replace(CONTROLS, "");
    if (kept.length >= LONG.characters || kept.split("\n").length >= LONG.lines) this.holdPaste(kept);
    else this.editor.insert(kept);
  }

  private holdPaste(text: string): void {
    const lines = text.split("\n").length;
    const index = ++this.pastes;
    this.editor.hold(`<pasted-text index="${index}">\n${text}\n</pasted-text>`, `[Pasted text #${index}, ${lines > 1 ? `${lines} lines` : `${text.length} characters`}]`);
  }

  /** As the server is to read it: what is held stands on lines of its own. */
  get message(): string {
    return this.editor.parts.map(({ text, held }) => (held ? text : text.trim())).filter(Boolean).join("\n\n");
  }

  /** Hands over what was written, and the id it goes out with. */
  take(fresh: () => string): { written: string; sendId: string } {
    const { text } = this.editor;
    const sendId = this.failed?.text === text ? this.failed.sendId : fresh();
    this.clear();
    return { written: text, sendId };
  }

  /** Puts words that were not sent back, in front of what was written since. */
  putBack(words: string, sendId?: string): void {
    const since = this.empty ? "" : this.editor.text;
    this.write(words);
    if (since) this.editor.insert(`\n${since}`);
    this.failed = sendId && !since ? { text: this.editor.text, sendId } : undefined;
  }

  /** The server has this line after all. */
  arrived(sendId: string): void {
    if (this.failed?.sendId === sendId && this.failed.text === this.editor.text) this.clear();
  }

  clear(): void {
    if (this.editor.text) this.editor.set("");
    this.failed = undefined;
    this.walk = undefined;
  }

  /** Writes words over what is there; a long paste in them is held again. */
  private write(message: string): void {
    this.editor.set("");
    let from = 0;
    for (const match of message.matchAll(PASTED)) {
      const before = message.slice(from, match.index).trim();
      if (before) this.editor.insert(before);
      this.holdPaste(match[1]!);
      from = match.index + match[0].length;
    }
    this.editor.insert(message.slice(from).trim());
  }

  /** One step through what was sent before, the newest first; the draft itself is at the near end. */
  step(sent: readonly string[], by: 1 | -1): void {
    const { text } = this.editor;
    const walk = this.walk?.shown === text ? this.walk : { at: -1, mine: text, shown: text };
    const at = walk.at + by;
    if (at < -1 || at >= sent.length) return;
    if (at < 0) this.editor.set(walk.mine);
    else this.write(sent[at]!);
    this.walk = { ...walk, at, shown: this.editor.text };
  }

  /** Writes a bot's name where `from` begins, and remembers which bot of that name it is. */
  mention(from: number, bot: { id: string; name: string }): void {
    this.replace(from, `@${bot.name} `);
    this.picks.set(bot.id, { id: bot.id, name: bot.name });
  }

  replace(from: number, words: string): void {
    const { text, at } = this.editor;
    const after = text.slice(at);
    this.editor.set(`${text.slice(0, from)}${words}${words.endsWith(" ") ? after.trimStart() : after}`, from + words.length);
  }

  /** The bots chosen from the list whose names the text still has. */
  get mentions(): string[] {
    const picks = [...this.picks.values()];
    return picks.length ? resolveMentions(this.editor.text, picks, picks.map(({ id }) => id)).bots.map(({ id }) => id).slice(0, MENTION_PICKS_MAX) : [];
  }
}
