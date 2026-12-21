import { describe, expect, it } from "vitest";

import { roomConfigFingerprint } from "./room-session-config.ts";

const config = (overrides: { token?: string; port?: number; generation?: string; flag?: string; mode?: string } = {}) => [
  "You are Editor in the room.",
  "/work",
  { instanceId: "claude", model: "opus" },
  "full",
  { allow: ["Read"] },
  false,
  {
    agents: {
      command: "node",
      args: ["agents-proxy.js"],
      env: {
        OMB_HARNESS_URL: `http://127.0.0.1:${overrides.port ?? 1000}`,
        OMB_COMMS_TOKEN: overrides.token ?? "token-a",
        OMB_SKILL_AUTHORING_ENABLED: overrides.flag ?? "1",
        OMB_TOOLS_OFF: "",
      },
    },
    hooks: { url: `http://127.0.0.1:${overrides.port ?? 1000}`, token: overrides.token ?? "token-a" },
    phone: {
      command: "node",
      args: ["phone-proxy.js"],
      env: { OMB_PHONE_TOKEN: overrides.token ?? "token-a", OMB_HARNESS_URL: `http://127.0.0.1:${overrides.port ?? 1000}` },
    },
    custom: {
      notes: {
        command: "node",
        args: ["notes.js"],
        env: { GITHUB_TOKEN: overrides.token ?? "token-a", MODE: overrides.mode ?? "strict" },
        headers: { Authorization: `Bearer ${overrides.token ?? "token-a"}`, "X-Mode": overrides.mode ?? "strict" },
      },
      hooks: { command: "node", args: ["hooks-server.js"], env: { PROFILE: overrides.mode ?? "strict" } },
    },
    localComputer: {
      command: "node",
      args: ["local-computer.js"],
      scope: "local-computer",
      generation: overrides.generation ?? "generation-a",
      env: {
        OMB_CONTROL_URL: `http://127.0.0.1:${overrides.port ?? 1000}/api/internal/computer-control`,
        OMB_CONTROL_TOKEN: overrides.token ?? "token-a",
        OMB_CUA_ARGS: "[]",
      },
    },
  },
];

describe("room session config fingerprint", () => {
  it("ignores per-process bearers, harness ports and turn generations", () => {
    expect(roomConfigFingerprint(config({ token: "token-b", port: 2000, generation: "generation-b" })))
      .toBe(roomConfigFingerprint(config()));
  });

  it("changes when standing tool settings, custom server config or bindings change", () => {
    const base = roomConfigFingerprint(config());
    expect(roomConfigFingerprint(config({ flag: "0" }))).not.toBe(base);
    expect(roomConfigFingerprint(config({ mode: "relaxed" }))).not.toBe(base);
    const withoutHooks = structuredClone(config()) as unknown[];
    delete (withoutHooks[6] as Record<string, unknown>).hooks;
    expect(roomConfigFingerprint(withoutHooks)).not.toBe(base);
  });

  it("refuses cyclic configuration", () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(() => roomConfigFingerprint(cyclic)).toThrow(/fingerprinted/);
  });
});
