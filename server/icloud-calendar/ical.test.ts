import { describe, expect, it } from "vitest";

import { editEvent, parseEvents, writeEvent } from "./ical.ts";

const calendar = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");

describe("parseEvents", () => {
  it("reads a timed event with its time zone, place and folded, escaped text", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:standup-1",
      "SUMMARY:Stand-up\\, team A",
      "DTSTART;TZID=Europe/Berlin:20261214T093000",
      "DTEND;TZID=Europe/Berlin:20261214T094500",
      "LOCATION:Room 2\\; floor 3",
      "DESCRIPTION:Line one\\nline",
      "  two",
      "BEGIN:VALARM",
      "DESCRIPTION:Reminder",
      "TRIGGER:-PT10M",
      "END:VALARM",
      "STATUS:CONFIRMED",
      "END:VEVENT",
    );
    expect(parseEvents(text)).toEqual([
      {
        uid: "standup-1",
        title: "Stand-up, team A",
        start: { dateTime: "2026-12-14T09:30:00", timeZone: "Europe/Berlin" },
        end: { dateTime: "2026-12-14T09:45:00", timeZone: "Europe/Berlin" },
        location: "Room 2; floor 3",
        description: "Line one\nline two",
        status: "CONFIRMED",
      },
    ]);
  });

  it("gives an all-day event its dates, a UTC time its Z, and a repeat its rule", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:holiday",
      "SUMMARY:Holiday",
      "DTSTART;VALUE=DATE:20261224",
      "DTEND;VALUE=DATE:20261227",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:gym",
      "SUMMARY:Gym",
      "DTSTART:20261215T060000Z",
      "DURATION:PT1H",
      "RRULE:FREQ=WEEKLY;BYDAY=TU,TH",
      "END:VEVENT",
    );
    expect(parseEvents(text)).toEqual([
      { uid: "holiday", title: "Holiday", start: { date: "2026-12-24" }, end: { date: "2026-12-27" } },
      { uid: "gym", title: "Gym", start: { dateTime: "2026-12-15T06:00:00Z" }, duration: "PT1H", repeats: "FREQ=WEEKLY;BYDAY=TU,TH" },
    ]);
  });

  it("keeps every repeat a series skips and adds, with its time zone", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:standup",
      "SUMMARY:Standup",
      "DTSTART;TZID=Asia/Kolkata:20261214T093000",
      "RRULE:FREQ=DAILY",
      "EXDATE;TZID=Asia/Kolkata:20261215T093000,20261216T093000",
      "EXDATE;TZID=Asia/Kolkata:20261218T093000",
      "RDATE;VALUE=DATE:20261220",
      "END:VEVENT",
    );
    expect(parseEvents(text)).toEqual([{
      uid: "standup",
      title: "Standup",
      start: { dateTime: "2026-12-14T09:30:00", timeZone: "Asia/Kolkata" },
      repeats: "FREQ=DAILY",
      skips: ["2026-12-15T09:30:00", "2026-12-16T09:30:00", "2026-12-18T09:30:00"].map((dateTime) => ({ dateTime, timeZone: "Asia/Kolkata" })),
      adds: [{ date: "2026-12-20" }],
    }]);
  });

  it("keeps an added period's end or length", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:review",
      "DTSTART:20261214T090000Z",
      "RRULE:FREQ=WEEKLY",
      "RDATE;VALUE=PERIOD:20261220T090000Z/20261220T100000Z,20261221T090000Z/PT30M",
      "END:VEVENT",
    );
    expect(parseEvents(text)[0]!.adds).toEqual([
      { dateTime: "2026-12-20T09:00:00Z", end: { dateTime: "2026-12-20T10:00:00Z" } },
      { dateTime: "2026-12-21T09:00:00Z", duration: "PT30M" },
    ]);
  });

  it("says which repeat a changed one replaces, and reads a quoted parameter with a colon in it", () => {
    const text = calendar(
      "BEGIN:VEVENT",
      "UID:gym",
      'DTSTART;TZID="America/New_York":20261217T070000',
      "RECURRENCE-ID;TZID=America/New_York:20261217T060000",
      'ATTENDEE;CN="Sam: coach":mailto:coach@example.com',
      "SUMMARY:Gym (late)",
      "END:VEVENT",
    );
    expect(parseEvents(text)).toEqual([
      {
        uid: "gym",
        title: "Gym (late)",
        start: { dateTime: "2026-12-17T07:00:00", timeZone: "America/New_York" },
        replaces: { dateTime: "2026-12-17T06:00:00", timeZone: "America/New_York" },
      },
    ]);
  });

  it("skips an event with no UID or no readable start, and reads none from text that isn't a calendar", () => {
    const text = calendar("BEGIN:VEVENT", "SUMMARY:No id", "DTSTART:20261214T090000Z", "END:VEVENT", "BEGIN:VEVENT", "UID:x", "DTSTART:tomorrow", "END:VEVENT");
    expect(parseEvents(text)).toEqual([]);
    expect(parseEvents("<html>Not found</html>")).toEqual([]);
  });
});

