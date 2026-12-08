import { describe, expect, it } from "vitest";

import { plainClock, plainTimeZone, plainWeekdays } from "./plain-time-zone.ts";

describe("time zones in plain words", () => {
  it.each([
    ["Asia/Calcutta", "India time"],
    ["Asia/Kolkata", "India time"],
    ["America/Los_Angeles", "Pacific time"],
    ["America/New_York", "Eastern time"],
    ["America/Chicago", "Central time"],
    ["America/Denver", "Mountain time"],
    ["America/Phoenix", "Arizona time"],
    ["Europe/London", "UK time"],
    ["Europe/Berlin", "Germany time"],
    ["Asia/Tokyo", "Japan time"],
    ["Asia/Singapore", "Singapore time"],
    ["Asia/Dubai", "UAE time"],
    ["Australia/Sydney", "Sydney time"],
    ["UTC", "UTC"],
    ["Etc/UTC", "UTC"],
    ["Etc/GMT", "UTC"],
  ])("says %s as %s", (zone, said) => {
    expect(plainTimeZone(zone)).toBe(said);
  });

  it("never answers with an IANA id, an abbreviation or an offset", () => {
    for (const zone of Intl.supportedValuesOf("timeZone")) {
      const said = plainTimeZone(zone);
      if (said === "UTC") continue;
      expect(said, zone).not.toContain("/");
      expect(said, zone).not.toMatch(/^(?:[A-Z]{1,5}|GMT[+-].*)$/);
    }
    expect(plainTimeZone("Nowhere/Some_Place")).toBe("Some Place time");
  });

  it.each([
    ["Etc/GMT+5", "UTC-5"],
    ["Etc/GMT-3", "UTC+3"],
    ["Etc/GMT-14", "UTC+14"],
    ["Etc/GMT+12", "UTC-12"],
  ])("says the fixed-offset zone %s as %s, the side of UTC it is on", (zone, said) => {
    expect(plainTimeZone(zone)).toBe(said);
    expect(plainTimeZone(zone, "de")).toBe(said);
  });

  it("gives every fixed-offset zone the offset the runtime keeps for it", () => {
    for (let hours = -14; hours <= 12; hours++) {
      if (hours === 0) continue;
      const zone = `Etc/GMT${hours < 0 ? "-" : "+"}${Math.abs(hours)}`;
      const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" })
        .formatToParts(0).find((part) => part.type === "timeZoneName")!.value.replace("\u2212", "-");
      expect(plainTimeZone(zone), zone).toBe(offset.replace(/^GMT/, "UTC"));
    }
  });

  it("names days the way people do", () => {
    expect(plainWeekdays([1, 2, 3, 4, 5])).toBe("weekdays");
    expect(plainWeekdays([0, 1, 2, 3, 4, 5, 6])).toBe("every day");
    expect(plainWeekdays([1, 3])).toBe("Monday, Wednesday");
  });

  it("writes a clock time without a leading zero", () => {
    expect(plainClock("09:00")).toBe("9:00");
    expect(plainClock("17:30")).toBe("17:30");
    expect(plainClock("00:15")).toBe("0:15");
  });
});

describe("weekdays in the order they were given", () => {
  it("prints them Monday first whatever order the caller kept", () => {
    expect(plainWeekdays([3, 1])).toBe("Monday, Wednesday");
    expect(plainWeekdays([6, 0, 3])).toBe("Sunday, Wednesday, Saturday");
  });

  it("says a day once when the list repeats it", () => {
    expect(plainWeekdays([1, 1, 2])).toBe("Monday, Tuesday");
    expect(plainWeekdays([5, 5, 1, 2, 3, 4])).toBe("weekdays");
    expect(plainWeekdays([0, 1, 2, 3, 4, 5, 6, 0])).toBe("every day");
  });
});
