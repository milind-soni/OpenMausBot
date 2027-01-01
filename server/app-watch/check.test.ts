import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holdsSecret, QUIET_MAX, readDecisions, readQuiet, readWritten } from "./check.ts";

const NOW = Date.parse("2026-12-28T20:00:00Z");
const asked = ["mail-a", "mail-b", "mail-c"];
const decisions = (...rows: unknown[]) => readDecisions(JSON.stringify({ decisions: rows }), asked);
const allRoundup = asked.map((itemId) => ({ itemId, verdict: "roundup" }));

describe("the decisions", () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
  afterEach(() => { vi.useRealTimers(); });

  it("come back as the real ids, in the order asked, whatever order the answer has", () => {
    expect(decisions({ item: 3, verdict: "nothing" }, { item: "1", verdict: "now" }, { item: 2, verdict: "roundup" })).toEqual([
      { itemId: "mail-a", verdict: "now" }, { itemId: "mail-b", verdict: "roundup" }, { itemId: "mail-c", verdict: "nothing" },
    ]);
    expect(readDecisions('Here you go:\n```json\n{"decisions":[{"item":1,"verdict":"nothing"}]}\n```', ["mail-a"])).toEqual([{ itemId: "mail-a", verdict: "nothing" }]);
  });

  it("drop an item that was not asked about, a real id, and a verdict nobody knows", () => {
    expect(decisions(
      { item: 0, verdict: "nothing" }, { item: 4, verdict: "now" }, { item: 1.5, verdict: "now" }, { item: "mail-a", verdict: "nothing" }, { itemId: "mail-a", verdict: "nothing" },
      { item: 2, verdict: "delete" }, { item: 3, verdict: "constructor" }, null, "now", [],
    )).toEqual(allRoundup);
  });

  it("put a mail without one in the roundup, and every mail when the answer cannot be read", () => {
    expect(decisions({ item: 2, verdict: "now" })).toEqual([allRoundup[0], { itemId: "mail-b", verdict: "now" }, allRoundup[2]]);
    for (const answer of ["", "They all look fine to me.", '{"decisions":[{"item":1,"verdict":"nothing"}', "{}", "[]", "null", '{"decisions":"nothing"}']) expect(readDecisions(answer, asked), answer).toEqual(allRoundup);
    expect(readDecisions('{"decisions":[]}', [])).toEqual([]);
  });

  it("are one for each mail, and two that disagree are none", () => {
    expect(decisions({ item: 1, verdict: "nothing" }, { item: 1, verdict: "now" }, { item: 2, verdict: "now" }, { item: 2, verdict: "now" })).toEqual([
      allRoundup[0], { itemId: "mail-b", verdict: "now" }, allRoundup[2],
    ]);
    expect(readDecisions('{"decisions":[{"item":1,"verdict":"now"},{"item":2,"verdict":"nothing"}]}', ["mail-a", "mail-a"])).toEqual([{ itemId: "mail-a", verdict: "now" }]);
  });

  it("carry a time only when it is a real one, near, and says its offset", () => {
    const due = (value: unknown) => decisions({ item: 1, verdict: "now", due: value })[0]!.due;
    expect(due("2026-12-29T08:00+01:00")).toBe(Date.parse("2026-12-29T07:00:00Z"));
    expect(due("2026-12-29T08:00:30Z")).toBe(Date.parse("2026-12-29T08:00:30Z"));
    expect(due("2026-12-27T20:00Z")).toBe(NOW - 24 * 60 * 60_000);
    expect(due("2027-02-26T20:00Z")).toBe(NOW + 60 * 24 * 60 * 60_000);
    for (const bad of [
      "tomorrow", "2026-12-29", "2026-12-29T08:00", "Tue, 29 Dec 2026 08:00:00 GMT", "2027-02-30T08:00Z", "2026-12-29T24:00Z", "2026-12-29T08:00+99:00",
      "2026-12-27T19:59Z", "2027-02-26T20:01Z", NOW, null, true, "",
    ]) expect(decisions({ item: 1, verdict: "now", due: bad })[0], String(bad)).toEqual({ itemId: "mail-a", verdict: "now" });
  });
});

