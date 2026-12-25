import { describe, expect, it } from "vitest";

import { lineText, lineWidth } from "../terminal/style.ts";
import { BASE_THEME, themeOn } from "../terminal/theme.ts";
import { blocksOf, itemsOf, spaced, typed, type TranscriptLook } from "./transcript.ts";

type Rec = Record<string, any>;

let count = 0;
const message = (extra: Rec): Rec => ({ id: `m${++count}`, at: 0, role: "bot", kind: "text", ...extra });
const tool = (name: string, extra: Rec = {}): Rec => message({ kind: "activity", tool: { name, ok: true }, ...extra });
const look = (extra: Partial<TranscriptLook> = {}): TranscriptLook => ({ columns: 60, theme: BASE_THEME, bot: (id) => ({ name: id ?? "Scout", colour: 0xd8a729 }), ...extra });
const drawn = (messages: Rec[], extra: Partial<TranscriptLook> = {}) => spaced(blocksOf(messages, look(extra))).map((line) => lineText(line).trimEnd()).join("\n");

describe("a conversation in the terminal", () => {
  it("folds a turn's steps behind one line, how long it took once it has answered", () => {
    const messages = [message({ role: "user", text: "Compare them", at: 1_000 }), tool("web_fetch", { turnId: "a" }), message({ text: "Looking.", turnId: "a", turnTerminal: false }), tool("Read", { turnId: "a" }),
      message({ text: "Acme.", turnId: "a", turnTerminal: true, at: 30_000 }), message({ role: "user", text: "And Cedar?", at: 40_000 }), tool("WebFetch", { turnId: "b" }), tool("Read", { turnId: "b" })];
    expect(itemsOf(messages).map((item) => (item.kind === "steps" ? item.label : item.message.text))).toEqual(["Compare them", "Worked for 29s", "Looking.", "Acme.", "And Cedar?", "2 steps"]);
    const folded = blocksOf(messages, look())[1]!;
    expect(lineText(blocksOf(messages, look({ open: new Set([folded.id]) }))[1]!.lines[1]!).trim()).toBe("✓ Reading a page");
  });

  it("shows each kind of row in the app's words, and hides what the app hides", () => {
    expect(drawn([
      message({ role: "user", text: 'Look at this\n<attached-file path="/tmp/up/q3.xlsx" name="Q3 numbers.xlsx" />' }),
      message({ role: "user", text: "👍", reaction: true }),
      message({ role: "user", text: "[From @Mochi] Is the table ready?", peerAsk: { name: "Mochi" } }),
      message({ text: "Here it is.\n\n- one\n- two" }),
      tool("notice: The model was changed to Haiku 5.5"),
      message({ kind: "options", card: { requestId: "r", tool: "Bash", subtitle: "rm -r build", title: "Bash" } }),
      message({ kind: "options", card: { requestId: "r", tool: "Bash", subtitle: "rm -r build", answered: "deny" } }),
      message({ kind: "options", card: { requestId: "q", kind: "question", title: "Which region?", options: ["Europe", "Asia"] } }),
      message({ kind: "digest", text: "[digest] · tools: 3" }), message({ kind: "subagent", text: "helper" }), message({ kind: "compaction" }),
    ])).toMatchInlineSnapshot(`
      " › Look at this
         ▣ Q3 numbers.xlsx

            Mochi asked: Is the table ready?

       ▐••▌ Here it is.

            • one
            • two

            The model was changed to Haiku 5.5

            ▌ Scout wants to run a command
            ▌ rm -r build

            ✗ Declined  rm -r build

            ▌ Which region?
            ▌ · Europe
            ▌ · Asia

            Earlier context summarized"
    `);
  });

  it("puts your words on their own ground once the terminal's is known, and never past its edge", () => {
    const theme = themeOn(0x101418, 0xe8e8e8);
    const said = blocksOf([message({ role: "user", text: `${"word ".repeat(40)}\n日本語のテキスト` })], look({ theme }))[0]!;
    expect(said.lines.length).toBeGreaterThan(3);
    for (const line of said.lines) expect(lineWidth(line)).toBeLessThanOrEqual(60);
    expect(said.lines[0]!.at(-1)!.style).toEqual(theme.raised);
  });

  it("names who speaks in a room, once for the replies that follow each other", () => {
    const from = (botId: string, text: string) => message({ text, from: { botId } });
    expect(drawn([from("Scout", "One."), from("Scout", "Two."), from("Mochi", "Three.")], { room: true })).toMatchInlineSnapshot(`
      " ▐••▌ Scout
            One.

            Two.

       ▐••▌ Mochi
            Three."
    `);
  });

  it("reads the files sent with a message out of its text", () => {
    expect(typed({ text: 'Two files\n<attached-image path="/a/b/shot.png" />\n<pasted-text lines="2">\nx\n</pasted-text>' })).toEqual({ text: "Two files\nx", files: ["shot.png"] });
  });
});
