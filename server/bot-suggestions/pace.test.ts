import { describe, expect, it } from "vitest";

import type { SuggestionLevel } from "../../shared/suggestion-level.ts";
import { alertAt, dueAtOf, levelNow, lookNow, nextWakeAt, settle, shouldStop } from "./pace.ts";
import type { DatedRow, SuggestionRow, SuggestionState } from "./state.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const zone = "Europe/Berlin";
/** An instant from Berlin's winter clock. */
const at = (local: string) => Date.parse(`${local}:00+01:00`);
const noon = at("2026-12-28T12:00");

const row = (when: number, outcome?: SuggestionRow["outcome"], more: Partial<SuggestionRow> = {}): SuggestionRow => ({
  id: `s${when}`, at: when, botId: "a", threadId: "t", messageId: "m", instanceId: "claude", from: [], kind: "idea", summary: "s",
  ...(outcome ? { outcome, settledAt: when + HOUR } : {}), ...more,
});
const dated = (dueAt: number): DatedRow => ({ id: `d${dueAt}`, instanceId: "claude", from: [], what: "w", due: "2026-12-28T15:00", dueAt, writes: 0 });
const state = (more: Partial<SuggestionState> = {}): SuggestionState => ({ version: 1, looks: { day: "", count: 0 }, seen: {}, rows: [], dated: [], ...more });

type LookInput = Parameters<typeof lookNow>[0];
const input = (more: Partial<LookInput> = {}): LookInput => ({
  state: state(), chosen: "normal", now: noon, zone, news: ["claude"], lastPersonAt: noon - 2 * HOUR, anyBusy: false, ...more,
});
const look = (more: Partial<LookInput> = {}) => lookNow(input(more));
const full = { instanceId: "claude", datedOnly: false };

describe("a look", () => {
  it("needs something new", () => {
    expect(look({ news: [] })).toBeNull();
    expect(look()).toEqual(full);
    expect(look({ lastPersonAt: undefined })).toEqual(full);
  });

  it("waits for 45 quiet minutes, or 3 hours since the last look, and for every bot to finish", () => {
    expect(look({ lastPersonAt: noon - 44 * MINUTE })).toBeNull();
    expect(look({ lastPersonAt: noon - 45 * MINUTE })).toEqual(full);
    const writing = noon - 20 * MINUTE;
    expect(look({ lastPersonAt: writing })).toBeNull();
    expect(look({ lastPersonAt: writing, state: state({ lastLookAt: noon - 3 * HOUR + MINUTE }) })).toBeNull();
    expect(look({ lastPersonAt: writing, state: state({ lastLookAt: noon - 3 * HOUR }) })).toEqual(full);
    expect(look({ anyBusy: true })).toBeNull();
  });

  it("runs from 9:00 until 21:00 where the person is, or in UTC when nobody knows where", () => {
    const when = (time: string) => look({ now: at(`2026-12-28T${time}`), lastPersonAt: undefined });
    expect(when("08:59")).toBeNull();
    expect(when("09:00")).toEqual(full);
    expect(when("20:59")).toEqual(full);
    expect(when("21:00")).toBeNull();
    for (const unknown of [undefined, "Nowhere/Land"]) {
      const at0900Utc = Date.parse("2026-12-28T09:00:00Z");
      expect(look({ now: at0900Utc - MINUTE, zone: unknown, lastPersonAt: undefined })).toBeNull();
      expect(look({ now: at0900Utc, zone: unknown, lastPersonAt: undefined })).toEqual(full);
    }
  });

  it("happens 4 times a day at most", () => {
    expect(look({ state: state({ looks: { day: "2026-12-28", count: 3 } }) })).toEqual(full);
    expect(look({ state: state({ looks: { day: "2026-12-28", count: 4 } }) })).toBeNull();
    expect(look({ state: state({ looks: { day: "2026-12-27", count: 4 } }) })).toEqual(full);
  });

  it("goes to the group looked at longest ago, one never looked at first", () => {
    const seen = { claude: noon - HOUR, local: noon - 2 * HOUR };
    expect(look({ news: ["claude", "local"], state: state({ seen }) })?.instanceId).toBe("local");
    expect(look({ news: ["claude", "local", "new"], state: state({ seen }) })?.instanceId).toBe("new");
    expect(look({ news: ["claude"], state: state({ seen }) })?.instanceId).toBe("claude");
  });

  it("keeps only dated items once the pace is used up", () => {
    const datedOnly = (chosen: SuggestionLevel, rows: SuggestionRow[]) => look({ chosen, state: state({ rows }) })?.datedOnly;
    const [morning, yesterday] = [at("2026-12-28T00:10"), at("2026-12-27T23:50")];
    expect(datedOnly("normal", [row(morning)])).toBe(true);
    expect(datedOnly("normal", [row(yesterday)])).toBe(false);
    expect(datedOnly("normal", [row(morning, undefined, { urgent: true })])).toBe(false);
    expect(datedOnly("more", [row(morning), row(morning + 1)])).toBe(false);
    expect(datedOnly("more", [row(morning), row(morning + 1), row(morning + 2)])).toBe(true);
    expect(datedOnly("fewer", [row(noon - 6 * DAY), row(noon - 7 * DAY + 1)])).toBe(true);
    expect(datedOnly("fewer", [row(noon - 6 * DAY), row(noon - 7 * DAY)])).toBe(false);
  });

  it("keeps to the slower pace after misses", () => {
    const misses = [4, 3, 2].map((days) => row(noon - days * DAY, "declined"));
    expect(look({ chosen: "more", state: state({ rows: [...misses, row(noon - HOUR)] }) })?.datedOnly).toBe(true);
    expect(look({ chosen: "more", state: state({ rows: [...misses.slice(1), row(noon - HOUR)] }) })?.datedOnly).toBe(false);
  });

  it("starts at the person's choice again after a restart, with no second slot that day", () => {
    const [misses, restartedAt] = [[4, 3, 2].map((days) => row(noon - days * DAY, "declined")), noon - 2 * HOUR];
    expect(look({ chosen: "more", state: state({ restartedAt, rows: [...misses, row(noon - HOUR)] }) })?.datedOnly).toBe(false);
    expect(look({ state: state({ restartedAt, rows: [row(noon - 3 * HOUR)] }) })?.datedOnly).toBe(true);
  });

  it("never happens when suggestions are off or have stopped", () => {
    expect(look({ chosen: "off" })).toBeNull();
    expect(look({ state: state({ stoppedAt: noon - DAY }) })).toBeNull();
  });
});

