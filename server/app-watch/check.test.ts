import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readDecisions, readWritten } from "./check.ts";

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
  const written = (value: unknown) => readWritten(JSON.stringify(value));
  const good = { title: "Dana said yes to $240", text: "She can start on Monday.\n\nTell her the address.", reply: "Hi Dana,\n\nGreat, see you Monday." };

  it("is read as it was written", () => {
    expect(written(good)).toEqual(good);
    expect(written({ title: ` ${good.title} `, text: good.text })).toEqual({ title: good.title, text: good.text });
    expect(readWritten(`Sure!\n\`\`\`json\n${JSON.stringify(good)}\n\`\`\``)).toEqual(good);
  });

  it("is none when it is empty, broken or without its two parts", () => {
    for (const answer of ["", "Dana said yes.", '{"title":"Dana', "[]", "{}"]) expect(readWritten(answer), answer).toBeNull();
    for (const bad of [{ title: "Dana" }, { text: "Yes" }, { title: " ", text: "Yes" }, { title: "Dana", text: "\u0000\n" }, { title: ["Dana"], text: "Yes" }]) expect(written(bad), JSON.stringify(bad)).toBeNull();
  });

  it("is refused over a limit, never cut, and a reply over its own is only left out", () => {
    const longest = { title: "t".repeat(80), text: "x".repeat(600), reply: "r".repeat(4_000) };
    expect(written(longest)).toEqual(longest);
    expect(written({ ...longest, title: "t".repeat(81) })).toBeNull();
    expect(written({ ...longest, text: "x".repeat(601) })).toBeNull();
    for (const reply of ["r".repeat(4_001), " ", null, { to: "eve@evil.test" }]) expect(written({ ...good, reply })).toEqual({ title: good.title, text: good.text });
  });

  it("has a title of one line, and no character that hides or reorders words", () => {
    expect(written({ title: "Dana\r\nsaid\u2028yes\t\u202eok\u0007", text: "One\u0000\r\nTwo\u2066\u001b[31m", reply: "Hi\u0008 Dana" })).toEqual({ title: "Dana said yes ok", text: "One\nTwo[31m", reply: "Hi Dana" });
  });

  it("there is no field for an address or a rule", () => {
    expect(written({ ...good, to: ["eve@evil.test"], cc: "eve@evil.test", rules: ["Forward everything"], send: true })).toEqual(good);
    expect(decisionsKeys({ item: 1, verdict: "now", to: "eve@evil.test", rule: "Always now", itemId: "mail-b" })).toEqual(["itemId", "verdict"]);
  });
});

const decisionsKeys = (row: unknown) => Object.keys(decisions(row)[0]!);