const lines = (text: string) => text.split("\r\n");

describe("writing events", () => {
  const NOW = new Date("2026-12-14T03:00:00Z");

  it("writes a new event that reads back as given, its times in UTC and its text escaped", () => {
    const notes = `Bring the forms; ask about the bill, and the x-ray\\scan.\nSecond line ${"é".repeat(60)}`;
    const text = writeEvent("NEW-1", { title: "Dentist, Dr. Rao", start: { instant: new Date("2026-12-15T15:30:00+05:30") }, end: { instant: new Date("2026-12-15T16:00:00+05:30") }, location: "Clinic; 2nd floor", notes }, NOW);
    expect(text.endsWith("\r\n")).toBe(true);
    expect(lines(text).every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
    expect(lines(text)).toEqual(expect.arrayContaining(["BEGIN:VCALENDAR", "VERSION:2.0", "UID:NEW-1", "DTSTAMP:20261214T030000Z", "DTSTART:20261215T100000Z", "DTEND:20261215T103000Z", "SUMMARY:Dentist\\, Dr. Rao", "SEQUENCE:0"]));
    expect(parseEvents(text)).toEqual([{ uid: "NEW-1", title: "Dentist, Dr. Rao", start: { dateTime: "2026-12-15T10:00:00Z" }, end: { dateTime: "2026-12-15T10:30:00Z" }, location: "Clinic; 2nd floor", description: notes }]);
  });

  it("writes an all-day event as dates", () => {
    const text = writeEvent("NEW-2", { title: "Holiday", start: { date: "2026-12-24" }, end: { date: "2026-12-26" } }, NOW);
    expect(lines(text)).toEqual(expect.arrayContaining(["DTSTART;VALUE=DATE:20261224", "DTEND;VALUE=DATE:20261226"]));
    expect(parseEvents(text)).toEqual([{ uid: "NEW-2", title: "Holiday", start: { date: "2026-12-24" }, end: { date: "2026-12-26" } }]);
  });
});

describe("changing events", () => {
  const NOW = new Date("2026-12-14T03:00:00Z");
  const stored = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//macOS 15//EN",
    "BEGIN:VTIMEZONE", "TZID:Asia/Kolkata", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0530", "TZOFFSETTO:+0530", "END:STANDARD", "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:E1", "DTSTAMP:20261201T000000Z", "SEQUENCE:2", "DTSTART;TZID=Asia/Kolkata:20261215T100000", "DURATION:PT1H", "SUMMARY:Standup", "LOCATION:Room 4",
    "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC", "DESCRIPTION:A long note that iCloud folded somewhere in the middle of", " a word",
    "BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "END:VALARM", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");

  it("changes only what was asked, keeps every other line and the alarm, and bumps the sequence", () => {
    const edited = editEvent(stored, "E1", { title: "Daily standup", location: "" }, NOW);
    if (!("text" in edited)) throw new Error(edited.problem);
    const out = lines(edited.text);
    expect(out).toEqual(expect.arrayContaining(["SUMMARY:Daily standup", "SEQUENCE:3", "DTSTAMP:20261214T030000Z", "DTSTART;TZID=Asia/Kolkata:20261215T100000", "DURATION:PT1H", "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC", "TZID:Asia/Kolkata", "TRIGGER:-PT15M", "DESCRIPTION:Reminder"]));
    expect(out.filter((line) => /^(?:SUMMARY|LOCATION|SEQUENCE|DTSTAMP):/u.test(line))).toEqual(["DTSTAMP:20261214T030000Z", "SEQUENCE:3", "SUMMARY:Daily standup"]);
    expect(parseEvents(edited.text)[0]).toMatchObject({ uid: "E1", title: "Daily standup", description: "A long note that iCloud folded somewhere in the middle ofa word" });
    expect(parseEvents(edited.text)[0]!.location).toBeUndefined();
  });

  it("moves an event: a new start and end replace its start and its duration", () => {
    const edited = editEvent(stored, "E1", { start: { instant: new Date("2026-12-16T04:30:00Z") }, end: { instant: new Date("2026-12-16T05:00:00Z") } }, NOW);
    if (!("text" in edited)) throw new Error(edited.problem);
    expect(parseEvents(edited.text)[0]).toMatchObject({ start: { dateTime: "2026-12-16T04:30:00Z" }, end: { dateTime: "2026-12-16T05:00:00Z" } });
    expect(edited.text).not.toContain("DURATION:");
  });

  it("changes the text of a repeating series, never its times, and leaves its changed repeats alone", () => {
    const series = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:R1", "DTSTART:20261215T040000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Gym", "END:VEVENT", "BEGIN:VEVENT", "UID:R1", "RECURRENCE-ID:20261222T040000Z", "DTSTART:20261222T050000Z", "SUMMARY:Gym (late)", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    expect(editEvent(series, "R1", { start: { instant: new Date("2026-12-15T05:00:00Z") }, end: { instant: new Date("2026-12-15T06:00:00Z") } }, NOW)).toEqual({ problem: expect.stringContaining("repeats") });
    const renamed = editEvent(series, "R1", { title: "Swim" }, NOW);
    if (!("text" in renamed)) throw new Error(renamed.problem);
    expect(parseEvents(renamed.text).map((event) => event.title)).toEqual(["Swim", "Gym (late)"]);
    const invitedOnce = series.replace("SUMMARY:Gym (late)", "SUMMARY:Gym (late)\r\nATTENDEE:mailto:b@example.com");
    expect(editEvent(invitedOnce, "R1", { title: "Swim" }, NOW)).toEqual({ problem: expect.stringContaining("meeting with invitees") });
  });

  it("drops Apple's map pin and rich notes with the place and notes they copy, and leaves meetings with invitees alone", () => {
    const apple = stored.replace("LOCATION:Room 4", "LOCATION:Room 4\r\nX-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-TITLE=Room 4:geo:1,2\r\nX-ALT-DESC;FMTTYPE=text/html:<b>old</b>");
    const edited = editEvent(apple, "E1", { location: "Hall", notes: "new" }, NOW);
    if (!("text" in edited)) throw new Error(edited.problem);
    expect(edited.text).not.toMatch(/X-APPLE-STRUCTURED-LOCATION|X-ALT-DESC|Room 4/u);
    const meeting = stored.replace("SUMMARY:Standup", "SUMMARY:Standup\r\nORGANIZER:mailto:a@example.com\r\nATTENDEE:mailto:b@example.com");
    expect(editEvent(meeting, "E1", { title: "x" }, NOW)).toEqual({ problem: expect.stringContaining("meeting with invitees") });
  });

  it("says so when the event isn't there", () => {
    expect(editEvent(stored, "GONE", { title: "x" }, NOW)).toEqual({ problem: expect.stringContaining("no event with uid GONE") });
  });
});
