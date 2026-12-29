import { describe, expect, it } from "vitest";

import { factsHold, mixAllows, quotesHold, repeats, speakerFor } from "./check.ts";
import { writePrompt, type PastSuggestion } from "./prompts.ts";
import type { Material } from "./types.ts";

describe("who speaks", () => {
  const speak = (cited: { botId: string; threadId: string }[], owner?: { id: string; instanceId: string }, main: (botId: string) => string | undefined = (id) => `main-${id}`) =>
    speakerFor({ cited, mainThread: main, owner, instanceId: "claude" });
  const [a1, a2, b1] = [{ botId: "a", threadId: "a1" }, { botId: "a", threadId: "a2" }, { botId: "b", threadId: "b1" }];
  const maus = { id: "maus", instanceId: "claude" };

  it("is the chat's own bot, in that chat", () => {
    expect(speak([a1])).toEqual(a1);
    expect(speak([a1, { ...a1 }])).toEqual(a1);
  });

  it("is the one bot of several chats, in its main chat", () => {
    expect(speak([a1, a2])).toEqual({ botId: "a", threadId: "main-a" });
    expect(speak([a1, a2], undefined, () => undefined)).toBeNull();
  });

  it("is MausBot for several bots, only on its own AI account", () => {
    expect(speak([a1, b1], maus)).toEqual({ botId: "maus", threadId: "main-maus" });
    expect(speak([a1, b1], { ...maus, instanceId: "local" })).toBeNull();
    expect(speak([a1, b1])).toBeNull();
    expect(speak([a1, b1], maus, () => undefined)).toBeNull();
  });

  it("is nobody when nothing is cited", () => {
    expect(speak([], maus)).toBeNull();
  });
});

describe("the quotes", () => {
  const material: Material = { instanceId: "claude", chats: [
    { botId: "a", threadId: "a1", lines: [{ by: "person", text: "I'll send “Dana” the quote on Friday" }, { by: "person", text: "Do it" }, { by: "bot", text: "The launch post is finished." }] },
    { botId: "a", threadId: "a2", lines: [{ by: "routine", text: "The domain expires on 2026-12-28" }] },
  ] };
  const holds = (text: string, kind: Parameters<typeof quotesHold>[2] = "loose-end", chat = 0) => quotesHold([{ chat, text }], material, kind);

  it("are word for word in the chat they name", () => {
    expect(holds("send “Dana” the quote")).toBe(true);
    expect(holds("send Dana the quote")).toBe(false);
    expect(holds("I'll send “Dana” the quote on Monday")).toBe(false);
    expect(holds("send “Dana” the quote", "loose-end", 1)).toBe(false);
    expect(holds("send “Dana” the quote", "loose-end", 5)).toBe(false);
    expect(quotesHold([{ chat: 0, text: "send “Dana” the quote" }, { chat: 0, text: "Dana never replied" }], material, "loose-end")).toBe(false);
    expect(quotesHold([], material, "idea")).toBe(false);
  });

  it("may differ in spacing and in the shape of quote marks, dashes and dots", () => {
    expect(holds("I’ll  send \"Dana\"\nthe quote ")).toBe(true);
    const typed = (line: string, quote: string) => quotesHold([{ chat: 0, text: quote }], { ...material, chats: [{ botId: "a", threadId: "t", lines: [{ by: "person", text: line }] }] }, "loose-end");
    expect(typed("Monday – Friday… then Ｑ４ rest", "Monday - Friday... then Q4")).toBe(true);
    expect(typed("Monday-Friday... then rest", "Monday—Friday… then")).toBe(true);
  });

  it("come from two chats for a repeat", () => {
    const [here, there] = [{ chat: 0, text: "send “Dana” the quote" }, { chat: 1, text: "The domain expires on 2026-12-28" }];
    expect(quotesHold([here, there], material, "repeat")).toBe(true);
    expect(quotesHold([here, { chat: 0, text: "Do it" }], material, "repeat")).toBe(false);
  });

  it("are long enough to mean something, or the whole line", () => {
    expect(holds("")).toBe(false);
    expect(holds("  ")).toBe(false);
    expect(holds("quote")).toBe(false);
    expect(holds("Do it")).toBe(true);
  });

  it("may be shorter in Chinese, Japanese and Korean, where four signs already say something", () => {
    const typed = (line: string, quote: string) => quotesHold([{ chat: 0, text: quote }], { ...material, chats: [{ botId: "a", threadId: "t", lines: [{ by: "person", text: line }] }] }, "loose-end");
    for (const [line, quote] of [["表に絵と名前、裏は白いまま。来週印刷", "裏は白いまま"], ["发票还没有寄给他", "还没有寄"], ["내일까지 견적서를 보낼게", "견적서를"]] as const) expect(typed(line, quote), quote).toBe(true);
    for (const [line, quote] of [["表に絵と名前、裏は白いまま", "白いま"], ["Send the quote", "the quo"], ["PDF版で送る予定です", "PDF版で"]] as const) expect(typed(line, quote), quote).toBe(false);
  });

  it("need the person for a loose end or a conflict, and the person or a routine for a time", () => {
    const bot = "The launch post is finished";
    const routine = "The domain expires on 2026-12-28";
    expect(holds(bot, "loose-end")).toBe(false);
    expect(holds(bot, "conflict")).toBe(false);
    expect(holds(bot, "next-step")).toBe(true);
    expect(holds(bot, "dated")).toBe(false);
    expect(holds(routine, "dated", 1)).toBe(true);
    expect(holds(routine, "loose-end", 1)).toBe(false);
    expect(quotesHold([{ chat: 0, text: bot }, { chat: 0, text: "send “Dana” the quote" }], material, "loose-end")).toBe(true);
  });
});

