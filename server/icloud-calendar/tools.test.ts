import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createICloudCalendarService } from "./service.ts";
import { close, fakeServer, found, icloud, LOGIN, local, storing } from "./testing/fake-caldav.ts";
import { ICLOUD_CALENDAR_READ_TOOL_NAMES } from "../../shared/icloud-calendar.ts";
import { callICloudCalendarTool, iCloudCalendarToolCallProblem, ICLOUD_CALENDAR_TOOLS, startInstant } from "./tools.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const event = (uid: string, start: string) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${uid}`, `DTSTART${start}`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
const resource = (uid: string, start: string) => found(`/1234/calendars/home/${uid}.ics`, `<cal:calendar-data>${event(uid, start)}</cal:calendar-data>`);

async function connected(events = "") {
  const fake = await fakeServer(icloud(() => fake.origin, events));
  const dir = mkdtempSync(join(tmpdir(), "icloud-calendar-tools-"));
  dirs.push(dir);
  const service = createICloudCalendarService({ dataDir: dir, caldav: local(fake.origin) });
  await service.connect(LOGIN);
  return { ...fake, service };
}

const parsed = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe("iCloud Calendar tools", () => {
  it("advertises two reads and two writes, and checks calls against their schemas", () => {
    expect(ICLOUD_CALENDAR_TOOLS.map((entry) => [entry.name, entry.annotations.readOnlyHint, entry.annotations.destructiveHint])).toEqual([
      ["ICLOUDCALENDAR_LIST_CALENDARS", true, false],
      ["ICLOUDCALENDAR_LIST_EVENTS", true, false],
      ["ICLOUDCALENDAR_CREATE_EVENT", false, false],
      ["ICLOUDCALENDAR_UPDATE_EVENT", false, true],
    ]);
    expect(ICLOUD_CALENDAR_TOOLS.filter((entry) => entry.annotations.readOnlyHint).map((entry) => entry.name), "the reads a driver lets run without asking").toEqual([...ICLOUD_CALENDAR_READ_TOOL_NAMES]);
    expect(iCloudCalendarToolCallProblem("ICLOUDCALENDAR_CREATE_EVENT", { calendar_id: "/1234/calendars/home/", start: "2026-12-15" })).toContain("do not match");
    expect(iCloudCalendarToolCallProblem("ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/" })).toBeNull();
    expect(iCloudCalendarToolCallProblem("ICLOUDCALENDAR_LIST_EVENTS", {})).toContain("do not match");
    expect(iCloudCalendarToolCallProblem("ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "x", extra: 1 })).toContain("do not match");
    expect(iCloudCalendarToolCallProblem("ICLOUDCALENDAR_DELETE_EVENT", {})).toContain("Unknown iCloud Calendar tool");
  });

  it("lists events earliest first in a week from time_min, with the rest counted past the limit", async () => {
    const { server, seen, service } = await connected(resource("late", ":20261216T090000Z") + resource("early", ";VALUE=DATE:20261215") + resource("mid", ":20261215T120000Z"));
    try {
      const result = await callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/", time_min: "2026-12-14", limit: 2 });
      expect(result.isError).toBeUndefined();
      expect(parsed(result)).toEqual({
        time_min: "2026-12-14T00:00:00.000Z",
        time_max: "2026-12-21T00:00:00.000Z",
        events: [
          { uid: "early", title: "early", start: { date: "2026-12-15" } },
          { uid: "mid", title: "mid", start: { dateTime: "2026-12-15T12:00:00Z" } },
        ],
        more: 1,
      });
      expect(seen.at(-1)!.body).toContain('start="20261214T000000Z" end="20261221T000000Z"');
    } finally {
      await close(server);
    }
  });

  it("sorts by the real start time, a local time in its own zone included, before cutting at the limit", async () => {
    const { server, service } = await connected(
      resource("late", ":20261215T120000Z") + resource("berlin", ";TZID=Europe/Berlin:20261215T123000") +
      resource("utc", ":20261215T113000Z") + resource("tied", ";TZID=Asia/Kolkata:20261215T170000"),
    );
    try {
      const result = await callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/", time_min: "2026-12-14", limit: 2 });
      expect(parsed(result)).toMatchObject({
        events: [
          { uid: "berlin", start: { dateTime: "2026-12-15T12:30:00", timeZone: "Europe/Berlin" } },
          { uid: "utc", start: { dateTime: "2026-12-15T11:30:00Z" } },
        ],
        more: 2,
      });
    } finally {
      await close(server);
    }
  });

  it("reads a local time across a clock change as the instant it really is", () => {
    const newYork = (dateTime: string) => new Date(startInstant({ dateTime, timeZone: "America/New_York" })).toISOString();
    expect(newYork("2026-03-07T03:30:00")).toBe("2026-03-07T08:30:00.000Z");
    expect(newYork("2026-03-08T03:30:00")).toBe("2026-03-08T07:30:00.000Z");
    // 02:30 doesn't exist that day: the offset from before the change, as RFC 5545 says.
    expect(newYork("2026-03-08T02:30:00")).toBe("2026-03-08T07:30:00.000Z");
    // 01:30 happens twice: the first one.
    expect(newYork("2026-11-01T01:30:00")).toBe("2026-11-01T05:30:00.000Z");
    // East of UTC too: 02:30 happens twice in Berlin, first in summer time.
    const berlin = (dateTime: string) => new Date(startInstant({ dateTime, timeZone: "Europe/Berlin" })).toISOString();
    expect(berlin("2026-10-25T02:30:00")).toBe("2026-10-25T00:30:00.000Z");
    expect(berlin("2026-03-29T02:30:00")).toBe("2026-03-29T01:30:00.000Z");
    // A year below 100 stays that year (Berlin then ran on local mean time, 00:53:28 ahead of UTC).
    expect(berlin("0099-12-14T09:00:00")).toBe("0099-12-14T08:06:32.000Z");
  });

  it("refuses a date that doesn't exist instead of moving it to the next month", async () => {
    const { server, service, seen } = await connected();
    try {
      const before = seen.length;
      for (const time_min of ["2026-02-30", "2026-02-30T10:00:00Z", "2026-13-01"]) {
        const result = await callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/", time_min });
        expect(result.isError).toBe(true);
      }
      expect(seen.length).toBe(before);
      for (const time_min of ["0001-01-01", "0099-12-14T09:00:00+05:30"]) {
        const result = await callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/", time_min });
        expect(result.isError).toBeUndefined();
      }
    } finally {
      await close(server);
    }
  });

  it("answers a bad range or a refused sign-in as a tool error without asking iCloud for events", async () => {
    const { server, seen, service } = await connected();
    try {
      const asked = seen.length;
      const call = (args: Record<string, unknown>) => callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/", ...args });
      expect((await call({ time_min: "2026-12-14T10:00:00Z", time_max: "2026-12-14T09:00:00Z" })).isError).toBe(true);
      expect((await call({ time_min: "2026-01-01", time_max: "2027-06-01" })).content[0]!.text).toContain("at most 366 days");
      expect((await call({ time_min: "2026-13-45" })).isError).toBe(true);
      expect((await call({ time_min: "2026-12-14T09:00:00" })).content[0]!.text).toContain("ISO 8601 time");
      expect(seen.length).toBe(asked);
      service.store.put({ ...service.store.get()!, password: "revoked" });
      const refused = await callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_CALENDARS", {});
      expect(refused).toMatchObject({ isError: true });
      expect(refused.content[0]!.text).toContain("app-specific password");
    } finally {
      await close(server);
    }
  });
});

describe("iCloud Calendar write tools", () => {
  const NOW = new Date("2026-12-14T03:00:00Z");

  async function writable() {
    const fake = storing(() => server.origin);
    const server = await fakeServer(fake.answer);
    const dir = mkdtempSync(join(tmpdir(), "icloud-calendar-tools-"));
    dirs.push(dir);
    const service = createICloudCalendarService({ dataDir: dir, caldav: local(server.origin) });
    await service.connect(LOGIN);
    return { ...server, service };
  }

  it("adds an event with a sensible end: the next day for an all-day one, an hour for a timed one", async () => {
    const { server, service } = await writable();
    try {
      const allDay = parsed(await callICloudCalendarTool(service, "ICLOUDCALENDAR_CREATE_EVENT", { calendar_id: "/1234/calendars/home/", title: "Holiday", start: "2026-12-24" }, undefined, NOW));
      expect(allDay.created).toMatchObject({ title: "Holiday", start: { date: "2026-12-24" }, end: { date: "2026-12-25" } });
      const timed = parsed(await callICloudCalendarTool(service, "ICLOUDCALENDAR_CREATE_EVENT", { calendar_id: "/1234/calendars/home/", title: "Call", start: "2026-12-15T09:00:00+05:30", location: "Phone" }, undefined, NOW));
      expect(timed.created).toMatchObject({ title: "Call", start: { dateTime: "2026-12-15T03:30:00Z" }, end: { dateTime: "2026-12-15T04:30:00Z" }, location: "Phone" });
      const listed = parsed(await callICloudCalendarTool(service, "ICLOUDCALENDAR_LIST_EVENTS", { calendar_id: "/1234/calendars/home/" }, undefined, NOW));
      expect((listed.events as { title: string }[]).map((event) => event.title).sort()).toEqual(["Call", "Holiday"]);
    } finally {
      await close(server);
    }
  });

  it("refuses times it can't write exactly, before asking iCloud", async () => {
    const { server, service, seen } = await writable();
    try {
      const before = seen.length;
      const create = (args: Record<string, unknown>) => callICloudCalendarTool(service, "ICLOUDCALENDAR_CREATE_EVENT", { calendar_id: "/1234/calendars/home/", title: "x", ...args }, undefined, NOW);
      expect((await create({ start: "2026-12-15T09:00:00" })).content[0]!.text).toContain("with its offset");
      expect((await create({ start: "2026-12-15", end: "2026-12-15T10:00:00Z" })).content[0]!.text).toContain("both be dates");
      expect((await create({ start: "2026-12-15", end: "2026-12-15" })).content[0]!.text).toContain("end must be after start");
      expect((await create({ start: "2026-12-15T09:00:00Z", end: "2026-12-15T09:00:00.900Z" })).content[0]!.text).toContain("end must be after start");
      expect((await create({ start: "2026-02-30" })).isError).toBe(true);
      const update = (args: Record<string, unknown>) => callICloudCalendarTool(service, "ICLOUDCALENDAR_UPDATE_EVENT", { calendar_id: "/1234/calendars/home/", uid: "E1", ...args }, undefined, NOW);
      expect((await update({ start: "2026-12-15T09:00:00Z" })).content[0]!.text).toContain("both start and end");
      expect((await update({})).content[0]!.text).toContain("at least one");
      expect(seen.length).toBe(before);
    } finally {
      await close(server);
    }
  });

  it("changes an event and says so plainly when it is gone", async () => {
    const { server, service } = await writable();
    try {
      const { created } = parsed(await callICloudCalendarTool(service, "ICLOUDCALENDAR_CREATE_EVENT", { calendar_id: "/1234/calendars/home/", title: "Call", start: "2026-12-15T09:00:00Z", notes: "agenda" }, undefined, NOW)) as { created: { uid: string } };
      const moved = parsed(await callICloudCalendarTool(service, "ICLOUDCALENDAR_UPDATE_EVENT", { calendar_id: "/1234/calendars/home/", uid: created.uid, start: "2026-12-16T09:00:00Z", end: "2026-12-16T09:30:00Z", notes: "" }, undefined, NOW));
      expect(moved.updated).toMatchObject({ uid: created.uid, title: "Call", start: { dateTime: "2026-12-16T09:00:00Z" }, end: { dateTime: "2026-12-16T09:30:00Z" } });
      expect((moved.updated as { description?: string }).description).toBeUndefined();
      const gone = await callICloudCalendarTool(service, "ICLOUDCALENDAR_UPDATE_EVENT", { calendar_id: "/1234/calendars/home/", uid: "GONE", title: "x" }, undefined, NOW);
      expect([gone.isError, gone.content[0]!.text]).toEqual([true, expect.stringContaining("no event with uid GONE")]);
    } finally {
      await close(server);
    }
  });
});