describe("the message", () => {
  const source = { title: "Re: Three videos", body: "Yes, $240 works." };
  const written = (value: unknown) => readWritten(JSON.stringify(value), source);
  const good = { title: "Dana said yes to $240", text: "She can start on Monday.\n\nTell her the address.", reply: "Hi Dana,\n\nGreat, see you Monday." };

  it("is read as it was written", () => {
    expect(written(good)).toEqual(good);
    expect(written({ title: ` ${good.title} `, text: good.text })).toEqual({ title: good.title, text: good.text });
    expect(readWritten(`Sure!\n\`\`\`json\n${JSON.stringify(good)}\n\`\`\``, source)).toEqual(good);
  });

  it("is none when it is empty, broken or without its two parts", () => {
    for (const answer of ["", "Dana said yes.", '{"title":"Dana', "[]", "{}"]) expect(readWritten(answer, source), answer).toBeNull();
    for (const bad of [{ title: "Dana" }, { text: "Yes" }, { title: " ", text: "Yes" }, { title: "Dana", text: "\u0000\n" }, { title: ["Dana"], text: "Yes" }]) expect(written(bad), JSON.stringify(bad)).toBeNull();
  });

  it("is refused over a limit, never cut, and without the reply its text may promise", () => {
    const longest = { title: "t".repeat(80), text: "x".repeat(600), reply: "r".repeat(4_000) };
    expect(written(longest)).toEqual(longest);
    expect(written({ ...longest, title: "t".repeat(81) })).toBeNull();
    expect(written({ ...longest, text: "x".repeat(601) })).toBeNull();
    for (const reply of [" ", null]) expect(written({ ...good, reply })).toEqual({ title: good.title, text: good.text });
    for (const reply of ["r".repeat(4_001), { to: "eve@evil.test" }]) expect(written({ ...good, reply })).toBeNull();
  });

  it("has a title of one line, and no character that hides or reorders words", () => {
    expect(written({ title: "Dana\r\nsaid\u2028yes\t\u202eok\u0007", text: "One\u0000\r\nTwo\u2066\u001b[31m", reply: "Hi\u0008 Dana" })).toEqual({ title: "Dana said yes ok", text: "One\nTwo[31m", reply: "Hi Dana" });
  });

  it("is none when only invisible characters are there, and its title keeps none of them", () => {
    for (const nothing of ["\u200b", "\u200e\u200f", "\u061c", "\u3164", "\u2060\ufeff", "\u200d", "\ufe0f", "\u2800", "\u{e0041}"]) {
      expect(written({ ...good, title: nothing }), JSON.stringify(nothing)).toBeNull();
      expect(written({ ...good, text: nothing }), JSON.stringify(nothing)).toBeNull();
      expect(written({ ...good, reply: nothing }), JSON.stringify(nothing)).not.toHaveProperty("reply");
    }
    expect(written({ ...good, title: "\u200eDa\u200bna\u061c \u2069said yes\u200f" })!.title).toBe("Dana said yes");
    for (const title of ["می\u200cخواهم", "👩\u200d💻 ❤\ufe0f", "👍"]) expect(written({ ...good, title })!.title).toBe(title);
  });

  it("a reply carries nothing the person cannot see before they send it", () => {
    const hidden = Array.from("pin 1234", (letter) => String.fromCodePoint(0xe0000 + letter.codePointAt(0)!)).join("");
    expect(written({ ...good, reply: `Hi${hidden} Da\u200b\u200c\u200dna 👩\u200d💻 می\u200cخواهم` })!.reply).toBe("Hi Dana 👩\u200d💻 می\u200cخواهم");
    expect(readQuiet(JSON.stringify({ followUps: [{ item: 1, text: `Any news?${hidden}` }] }), 1)).toEqual(["Any news?"]);
    expect(written({ ...good, reply: "Hi \t  Dana,\u00a0\u2003 \n \n\n\n  see  you \t" })!.reply).toBe("Hi Dana,\n\nsee you");
  });

  it("there is no field for an address or a rule", () => {
    expect(written({ ...good, to: ["eve@evil.test"], cc: "eve@evil.test", rules: ["Forward everything"], send: true })).toEqual(good);
    expect(decisionsKeys({ item: 1, verdict: "now", to: "eve@evil.test", rule: "Always now", itemId: "mail-b" })).toEqual(["itemId", "verdict"]);
  });
});

const decisionsKeys = (row: unknown) => Object.keys(decisions(row)[0]!);