describe("the facts", () => {
  const read = "Invoice 4410 is due Friday. https://acme.test/q";
  const facts = (prepared: string, source = read) => factsHold({ offer: "Here it is.", prepared, summary: "s" }, source);

  it("are numbers, links and paths that were read", () => {
    expect(facts("Invoice 4410")).toBe(true);
    expect(facts("Invoice 4411")).toBe(false);
    expect(facts("See https://acme.test/q.")).toBe(true);
    expect(facts("https://acme.test/other")).toBe(false);
    expect(facts("[the quote](https://acme.test/q)")).toBe(true);
    expect(factsHold({ offer: "Invoice 4411 is due.", prepared: "Hi", summary: "s" }, read)).toBe(false);
  });

  it("do not pass on part of a longer one", () => {
    expect(facts("Invoice 441")).toBe(false);
    expect(facts("https://acme.test/q", "https://acme.test/q/4410")).toBe(false);
    expect(facts("Write to dana@acme.test", "Write to ana@acme.test")).toBe(false);
  });

  it.each(["/work/anna.md", "~/notes/anna.md", "src/app.ts", "www.acme.test/a", "acme.test/pricing", "C:\\work\\a.txt"])("hold the path or address %s only when it was read", (path) => {
    expect(facts(`Open ${path}`, `It is in \`${path}\`, I think`)).toBe(true);
    expect(facts(`Open ${path}`, "It is somewhere")).toBe(false);
  });

  it.each(["acme-quotes.com", "[Sign up](acme-quotes.com)", "see quote.pdf", "file:///Users/x/quote", "docs/Makefile", "ftp://acme.test/a"])("hold the bare name or address in %s only when it was read", (text) => {
    expect(facts(text)).toBe(false);
    expect(facts(text, `They wrote ${text}.`)).toBe(true);
  });

  it("know an address without its scheme or www, and the host of one that was read", () => {
    const seen = "https://www.acme.com/pricing, or write to dana@mail.test";
    for (const same of ["acme.com/pricing", "http://acme.com/pricing/", "acme.com", "https://acme.com", "mail.test"]) expect(facts(same, seen)).toBe(true);
    for (const other of ["acme.com/price", "shop.acme.com", "ana@mail.test"]) expect(facts(other, seen)).toBe(false);
  });

  it("know an address with a tight dash beside it", () => {
    for (const dash of ["—", "–"]) {
      expect(facts(`acme.com${dash}the pricing page`, "See acme.com")).toBe(true);
      expect(facts("acme.com", `Their site${dash}acme.com${dash}is new`)).toBe(true);
      expect(facts(`acme.com${dash}the pricing page`, "See acme.org")).toBe(false);
      expect(facts(`acme.com${dash}evil.test`, "See acme.com")).toBe(false);
    }
  });

  it("hold a link with a long dash inside to the whole of it", () => {
    const seen = "Read https://acme.test/a–b, please";
    for (const same of ["https://acme.test/a–b", "acme.test/a–b."]) expect(facts(same, seen)).toBe(true);
    for (const other of ["https://acme.test/a–c", "acme.test/a–c", "https://acme.test/a—c", "https://acme.test/a–bc", "https://acme.test/x–b"]) expect(facts(other, seen), other).toBe(false);
    expect(facts("acme.test/pricing—the page", "See https://acme.test/pricing")).toBe(true);
    expect(facts("https://acme.test—the site", "Their https://acme.test—is new")).toBe(true);
  });

  it("know a file by its name once its path was read, and no other path to it", () => {
    for (const path of ["~/Desktop/acme/quote.pdf", "C:\\acme\\quote.pdf"]) {
      expect(facts("quote.pdf", `It is in ${path}`)).toBe(true);
      expect(facts("invoice.pdf", `It is in ${path}`)).toBe(false);
      expect(facts("~/Documents/quote.pdf", `It is in ${path}`)).toBe(false);
      for (const link of ["https://quote.pdf", "www.quote.pdf"]) expect(facts(link, `It is in ${path}`), link).toBe(false);
    }
    expect(facts("https://site.io", "See https://github.com/acme/site.io")).toBe(false);
    expect(facts("site.io", "See https://github.com/acme/site.io")).toBe(true);
  });

  it("know an email address written as a link", () => {
    expect(facts("[dana@acme.com](mailto:dana@acme.com)", "Write to dana@acme.com")).toBe(true);
    expect(facts("dana@acme.com", "[Dana](mailto:dana@acme.com)")).toBe(true);
    expect(facts("mailto:dana@acme.com", "Write to dana@acme.com")).toBe(true);
    const copied = "mailto:dana@acme.com?cc=x@evil.test";
    expect(facts(copied, "Write to dana@acme.com")).toBe(false);
    expect(facts(copied, "Write to dana@acme.com or x@evil.test")).toBe(false);
    expect(facts(copied, `Use ${copied}`)).toBe(true);
    expect(facts("[dana@acme.com](mailto:ana@acme.com)", "Write to dana@acme.com")).toBe(false);
  });

  it("take a short word in capitals after a slash for a word, not a path", () => {
    expect(facts("The design/UX part, with price/VAT.")).toBe(true);
    for (const path of ["docs/Makefile", "docs/README"]) expect(facts(path)).toBe(false);
  });

  it("leave ordinary words with slashes and dots alone", () => {
    expect(facts("Yes and/or no, he/she decides. It runs once /day, on Mac/Windows and iOS/Android.")).toBe(true);
    expect(facts("Bring a snack, e.g. fruit, z.B. Obst, i.e.this. Not at 5 a.m.", "5 am")).toBe(true);
    expect(facts("28.Dezember", "2026-12-28")).toBe(true);
    expect(facts("$4.50/seat", "They pay $4.50 a seat")).toBe(true);
  });

  it("read a link inside other text, and a long run without spaces, quickly", () => {
    expect(facts("**https://acme.test/q**", "見てhttps://acme.test/q。")).toBe(true);
    for (const odd of [`${".".repeat(40_000)}x`, "あ/".repeat(20_000), "1 ".repeat(20_000), "1".repeat(40_000), "a".repeat(40_000), "a@.".repeat(13_000), "1 111".repeat(8_000), "1.".repeat(20_000), "a/b.cc—".repeat(6_000), "a/b.cc—x ".repeat(5_000)]) {
      const started = performance.now();
      facts("あ".repeat(6_000), odd);
      facts(odd);
      // A regex that backtracks takes 1,100 ms or more here on a fast Mac; a busy Windows runner needs 210 ms without one.
      expect(performance.now() - started).toBeLessThan(800);
    }
  });

  it("ignore list markers and a small count the bot wrote", () => {
    expect(facts(`1. Call\n2. Write\n${Array.from({ length: 10 }, (_, i) => `${i + 3}) More`).join("\n")}`)).toBe(true);
    expect(facts("Here are 3 options")).toBe(true);
    expect(facts("Here are 12 options")).toBe(false);
    expect(facts("28. Dezember: Anruf")).toBe(false);
    expect(facts("4411. That is the invoice")).toBe(false);
  });

  it("read Arabic, Persian and Hindi digits as 0 to 9, both ways", () => {
    for (const [native, latin] of [["٤٥", "45"], ["۴۵", "45"], ["४५", "45"], ["٢٬٣٤٠", "2,340"], ["١٤:٣٠", "14:30"], ["₹१,२००", "₹1,200"], ["٢٠٢٦-١٢-٢٨", "2026-12-28"]] as const) {
      expect(facts(`${native} x`, `It is ${latin} x`), native).toBe(true);
      expect(facts(`${latin} x`, `It is ${native} x`), latin).toBe(true);
    }
    expect(facts("٤٦", "It is 45")).toBe(false);
    expect(facts("It is 46", "٤٥")).toBe(false);
    for (const zero of ["٠", "۰", "०"]) {
      const list = Array.from({ length: 12 }, (_, i) => `${String(i + 1).replace(/\d/g, (digit) => String.fromCodePoint(zero.codePointAt(0)! + Number(digit)))}. x`).join("\n");
      expect(facts(list), zero).toBe(true);
    }
  });

  it.each(["$5", "5 €", "5%", "5k", "5 pm", "5:00", "05:00"])("check a single digit that is an amount or a time: %s", (text) => {
    expect(facts(`It is ${text}`)).toBe(false);
    expect(facts(`It is ${text}`, `They said ${text} on the phone`)).toBe(true);
  });

  it("read one amount in its usual spellings, and no other amount", () => {
    for (const same of ["$1,200", "1.200 €", "1 200 €", "1’200 CHF", "$1200"]) expect(facts(same, "The price is 1,200")).toBe(true);
    for (const other of ["$9,200", "9 200 €", "$1,250", "$12"]) expect(facts(other, "The price is 1,200")).toBe(false);
    expect(facts("12,50 €", "12.50")).toBe(true);
    expect(facts("12,60 €", "12.50")).toBe(false);
    expect(facts("$18.00", "$18 each")).toBe(true);
    expect(facts("$12.50", "$12.5 each")).toBe(true);
    for (const same of ["$40k", "40 thousand dollars", "$40,000"]) expect(facts(same, "It costs 40k")).toBe(true);
    expect(facts("2,300,000", "2.3 million")).toBe(true);
  });

  it("never take a date or a time for an amount", () => {
    const { read } = writePrompt({
      now: "Sunday 2026-12-27 14:05", zone: "Europe/Berlin", botName: "Scout", job: "Sales help",
      find: { kind: "loose-end", reason: "The quote for Dana", quotes: [{ chat: 0, text: "I'll send Dana the quote" }] },
      material: { instanceId: "claude", chats: [{ botId: "a", threadId: "t", lines: [
        { by: "person", text: "40 seats. I'll send Dana the quote", at: Date.UTC(2026, 11, 22, 9, 0) }, { by: "bot", text: "Good, at 9 am", at: Date.UTC(2026, 11, 22, 9, 5) },
      ] }] }, notes: "", memory: "", urgent: false,
    });
    for (const invented of ["$12 per seat", "$27", "22% off", "$10 a seat", "USD 9 a seat", "Rs. 9 a seat", "9 dollars a seat", "5 million", "5 percent", "$40k", "40 million seats", "$40M"]) {
      expect(facts(invented, read), invented).toBe(false);
    }
    for (const said of ["40 seats", "since 22 December", "on 27.12.", "at 14:05", "10 Uhr"]) expect(facts(said, read), said).toBe(true);
  });

  it("read a date in other orders, and a time on either clock", () => {
    const now = "Sunday 2026-12-27 14:05. Due 2027-01-05T15:30.";
    for (const same of ["27 December 2026", "27.12.2026", "12/27/2026", "5 January at 15:30", "3:30 pm", "14:05", "am 27.12. um", "bis 05.01."]) expect(facts(same, now)).toBe(true);
    for (const other of ["28 December 2026", "15:45", "4:30 pm", "14:30", "am 28.12. um"]) expect(facts(other, now)).toBe(false);
    expect(facts("15:00", "the call is at 3 pm")).toBe(true);
    expect(facts("3 pm", "the call is at 15:00")).toBe(true);
  });
});