describe("the level now", () => {
  const rows = (...outcomes: (SuggestionRow["outcome"] | "open" | "urgent miss" | "urgent taken")[]) => outcomes.map((outcome, i) =>
    outcome === "open" ? row(i) : outcome === "urgent miss" ? row(i, "none", { urgent: true }) : outcome === "urgent taken" ? row(i, "taken", { urgent: true }) : row(i, outcome));

  it("goes down one step for every 3 in a row not taken, and never under fewer", () => {
    expect(levelNow("more", [])).toBe("more");
    expect(levelNow("more", rows("none", "declined"))).toBe("more");
    expect(levelNow("more", rows("none", "declined", "none"))).toBe("normal");
    expect(levelNow("more", rows("none", "none", "none", "none", "none"))).toBe("normal");
    expect(levelNow("more", rows("none", "none", "none", "none", "none", "none"))).toBe("fewer");
    expect(levelNow("normal", rows("none", "none", "none"))).toBe("fewer");
    expect(levelNow("normal", Array.from({ length: 12 }, (_, i) => row(i, "none")))).toBe("fewer");
    expect(levelNow("fewer", rows("none", "none", "none"))).toBe("fewer");
    expect(levelNow("off", rows("none", "none", "none"))).toBe("off");
  });

  it("comes back with the next one taken, an urgent one too", () => {
    expect(levelNow("more", rows("none", "none", "none", "taken"))).toBe("more");
    expect(levelNow("more", rows("none", "none", "none", "urgent taken"))).toBe("more");
    expect(levelNow("more", rows("taken", "none", "none", "none"))).toBe("normal");
  });

  it("looks past open and urgent ones in a run of misses", () => {
    expect(levelNow("more", rows("urgent miss", "urgent miss", "urgent miss"))).toBe("more");
    expect(levelNow("more", rows("none", "none", "open"))).toBe("more");
    expect(levelNow("more", rows("none", "urgent miss", "none", "open", "none"))).toBe("normal");
  });
});

