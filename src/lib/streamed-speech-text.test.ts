import { describe, expect, it } from "vitest";
import { toUtterances, VOICE_FIRST_BLOCK_MAX_CHARS } from "../../server/tts/speech-text.ts";
import { stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard";
import { closableLength, settledBlocks, settledStreamText } from "./streamed-speech-text";

const split = (text: string) => toUtterances(text, { firstBlockMaxChars: VOICE_FIRST_BLOCK_MAX_CHARS });

const PIECES = [
  "This one is just short enough to be the first block all by itself, with nothing added. ",
  "Here is what I found. ", "The report is ready, and the numbers look fine this week. ", "Yes. ", "No! ", "Shall I send it? ",
  "This opening goes on and on past the first block limit, and then further still, until it finally ends somewhere over here. ",
  "Run `git status --short` first. ", "Use a`this is a command. It has several sentences. Another one` here. ", "Then `pnpm exec vitest run something. very long indeed that goes past forty` once. ",
  "See [the full report. It is long](https://example.com/a/b?c=d) for more. ", "Also https://example.com/x.y/z is useful. ",
  "Look at this. ![a chart. Of sales](https://example.com/a.png) It went up. ", "It was [the first. One] we tried. ", "As [1] says. ",
  "This is **very important. Really** so. ", "And _that. One_ as well. ", "It costs ~~ten. Dollars~~ five now. ",
  "It is **the first of them. And the last one, really** too. ", "So *it was said. By them all, at length* then. ", "~~An old line. It is long enough~~ gone. ",
  "Set `a_b * c` and snake_case_name now. ", "It is 2 * 3 * 4. ", "**Note.** It is short. ", "***All of it. Every single piece*** counts. ",
  "Ask Dr. Smith e.g. today. ", "Version 1.2.3 is 3.5 times faster. ", "Open src/components/CallView.tsx now. ", "Great 🎉. ",
  "He said \"go.\" Then he went. ", "今天的报告已经准备好了。数字看起来不错！ ", "Look <https://example.com/a.b> here. ",
];
const BLOCKS = [
  "\n\n```bash\nls -la. Now go\necho done. ok\n```\n\n", "\n\n~~~\nls. Now\n~~~\n\n", "\n\n```json\n{\"a\": [1, \"b. c\"]}\n```\n\n",
  "\n\n| Name | Count |\n| --- | --- |\n| Ada | 3. ok |\n| Bo | 4 |\n\n", "\n\n- Buy milk. Two litres.\n- Call Bo\n- [ ] Open item. Now\n\n",
  "\n1. First step. Then\n2. Second step\n\n", "\n\n## Next steps\n", "\n\n> quoted. text\n> goes on\n\n", "\n\n---\n\n", "\n\n",
];

/** A seeded generator: the same replies on every run. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

/** The first block closed on the way that the whole reply would not have said there, if any. */
function firstWrong(text: string): { after: string; said: string | undefined; whole: string | undefined } | null {
  const whole = split(stripLeakedSystemHarnessMessages(text));
  for (let length = 1; length < text.length; length += 1) {
    const written = text.slice(0, length);
    const closed = settledBlocks(split(settledStreamText(written)));
    const at = closed.findIndex((block, index) => block !== whole[index]);
    if (at >= 0) return { after: written.slice(-60), said: closed[at], whole: whole[at] };
  }
  return null;
}

describe("settledStreamText", () => {
  it.each([...PIECES, ...BLOCKS])("closes only blocks the finished reply holds, wherever it is cut: %j", (piece) => {
    expect(firstWrong(`It starts here today. ${piece}Then it goes on for a while. And it ends here.`)).toBeNull();
  });

  it("closes only blocks the finished reply holds in mixed markdown", () => {
    const pick = random(7);
    for (let reply = 0; reply < 50; reply += 1) {
      let text = "";
      for (let piece = 0; piece < 7; piece += 1) text += pick(4) ? PIECES[pick(PIECES.length)]! : BLOCKS[pick(BLOCKS.length)]!;
      expect(firstWrong(text)).toBeNull();
    }
  });

  it("still closes a sentence before the unfinished part", () => {
    const written = "Here is what I found. The report is ready for you. Everything is in [the full";
    expect(settledBlocks(split(settledStreamText(written)))).toEqual(["Here is what I found.", "The report is ready for you."]);
    expect(settledStreamText("The file is some_name. Take 2 * 3 of [them](https://a.example) now. Then it")).toMatch(/now\. Then $/);
  });
});

describe("closableLength", () => {
  it.each([
    ["no sentence is over", "Here is what I found", 0, 0],
    ["the next sentence is too short to stand alone", "Here is what I found. The report", 0, 0],
    ["the next sentence has begun", "Here is what I found. The report is", 0, 22],
    ["nothing closed since", "Here is what I found. The report is ready", 22, 22],
    ["a long text has no end in it", "word ".repeat(20), 0, 100],
  ])("when %s", (_, text, asked, length) => {
    expect(closableLength(text, asked)).toBe(length);
  });
});
