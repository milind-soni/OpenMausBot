import { describe, expect, it } from "vitest";
import { discoveryDiagnostic } from "./discovery-diagnostics.ts";
const marker = "private-marker-password-user-content";
const input = { callId: marker, action: marker, arguments: { password: marker }, catalog: [{ description: marker }], status: "success" as const, result: { headers: { authorization: marker }, body: marker }, elapsedMs: 1.8 };
describe("discovery metadata privacy", () => {
  it.each([undefined, "0", "true"])("requires exact opt-in %s", flag => {
    const lines: string[] = [];
    discoveryDiagnostic(input, { OMB_DISCOVERY_DIAGNOSTICS: flag }, x => lines.push(x));
    expect(lines).toEqual([]);
  });
  it("emits only fixed fields and fingerprints even with surplus private fields", () => {
    const lines: string[] = [];
    discoveryDiagnostic({ ...input, prompt: marker, providerError: marker } as typeof input, { OMB_DISCOVERY_DIAGNOSTICS: "1" }, x => lines.push(x));
    expect(lines).toHaveLength(1); expect(lines[0]).not.toContain(marker);
    expect(Object.keys(JSON.parse(lines[0])).sort()).toEqual(["event", "callIdHash", "actionHash", "argumentType", "catalogHash", "catalogBytes", "status", "resultBytes", "elapsedMs"].sort());
    expect(JSON.parse(lines[0])).toMatchObject({ argumentType: "object", status: "success", elapsedMs: 2 });
  });
  it("cannot affect dispatch with circular results or a failed sink", () => {
    const circular: Record<string, unknown> = {}; circular.self = circular;
    expect(() => discoveryDiagnostic({ ...input, result: circular }, { OMB_DISCOVERY_DIAGNOSTICS: "1" }, () => {})).not.toThrow();
    expect(() => discoveryDiagnostic(input, { OMB_DISCOVERY_DIAGNOSTICS: "1" }, () => { throw new Error(marker); })).not.toThrow();
  });
  it.each([null, [], "private", 5, false, {}])("reports only argument shape %j", value => {
    const lines: string[] = [];
    discoveryDiagnostic({ ...input, arguments: value }, { OMB_DISCOVERY_DIAGNOSTICS: "1" }, x => lines.push(x));
    expect(lines[0]).not.toContain(marker);
    expect(JSON.parse(lines[0]).argumentType).toBe(value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
  });
});