describe("stopping", () => {
  const old = noon - 14 * DAY;
  const stops = (rows: SuggestionRow[], now: number, restartedAt?: number) => shouldStop(state({ rows, ...(restartedAt === undefined ? {} : { restartedAt }) }), now);

  it("comes 14 days after the first of two or more with no answer", () => {
    expect(stops([row(old, "none"), row(noon - DAY, "none")], noon)).toBe(true);
    expect(stops([row(old, "none"), row(noon - HOUR)], noon)).toBe(true);
    expect(stops([row(old + 1, "none"), row(noon - DAY, "none")], noon)).toBe(false);
    expect(stops([row(old, "none")], noon)).toBe(false);
    expect(stops([], noon)).toBe(false);
  });

  it("starts counting again at an answer, whichever it was", () => {
    for (const answer of [row(noon - DAY, "declined"), row(noon - DAY, "taken"), row(noon - DAY, "taken", { urgent: true })]) {
      expect(stops([row(old - 1, "none"), row(old, "none"), answer], noon)).toBe(false);
    }
    expect(stops([row(old - DAY, "declined"), row(old, "none"), row(noon - DAY, "none")], noon)).toBe(true);
  });

  it("counts a late answer to an old one from when it came", () => {
    expect(stops([row(old - DAY, "taken", { settledAt: noon - HOUR }), row(old, "none"), row(noon - DAY, "none")], noon)).toBe(false);
  });

  it("gives a restart a fresh 14 days", () => {
    const before = [row(old, "none"), row(noon - DAY, "none"), row(noon - HOUR)];
    expect(stops(before, noon)).toBe(true);
    expect(stops(before, noon + MINUTE, noon)).toBe(false);
    expect(stops(before, noon + 40 * DAY, noon)).toBe(false);
    const after = [...before, row(noon + HOUR, "none"), row(noon + DAY, "none")];
    expect(stops(after, noon + 14 * DAY, noon)).toBe(false);
    expect(stops(after, noon + 14 * DAY + HOUR, noon)).toBe(true);
  });
});

describe("settling", () => {
  const settled = (rows: SuggestionRow[], wrote: boolean) => settle(state({ rows }), noon, () => wrote).rows;

  it("is taken when the person wrote there, and no answer after a day", () => {
    const [recent, dayOld] = [row(noon - 5 * HOUR), row(noon - DAY)];
    expect(settled([recent], true)).toEqual([{ ...recent, outcome: "taken", settledAt: noon }]);
    expect(settled([recent], false)).toEqual([recent]);
    expect(settled([row(noon - DAY + 1)], false)[0]!.outcome).toBeUndefined();
    expect(settled([dayOld], false)).toEqual([{ ...dayOld, outcome: "none", settledAt: noon }]);
  });

  it("leaves an answer as it was", () => {
    const answered = [row(noon - 2 * DAY, "declined"), row(noon - 3 * DAY, "none")];
    expect(settled(answered, true)).toEqual(answered);
  });

  it("drops a row from a clock that was wrong, more than 30 days ahead", () => {
    const next = settle(state({ rows: [row(noon + 30 * DAY), row(noon + 30 * DAY + 1)] }), noon, () => false);
    expect(next.rows.map((one) => one.at)).toEqual([noon + 30 * DAY]);
  });

  it("forgets what is over: rows after 30 days, dated items once due or too far off", () => {
    const next = settle(state({
      rows: [row(noon - 30 * DAY - 1, "taken"), row(noon - 30 * DAY, "taken")],
      dated: [dated(noon), dated(noon + 1), dated(noon + 30 * DAY), dated(noon + 30 * DAY + 1)],
    }), noon, () => false);
    expect(next.rows.map((one) => one.at)).toEqual([noon - 30 * DAY]);
    expect(next.dated.map((one) => one.dueAt)).toEqual([noon + 1, noon + 30 * DAY]);
  });
});

