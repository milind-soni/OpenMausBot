import { describe, expect, it } from "vitest";
import {
  describeEngineCliReason,
  formatEngineCliReason,
  parseEngineCliReason,
  parseLegacyEngineCliReason,
} from "./engine-cli-reason.ts";

describe("engine CLI reason wire format", () => {
  it("round-trips install codes", () => {
    const wire = formatEngineCliReason("cli-not-installed-recheck", { cli: "devin" });
    expect(wire).toMatch(/^omb:engine-cli:/);
    expect(parseEngineCliReason(wire)).toEqual({ code: "cli-not-installed-recheck", params: { cli: "devin" } });
    expect(describeEngineCliReason(wire)).toContain("devin");
    expect(describeEngineCliReason(wire)).toContain("Set CLI");
  });

  it("parses legacy English ENOENT messages", () => {
    const legacy = "`kimi` isn't installed, or isn't on this app's PATH.";
    expect(parseLegacyEngineCliReason(legacy)).toEqual({ code: "cli-not-installed", params: { cli: "kimi" } });
    expect(parseEngineCliReason(legacy)).toEqual({ code: "cli-not-installed", params: { cli: "kimi" } });
  });
});