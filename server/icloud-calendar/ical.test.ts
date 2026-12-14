import { describe, expect, it } from "vitest";

import { parseEvents } from "./ical.ts";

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