describe("when something is due", () => {
  it("is the person's local time, 17:00 for a day alone", () => {
    expect(dueAtOf("2026-12-28T15:00", zone)).toBe(at("2026-12-28T15:00"));
    expect(dueAtOf("2026-12-28", zone)).toBe(at("2026-12-28T17:00"));
    expect(dueAtOf("2026-12-28T15:00", undefined)).toBe(Date.parse("2026-12-28T15:00Z"));
    expect(dueAtOf("2026-12-28T15:00", "Nowhere/Land")).toBe(Date.parse("2026-12-28T15:00Z"));
  });

  it("is right on the days the clocks change", () => {
    expect(dueAtOf("2027-03-28T01:59", zone)).toBe(Date.parse("2027-03-28T01:59+01:00"));
    for (const skipped of ["02:00", "02:30", "02:59", "03:00"]) expect(dueAtOf(`2027-03-28T${skipped}`, zone), skipped).toBe(Date.parse("2027-03-28T03:00+02:00"));
    expect(dueAtOf("2027-03-28", zone)).toBe(Date.parse("2027-03-28T17:00+02:00"));
    expect(dueAtOf("2026-10-25T02:30", zone)).toBe(Date.parse("2026-10-25T02:30+02:00"));
    expect(dueAtOf("2026-10-25T03:00", zone)).toBe(Date.parse("2026-10-25T03:00+01:00"));
    expect(dueAtOf("2027-03-14T02:30", "America/New_York")).toBe(Date.parse("2027-03-14T03:00-04:00"));
  });

  it.each(["", "tomorrow", "2026-02-30", "2026-12-28T24:00", "2026-12-28T15:60", "2026-12-28T15", "2026-12-28T15:00Z", "2026-12-28 15:00", "0026-12-28", "1969-12-28", "2099-12-28"])("is nothing for %j", (due) => {
    expect(dueAtOf(due, zone)).toBeNull();
  });
});

describe("an alert", () => {
  const alert = (due: string, now: string) => alertAt(at(due), at(now), zone);

  it("comes 3 hours before, or at once when it is closer", () => {
    expect(alert("2026-12-28T15:00", "2026-12-28T09:00")).toBe(at("2026-12-28T12:00"));
    expect(alert("2026-12-28T15:00", "2026-12-28T14:00")).toBe(at("2026-12-28T14:00"));
    expect(alertAt(dueAtOf("2026-12-28", zone)!, at("2026-12-28T09:00"), zone)).toBe(at("2026-12-28T14:00"));
  });

  it("keeps to the hours: 9:00 that day, or 20:00 the evening before", () => {
    expect(alert("2026-12-28T11:00", "2026-12-27T12:00")).toBe(at("2026-12-28T09:00"));
    expect(alert("2026-12-28T10:00", "2026-12-27T12:00")).toBe(at("2026-12-28T09:00"));
    expect(alert("2026-12-28T09:59", "2026-12-27T12:00")).toBe(at("2026-12-27T20:00"));
    expect(alert("2026-12-28T08:00", "2026-12-27T12:00")).toBe(at("2026-12-27T20:00"));
    expect(alert("2026-12-28T00:30", "2026-12-27T12:00")).toBe(at("2026-12-27T20:00"));
    expect(alert("2027-01-01T08:00", "2026-12-28T12:00")).toBe(at("2026-12-31T20:00"));
    expect(alert("2026-12-28T23:59", "2026-12-28T12:00")).toBe(at("2026-12-28T20:59"));
  });

  it("waits for 9:00 when its time went by in the night, and is dropped when that is too late", () => {
    expect(alert("2026-12-28T09:30", "2026-12-27T21:30")).toBe(at("2026-12-28T09:00"));
    expect(alert("2026-12-28T09:30", "2026-12-28T07:00")).toBe(at("2026-12-28T09:00"));
    expect(alert("2026-12-28T08:00", "2026-12-27T20:59")).toBe(at("2026-12-27T20:59"));
    expect(alert("2026-12-28T08:00", "2026-12-27T21:30")).toBeNull();
    expect(alert("2026-12-28T09:00", "2026-12-27T21:30")).toBeNull();
    expect(alert("2026-12-28T15:00", "2026-12-28T15:00")).toBeNull();
    expect(alert("2026-12-28T15:00", "2026-12-28T16:00")).toBeNull();
  });

  it("keeps to the wall clock on the day the clocks change", () => {
    expect(alertAt(Date.parse("2027-03-28T15:00+02:00"), Date.parse("2027-03-27T12:00+01:00"), zone)).toBe(Date.parse("2027-03-28T12:00+02:00"));
    expect(alertAt(Date.parse("2027-03-28T11:00+02:00"), Date.parse("2027-03-27T12:00+01:00"), zone)).toBe(Date.parse("2027-03-28T09:00+02:00"));
    expect(alertAt(Date.parse("2027-03-28T08:00+02:00"), Date.parse("2027-03-27T12:00+01:00"), zone)).toBe(Date.parse("2027-03-27T20:00+01:00"));
  });
});

