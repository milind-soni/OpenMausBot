import { describe, expect, it, vi } from "vitest";

import { placeKey } from "./bot-link-address.mjs";
import { createLinkCommandsFact } from "./link-commands-fact.mjs";

function harness() {
  const posted = [];
  const f = { proc: { postMessage: (message) => posted.push(message) }, posted };
  f.fact = createLinkCommandsFact({ server: () => f.proc, log: vi.fn() });
  return f;
}

describe("the commands grant as the local server hears it", () => {
  it("is on only while Clouds may run commands here and lending is not paused", () => {
    const f = harness();
    f.fact.observe({ terminal: true, paused: false });
    f.fact.observe({ terminal: true, paused: true });
    f.fact.observe({ terminal: false, paused: false });
    f.fact.observe(null);
    expect(f.posted).toEqual([
      { type: "openmausbot:link-commands", on: true },
      { type: "openmausbot:link-commands", on: false },
    ]);
  });

  it("tells a server that (re)started, and nothing while there is none", () => {
    const f = harness();
    f.proc = null;
    f.fact.observe({ terminal: true, paused: false });
    expect(f.posted).toEqual([]);
    f.proc = { postMessage: (message) => f.posted.push(message) };
    f.fact.serverStarted();
    f.fact.serverStarted();
    expect(f.posted).toEqual([{ type: "openmausbot:link-commands", on: true }, { type: "openmausbot:link-commands", on: true }]);
  });

  it("names each server of the person's own that is lent the terminal by its place key, and tells a change to them alone", () => {
    const f = harness();
    const garage = "0b0f3c5e-6a44-4c0a-9d51-7c8f3f0f2a11", attic = "5d9f1f0e-1b7a-4d0c-8a10-2f6f8e4f9c22";
    const key = (id) => `s${placeKey(id)}`;
    f.fact.observe({ terminal: false, paused: false, serverCommands: [garage] });
    f.fact.observe({ terminal: false, paused: false, serverCommands: [garage] });
    f.fact.observe({ terminal: false, paused: false, serverCommands: [garage, attic] });
    f.fact.observe({ terminal: true, paused: false, serverCommands: [attic, "", 7, null] });
    f.fact.observe({ terminal: true, paused: true, serverCommands: [attic] });
    expect(f.posted).toEqual([
      { type: "openmausbot:link-commands", on: false, places: { cloud: false, [key(garage)]: true } },
      { type: "openmausbot:link-commands", on: false, places: { cloud: false, [key(garage)]: true, [key(attic)]: true } },
      { type: "openmausbot:link-commands", on: true, places: { cloud: true, [key(attic)]: true } },
      { type: "openmausbot:link-commands", on: false },
    ]);
    expect(key(garage)).toMatch(/^s[0-9a-f]{8}$/u);
  });

  it("never grants a server's commands from the Clouds' switch, which turning \"My places work together\" on sets", () => {
    const f = harness();
    f.fact.observe({ terminal: true, paused: false });
    f.fact.observe({ terminal: true, paused: false, serverCommands: [] });
    f.fact.observe({ terminal: true, paused: false, serverCommands: "all" });
    expect(f.posted).toEqual([{ type: "openmausbot:link-commands", on: true }]);
  });
});
