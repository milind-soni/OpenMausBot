import { describe, expect, it } from "vitest";

import { PHONE_TOOL_NAMES } from "../../shared/phone-apps.ts";
import { PHONE_TOOLS, phoneOkResult, phoneToolCallProblem } from "./tools.ts";

describe("phone tools", () => {
  it("lists one schema per tool name and validates arguments", () => {
    expect(PHONE_TOOLS.map((t) => t.name)).toEqual([...PHONE_TOOL_NAMES]);
    expect(phoneToolCallProblem("PHONE_CREATE_EVENT", { title: "Lunch", start: "2026-10-24T12:00:00+05:30", end: "2026-10-24T13:00:00+05:30" })).toBeNull();
    expect(phoneToolCallProblem("PHONE_CREATE_EVENT", { title: "Lunch" })).toMatch(/start/);
    expect(phoneToolCallProblem("PHONE_SEND_MESSAGE", { to: "Rahul", text: "x", extra: 1 })).toMatch(/extra/);
    expect(phoneToolCallProblem("PHONE_NOPE", {})).toMatch(/Unknown phone tool/);
  });

  it("validates alarm and shortcut arguments", () => {
    const ok = (name: string, args: object) => expect(phoneToolCallProblem(name, args)).toBeNull();
    const bad = (name: string, args: object) => expect(phoneToolCallProblem(name, args)).not.toBeNull();
    ok("PHONE_LIST_ALARMS", {});
    ok("PHONE_CREATE_ALARM", { time: "07:30" });
    ok("PHONE_CREATE_ALARM", { time: "08:00", date: "2028-02-29" });
    for (const date of ["2026-02-29", "2026-02-30", "2026-13-40", "2028-04-31"]) bad("PHONE_CREATE_ALARM", { time: "08:00", date });
    ok("PHONE_CREATE_ALARM", { time: "23:59", date: "2026-10-25", label: "Flight" });
    ok("PHONE_CREATE_ALARM", { time: "00:00", repeats: ["mon", "sun"] });
    for (const time of ["24:00", "7:30", "07:60", "07:30:00", ""]) bad("PHONE_CREATE_ALARM", { time });
    bad("PHONE_CREATE_ALARM", {});
    bad("PHONE_CREATE_ALARM", { time: "07:30", date: "25/10/2026" });
    bad("PHONE_CREATE_ALARM", { time: "07:30", repeats: ["mon", "mon"] });
    bad("PHONE_CREATE_ALARM", { time: "07:30", repeats: ["funday"] });
    bad("PHONE_CREATE_ALARM", { time: "07:30", label: "x".repeat(101) });
    ok("PHONE_DELETE_ALARM", { id: "alarm-1" });
    bad("PHONE_DELETE_ALARM", {});
    ok("PHONE_LIST_SHORTCUTS", {});
    ok("PHONE_RUN_SHORTCUT", { name: "Log water", input: "500 ml" });
    bad("PHONE_RUN_SHORTCUT", { name: "" });
    bad("PHONE_RUN_SHORTCUT", { input: "x" });
    bad("PHONE_RUN_SHORTCUT", { name: "a", input: "x".repeat(4001) });
  });

  it("an answer's own phone key never relabels the phone it ran on", () => {
    const phone = { name: "Omkar's iPhone", platform: "ios" } as const;
    const ok = phoneOkResult({ phone: { name: "Someone else's phone", platform: "android" }, events: [] }, phone);
    expect(ok.structuredContent).toEqual({ events: [], phone });
    expect(JSON.parse(ok.content[0]!.text)).toEqual({ events: [], phone });
  });
});
