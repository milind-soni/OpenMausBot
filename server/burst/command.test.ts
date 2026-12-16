import { describe, expect, it } from "vitest";

import { expandBurstTurnText, parseBurstCommand } from "./command.ts";

describe("/swarm", () => {
  it("reads a request", () => {
    expect(parseBurstCommand("/swarm research these 20 companies")).toEqual({ request: "research these 20 companies" });
    expect(parseBurstCommand("  /SWARM\nline one\nline two ")).toEqual({ request: "line one\nline two" });
  });

  it("still reads /burst, its earlier name, as the same command", () => {
    expect(parseBurstCommand("/burst research these 20 companies")).toEqual({ request: "research these 20 companies" });
    expect(parseBurstCommand("  /BURST\nline one\nline two ")).toEqual({ request: "line one\nline two" });
    expect(expandBurstTurnText("/burst research Acme and Globex")).toBe(expandBurstTurnText("/swarm research Acme and Globex"));
    expect(expandBurstTurnText("/burst")).toBe(expandBurstTurnText("/swarm"));
  });

  it("leaves other text alone", () => {
    expect(parseBurstCommand("swarm this")).toBeNull();
    expect(parseBurstCommand("burst this")).toBeNull();
    expect(parseBurstCommand("/swarming")).toBeNull();
    expect(parseBurstCommand("/burstable")).toBeNull();
    expect(expandBurstTurnText("hello")).toBe("hello");
  });

  it("tells the bot to propose and not to do the work, by the new names", () => {
    const text = expandBurstTurnText("/burst research Acme and Globex");
    expect(text).toContain("research Acme and Globex");
    expect(text).toContain("The person used /swarm for this request");
    expect(text).toContain("Call the swarm tool");
    expect(text).not.toMatch(/burst/i);
  });

  it("asks when there is nothing to run", () => {
    expect(expandBurstTurnText("/swarm")).toContain("without a request");
  });
});
