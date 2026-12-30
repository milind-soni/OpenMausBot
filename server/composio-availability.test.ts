import { describe, expect, it } from "vitest";

import { applyManagedBrokerMessage, connectorAvailability, connectorSetup, setManagedBrokerAccess } from "./composio.ts";
import type { AppConfig } from "./config.ts";

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({ ...over }) as AppConfig;

describe("connectorAvailability", () => {
  it("is configured when a project key is present", () => {
    expect(connectorAvailability(cfg({ composio: { apiKey: "ak_live" } }), undefined)).toBe("configured");
  });

  it("is unconfigured when there is no key and the store read fine", () => {
    expect(connectorAvailability(cfg(), undefined)).toBe("unconfigured");
    expect(connectorAvailability(cfg({ composio: { apiKey: "" } }), "ok")).toBe("unconfigured");
  });

  it("is unreadable when the desktop shell could not open the credential store", () => {
    expect(connectorAvailability(cfg(), "unavailable")).toBe("unreadable");
  });

  it("prefers a working key over a store that failed earlier in the launch", () => {
    // the key arrived some other way (env, self-hosted config): what the user
    // can actually do matters more than how the shell felt about it
    expect(connectorAvailability(cfg({ composio: { apiKey: "ak_live" } }), "unavailable")).toBe("configured");
  });
});

describe("connectorSetup", () => {
  it("is ready when a connection service is configured", () => {
    expect(connectorSetup(cfg({ composio: { apiKey: "ak_live" } }), false)).toBe("ready");
    expect(connectorSetup(cfg({ composio: { apiKey: "ak_live" } }), true)).toBe("ready");
  });

  it("needs setup on a fresh server that has no managed service to wait for", () => {
    expect(connectorSetup(cfg(), false)).toBe("needs-setup");
    expect(connectorSetup(cfg({ composio: { apiKey: "" } }), false)).toBe("needs-setup");
  });

  it("reports the managed service as unavailable only on a host it comes with (the installed desktop app, a Cloud home)", () => {
    expect(connectorSetup(cfg(), true)).toBe("service-unavailable");
  });

  it("says a host is still trying only while the desktop app says so, and only where the managed service comes with it", () => {
    const told = (state: object) => {
      applyManagedBrokerMessage({ type: "openmausbot:managed-composio", ...state });
      return connectorSetup(cfg(), true);
    };
    try {
      expect(told({ access: null, retrying: true })).toBe("service-retrying");
      expect(connectorSetup(cfg(), false)).toBe("needs-setup");
      expect(connectorSetup(cfg({ composio: { apiKey: "ak_live" } }), true)).toBe("ready");
      expect(told({ access: null, retrying: false })).toBe("service-unavailable");
      expect(told({ access: null, retrying: true })).toBe("service-retrying");
      expect(told({ access: { url: "http://127.0.0.1:3210", token: "a".repeat(64) }, retrying: false })).toBe("ready");
      expect(told({ access: null })).toBe("service-unavailable");
    } finally {
      setManagedBrokerAccess(null);
    }
  });
});