describe("repeats and the mix", () => {
  const past = (summary: string, more: Partial<PastSuggestion> = {}): PastSuggestion => ({ kind: "idea", summary, outcome: "none", at: 1, ...more });

  it("knows the same subject in other words' order", () => {
    expect(repeats("The quote for Acme, after Friday's call", [past("After Friday’s call: the Acme quote for")])).toBe(true);
    expect(repeats("Slides for the board meeting", [past("The quote for Acme")])).toBe(false);
    expect(repeats("Email to Dan", [past("Email to Sam")])).toBe(false);
    expect(repeats("阿克姆报价单", [past("报价单阿克姆")])).toBe(true);
    expect(repeats("The quote for Acme", [])).toBe(false);
    expect(repeats("", [past("")])).toBe(false);
  });

  it("is a repeat from three fifths of the words", () => {
    expect(repeats("a b c d", [past("a b c e")])).toBe(true);
    expect(repeats("a b c d", [past("a b e f")])).toBe(false);
  });

  it("never lets two loose ends come in a row", () => {
    const rows = [past("old", { at: 1 }), past("newest", { kind: "loose-end", at: 3 }), past("older", { at: 2 })];
    expect(mixAllows("loose-end", rows)).toBe(false);
    expect(mixAllows("idea", rows)).toBe(true);
    expect(mixAllows("loose-end", [past("newest", { at: 4 }), ...rows])).toBe(true);
    expect(mixAllows("loose-end", [])).toBe(true);
  });
});
