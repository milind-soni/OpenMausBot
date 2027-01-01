import { describe, expect, it } from "vitest";

import { nextMorning, nextSlot, nowText, quietAt } from "./hours.ts";

const ZONE = "Europe/Berlin";
const winter = (local: string) => Date.parse(`${local}:00+01:00`);
const summer = (local: string) => Date.parse(`${local}:00+02:00`);

describe("the hours of a watch", () => {
  it("has roundups at 9:00, 13:00 and 18:00, and the next morning's after the last", () => {
    const slots = ["2026-12-28T08:59", "2026-12-28T09:00", "2026-12-28T13:00", "2026-12-28T18:00", "2026-12-28T23:30"].map((at) => nextSlot(winter(at), ZONE));
    expect(slots).toEqual(["2026-12-28T09:00", "2026-12-28T13:00", "2026-12-28T18:00", "2026-12-29T09:00", "2026-12-29T09:00"].map(winter));
  });

  it("finds the next 9:00, which is never now", () => {
    expect(nextMorning(winter("2026-12-28T08:59"), ZONE)).toBe(winter("2026-12-28T09:00"));
    expect(nextMorning(winter("2026-12-28T09:00"), ZONE)).toBe(winter("2026-12-29T09:00"));
  });

  it("keeps to 9:00 on the person's clock when the clocks change", () => {
    expect(nextMorning(winter("2026-03-28T23:00"), ZONE)).toBe(summer("2026-03-29T09:00"));
    expect(nextSlot(summer("2026-10-24T22:00"), ZONE)).toBe(winter("2026-10-25T09:00"));
    expect(quietAt(winter("2026-03-26T17:00"), ZONE)).toBe(summer("2026-03-31T09:00"));
    expect(quietAt(summer("2026-10-22T17:00"), ZONE)).toBe(winter("2026-10-27T09:00"));
  });

  it("counts 3 working days, Monday to Friday", () => {
    const ready = (day: string) => quietAt(winter(`${day}T17:00`), ZONE);
    expect(ready("2026-12-18")).toBe(winter("2026-12-23T09:00")); // Friday to Wednesday
    expect(ready("2026-12-19")).toBe(winter("2026-12-23T09:00")); // Saturday
    expect(ready("2026-12-20")).toBe(winter("2026-12-23T09:00")); // Sunday
    expect(ready("2026-12-21")).toBe(winter("2026-12-24T09:00")); // Monday to Thursday
    expect(ready("2026-12-23")).toBe(winter("2026-12-28T09:00")); // Wednesday to Monday
    // Friday evening in New York is Saturday in UTC.
    expect(quietAt(Date.parse("2026-12-18T22:00:00-05:00"), "America/New_York")).toBe(Date.parse("2026-12-23T09:00:00-05:00"));
  });

  it("says the time with its weekday and offset", () => {
    expect(nowText(winter("2026-12-28T14:07"), ZONE)).toBe("Monday 2026-12-28T14:07+01:00");
    expect(nowText(Date.parse("2026-07-01T00:05:30Z"), "America/St_Johns")).toBe("Tuesday 2026-06-30T21:35-02:30");
    expect(nowText(Date.parse("2026-07-01T00:05:00Z"), undefined)).toBe("Wednesday 2026-07-01T00:05+00:00");
  });
});