describe("the next wake", () => {
  const wake = (more: Partial<LookInput> = {}) => {
    const { anyBusy: _anyBusy, ...rest } = input(more);
    return nextWakeAt(rest);
  };
  const [two, now] = [at("2026-12-28T14:00"), at("2026-12-28T14:05")];

  it("is 45 minutes after the person's last words, or 9:00 when that is outside the hours", () => {
    expect(wake({ now, lastPersonAt: two })).toBe(at("2026-12-28T14:45"));
    expect(wake({ now: at("2026-12-28T20:41"), lastPersonAt: at("2026-12-28T20:40") })).toBe(at("2026-12-29T09:00"));
    expect(wake({ now: at("2026-12-28T06:00"), lastPersonAt: at("2026-12-28T05:50") })).toBe(at("2026-12-28T09:00"));
    expect(wake({ now, lastPersonAt: at("2026-12-28T10:00") })).toBe(now);
    expect(wake({ now, lastPersonAt: undefined })).toBe(now);
  });

  it("is nothing with no news, or no look wanted", () => {
    expect(wake({ news: [] })).toBeNull();
    expect(wake({ chosen: "off", state: state({ dated: [dated(noon + 5 * HOUR)] }) })).toBeNull();
    expect(wake({ state: state({ stoppedAt: 1, dated: [dated(noon + 5 * HOUR)] }) })).toBeNull();
  });

  it("comes once a day: after today's, the first one from tomorrow on", () => {
    const after = (items: string[], more: Partial<LookInput> = {}) =>
      wake({ now, lastPersonAt: two, state: state({ wokeOn: "2026-12-28", dated: items.map((due) => dated(at(due))) }), ...more });
    expect(wake({ now, lastPersonAt: two, state: state({ wokeOn: "2026-12-27" }) })).toBe(at("2026-12-28T14:45"));
    expect(after([])).toBe(at("2026-12-29T09:00"));
    expect(after([], { news: [] })).toBeNull();
    expect(after(["2026-12-29T15:00"], { news: [] })).toBe(at("2026-12-29T12:00"));
    expect(after(["2026-12-29T15:00"])).toBe(at("2026-12-29T12:00"));
    expect(after(["2026-12-30T15:00"])).toBe(at("2026-12-29T09:00"));
    expect(after(["2026-12-30T15:00"], { news: [] })).toBe(at("2026-12-30T12:00"));
  });

  it("never comes too late for a dated item that only today's wake could have reached", () => {
    const after = (due: string) => wake({ now, news: [], state: state({ wokeOn: "2026-12-28", dated: [dated(at(due))] }) });
    expect(after("2026-12-28T19:00")).toBeNull();
    expect(after("2026-12-29T08:00")).toBeNull();
    expect(after("2026-12-29T09:00")).toBeNull();
    expect(after("2026-12-29T09:30")).toBe(at("2026-12-29T09:00"));
  });

  it("waits for tomorrow once today's looks are used up", () => {
    expect(wake({ now, lastPersonAt: two, state: state({ looks: { day: "2026-12-28", count: 4 } }) })).toBe(at("2026-12-29T09:00"));
  });

  it("goes to a dated item that alerts the same day, even with no news", () => {
    const wakeWith = (due: string, more: Partial<LookInput> = {}) =>
      wake({ now: at("2026-12-28T11:00"), lastPersonAt: two, state: state({ dated: [dated(at("2026-12-30T15:00")), dated(at(due))] }), ...more });
    expect(wakeWith("2026-12-28T15:00")).toBe(at("2026-12-28T12:00"));
    expect(wakeWith("2026-12-28T19:00")).toBe(at("2026-12-28T16:00"));
    expect(wakeWith("2026-12-29T15:00")).toBe(at("2026-12-28T14:45"));
    expect(wakeWith("2026-12-29T15:00", { news: [] })).toBe(at("2026-12-29T12:00"));
    expect(wakeWith("2026-12-28T10:00", { news: [] })).toBe(at("2026-12-30T12:00"));
  });

  it("is a time a look then runs at, and never in the past", () => {
    for (let hours = 0; hours < 48; hours += 1) {
      for (const quiet of [0, 30, 90, 1_500]) {
        const from = at("2027-03-27T00:10") + hours * HOUR;
        const asked = input({ now: from, lastPersonAt: from - quiet * MINUTE, state: state({ looks: { day: "2027-03-27", count: 4 } }) });
        const next = nextWakeAt(asked)!;
        expect(next).toBeGreaterThanOrEqual(from);
        expect(lookNow({ ...asked, now: next })).toEqual(full);
      }
    }
  });
});