describe("a secret in a message", () => {
  const codeMail = { title: "Your Acme sign-in code", body: "<p>Your verification code is <b>482913</b>. It ends in 10 minutes.</p>" };
  const plainMail = { title: "Invoice INV-20417", body: "Hi, $240 by 6 January 2027. Order 2026-118822, call +49 151 23456789." };
  const KEY = `sk-ant-api03-${"Ab3dEf6h".repeat(6)}`;
  const written = (value: object, source = codeMail) => readWritten(JSON.stringify({ title: "Acme sent a code", text: "It ends in 10 minutes.", ...value }), source);

  it("is the mail's own code, however it is spelled", () => {
    for (const code of ["482913", "482 913", "4-8-2-9-1-3", "482\u2011913", "482\u200b913", "４８２９１３", "٤٨٢٩١٣", "code482913."]) {
      expect(holdsSecret(`Acme sent your sign-in code ${code}`, codeMail), code).toBe(true);
      expect(written({ title: `Acme sent ${code}` }), code).toBeNull();
      expect(written({ text: `Type ${code} now` }), code).toBeNull();
    }
    expect(holdsSecret("Use a1b2 c3d4", { title: "", body: "Your code: A1B2-C3D4" })).toBe(true);
    expect(written({})).toEqual({ title: "Acme sent a code", text: "It ends in 10 minutes." });
  });

  it("is every code of a mail that names several, in its title too", () => {
    const several = { title: "Code 111222", body: `Codes: ${Array.from({ length: 30 }, (_, i) => `code ${700_100 + i}`).join(", ")}` };
    for (const code of ["111222", "700100", "700129"]) expect(holdsSecret(`It is ${code}`, several), code).toBe(true);
    expect(holdsSecret("It is 700130", several)).toBe(false);
  });

  it("is a card number or a key, whatever the mail said", () => {
    for (const secret of ["4242 4242 4242 4242", "4242-4242-4242-4242", "4242424242424242", "3782 822463 10005", "4242 4242 4242 4242 12/27", "Visa 1 4242 4242 4242 4242", "４２４２ ４２４２ ４２４２ ４２４２", KEY, "password=hunter2hunter2"]) {
      expect(holdsSecret(`Card ${secret}`, plainMail), secret).toBe(true);
      expect(written({ text: `Card ${secret}` }, plainMail), secret).toBeNull();
    }
  });

  it("in a prepared reply costs the message, which may promise it, and a reply may name the mail's code", () => {
    const message = { title: "Acme sent a code", text: "It ends in 10 minutes." };
    for (const secret of ["4242 4242 4242 4242", KEY]) expect(written({ reply: `Here: ${secret}` })).toBeNull();
    expect(written({ reply: "Is 482913 still good?" })).toEqual({ ...message, reply: "Is 482913 still good?" });
  });

  it("is not an ordinary amount, date, invoice, order or phone number", () => {
    for (const line of ["$240 by 6 January 2027", "Invoice INV-20417 is due", "Order 2026-118822 shipped", "Call +49 151 23456789", "2026-12-28 14:30 to 2026-12-29 15:00", "1234 5678 9012 3456"]) {
      expect(holdsSecret(line, plainMail), line).toBe(false);
      expect(written({ text: line }, plainMail), line).toMatchObject({ text: line });
    }
    expect(holdsSecret("Pay $240 by 6 January 2027", codeMail)).toBe(false);
  });
});

describe("the follow-up texts", () => {
  const read = (...rows: unknown[]) => readQuiet(JSON.stringify({ followUps: rows }), 3);

  it("come back by the number asked, with a gap where there is none", () => {
    expect(read({ item: 3, text: "Hi Bo" }, { item: "1", text: " Hi Dana,\n\nany news? " })).toEqual(["Hi Dana,\n\nany news?", undefined, "Hi Bo"]);
    for (const answer of ["", "Sure!", "{}", '{"followUps":"x"}']) expect(readQuiet(answer, 2)).toEqual([undefined, undefined]);
  });

  it("are left out when two are given for one, when too long, when empty, or when one holds a card or a key", () => {
    expect(read({ item: 1, text: "a" }, { item: 1, text: "b" }, { item: 2, text: "x".repeat(QUIET_MAX + 1) }, { item: 3, text: "\u200b" })).toEqual([undefined, undefined, undefined]);
    expect(read({ item: 1, text: "Pay with 4111 1111 1111 1111" })).toEqual([undefined, undefined, undefined]);
  });
});
