import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { MeetingNow } from "@/lib/meeting-seats";
import type { Bot } from "@/state/store";
import { MeetingSeats } from "./MeetingSeats";

const bot = (id: string, name: string): Bot => ({
  id, threadId: `${id}-thread`, name, title: "", description: "", color: "green", voice: "v",
  notifications: true, unread: false, messages: [], modelSelection: { instanceId: "codex", model: "m" },
});
const members = [bot("maya", "Maya"), bot("theo", "Theo"), bot("ravi", "Ravi")];
const quiet: MeetingNow = { speakingId: null, askingId: null, workingId: null, queuedIds: [] };
const seats = (now: MeetingNow, people = members) => renderToStaticMarkup(createElement(MeetingSeats, { members: people, now }));
const seatOf = (html: string, name: string) => html.split("<li data-seat=").find((part) => part.includes(`title="${name}"`)) ?? "";

describe("the people in a room meeting", () => {
  it("lists every member, in the room's order, with nothing under a name at rest", () => {
    const html = seats(quiet);
    expect(html).toContain('aria-label="In this meeting"');
    expect([...html.matchAll(/data-seat="(\w+)"/g)].map((match) => match[1])).toEqual(["present", "present", "present"]);
    expect(html.indexOf('title="Maya"')).toBeLessThan(html.indexOf('title="Theo"'));
    expect(html.indexOf('title="Theo"')).toBeLessThan(html.indexOf('title="Ravi"'));
    expect(html).not.toMatch(/Speaking|Working|Next|Asked you/);
  });

  it("says who is speaking, who the room waits on, who is next and who asked the person something", () => {
    const html = seats({ speakingId: "maya", askingId: null, workingId: "theo", queuedIds: ["ravi"] });
    expect(seatOf(html, "Maya").startsWith('"speaking"')).toBe(true);
    expect(seatOf(html, "Maya")).toContain("Speaking");
    expect(seatOf(html, "Maya")).toContain("bg-raised");
    expect(seatOf(html, "Theo")).toContain("Working");
    expect(seatOf(html, "Theo")).not.toContain("bg-raised");
    expect(seatOf(html, "Ravi")).toContain("Next");
    expect(seatOf(seats({ ...quiet, askingId: "ravi", workingId: "ravi" }), "Ravi")).toContain("Asked you");
  });

  it("keeps a long name on one line with the whole name reachable", () => {
    const long = "Bartholomew the Extraordinarily Thorough Researcher";
    const html = seats(quiet, [bot("long", long), members[0]!]);
    expect(html).toContain(`title="${long}"`);
    expect(seatOf(html, long)).toContain("truncate");
  });

  it("is left out of a call with one bot, which the bar already names", () => {
    expect(seats(quiet, [members[0]!])).toBe("");
  });

  it("dims a member who is away and says who has something for the person", () => {
    const html = seats({ ...quiet, awayIds: ["ravi"], hasSomethingIds: ["theo"] });
    expect(seatOf(html, "Ravi")).toContain("opacity-50");
    expect(seatOf(html, "Ravi")).toContain("Not in this meeting");
    expect(seatOf(html, "Theo")).toContain("Has something for you");
  });

  it("keeps a large room to two rows that scroll sideways", () => {
    const many = Array.from({ length: 9 }, (_, at) => bot(`b${at}`, `Bot ${at}`));
    const html = seats(quiet, many);
    expect(html).toContain("grid-rows-2");
    expect(html).toContain("overflow-x-auto");
    expect(html).toContain("grid-template-columns:repeat(5, 6rem)");
    expect(seats(quiet)).not.toContain("grid-rows-2");
  });
});
