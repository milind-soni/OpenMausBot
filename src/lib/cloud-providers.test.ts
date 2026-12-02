import { describe, expect, it } from "vitest";

import { boatAccount, simularAccount, simularBoxConnected } from "./cloud-providers";
import { hostedMcpApp, SIMULAR_BOX_APP } from "./hosted-mcp-apps";

const BOX = { name: "simular-box", type: "http", url: "https://mcp.box.simular.ai/mcp" };

describe("each provider card's account state", () => {
  it("Boat: signed in with a key, a sign-in or the plan; Sign in where offered; else Connect", () => {
    expect(boatAccount({ box: { configured: true } } as never)).toBe("signed-in");
    expect(boatAccount({ box: { configured: false, signIn: { available: true, state: "none", keySaved: false } } } as never)).toBe("sign-in");
    expect(boatAccount({ box: { configured: false } } as never)).toBe("connect");
    expect(boatAccount(null)).toBe("connect");
  });

  it("Simular Box: its hosted card on and signed in; Sign in when added but signed out; else Connect", () => {
    expect(simularAccount([{ ...BOX, enabled: true, auth: "signed-in" }])).toBe("signed-in");
    expect(simularAccount([{ ...BOX, enabled: true, auth: "needs-sign-in" }])).toBe("sign-in");
    expect(simularAccount([{ ...BOX, enabled: false, auth: "signed-in" }])).toBe("sign-in");
    expect(simularAccount([{ ...BOX, url: "https://mcp.box.simular.ai.evil.example/mcp", enabled: true, auth: "signed-in" }])).toBe("connect");
    expect(simularAccount(null)).toBe("connect");
    expect(simularBoxConnected([{ ...BOX, enabled: true, auth: "signed-in" }])).toBe(true);
  });

  it("Simular Box is a hosted MCP app at its official address, with browser sign-in and no key", () => {
    const app = hostedMcpApp({ type: "http", url: "https://mcp.box.simular.ai/mcp" });
    expect(app?.id).toBe(SIMULAR_BOX_APP);
    expect(app && "key" in app).toBe(false);
  });
});
