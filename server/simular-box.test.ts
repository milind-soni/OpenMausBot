import { describe, expect, it } from "vitest";

import { isSimularBoxServer, simularBoxServerNames, simularComputerStatus, simularTurnNote, simularTurnServers, usesBoat } from "./simular-box.ts";

const BOX = { type: "http", url: "https://mcp.box.simular.ai/mcp", enabled: true };

describe("Simular Box as a cloud desktop provider", () => {
  it("knows Box's server by its exact address only", () => {
    expect(isSimularBoxServer(BOX)).toBe(true);
    expect(isSimularBoxServer({ ...BOX, url: "https://mcp.box.simular.ai/mcp/" })).toBe(true);
    for (const url of ["https://mcp.box.simular.ai.evil.example/mcp", "https://mcp.box.simular.ai/mcp?key=cb_x", "https://user@mcp.box.simular.ai/mcp",
      "http://mcp.box.simular.ai/mcp", "https://relay.simular.cloud/mcp", "https://mcp.box.simular.ai/other"]) {
      expect(isSimularBoxServer({ ...BOX, url }), url).toBe(false);
    }
    expect(isSimularBoxServer({ command: "npx", args: [] })).toBe(false);
    expect(simularBoxServerNames({ box: BOX, gmail: { type: "http", url: "https://gmail.example/mcp" }, "simular-box-2": BOX })).toEqual(["box", "simular-box-2"]);
  });

  it("Boat stays every bot's provider unless it picked a VPS or Simular Box", () => {
    expect(usesBoat({})).toBe(true);
    expect(usesBoat({ cloudBackend: "box" })).toBe(true);
    expect(usesBoat({ cloudBackend: "vps" })).toBe(false);
    expect(usesBoat({ cloudBackend: "simular" })).toBe(false);
  });

  it("a turn mounts Box's server, or says plainly what to connect", () => {
    expect(simularTurnServers("Quill", { "simular-box": {} }, { "simular-box": BOX })).toEqual(["simular-box"]);
    expect(() => simularTurnServers("Quill", {}, {})).toThrow(/isn't connected\. Connect it on the Simular Box card in Plugins › MCP servers; it needs a Simular account/);
    expect(() => simularTurnServers("Quill", { other: {} }, { "simular-box": BOX })).toThrow(/isn't on for Quill this turn/);
  });

  it("tells the model the desktop is shared and how to hand a step to the person, with no credential in it", () => {
    const note = simularTurnNote(["simular-box"]);
    expect(note).toContain("`simular-box` MCP server");
    expect(note).toContain("one Ubuntu desktop the person shares");
    expect(note).toContain("https://box.simular.ai/box");
    expect(note).not.toMatch(/cb_|Bearer/);
    expect(simularTurnNote([])).toBe("");
  });

  it("the Screen panel's status starts, wakes and shows nothing", () => {
    expect(simularComputerStatus("cloud")).toEqual({ surface: "cloud", backend: "simular", configured: true, box: null });
  });
});
