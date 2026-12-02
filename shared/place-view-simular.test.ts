import { describe, expect, it } from "vitest";

import en from "../src/locales/en.json";
import { PLACE_EN, PLACE_WORDS, placeRowText, placeView, type PlaceFacts } from "./place-view.ts";

const facts = (patch: Partial<PlaceFacts> = {}): PlaceFacts => ({
  place: "cloud", server: "mac", bot: "Quill", boat: "own-key", role: "admin", toolsAllowComputer: true, browserOn: true,
  engine: { name: "Claude", model: "Claude Sonnet", computer: true, browser: true, signedIn: true },
  ...patch,
});

describe("Cloud desktop from Boat or Simular Box", () => {
  it("Boat stays the default: no backend reads as Boat, word for word as before", () => {
    const view = placeView(facts());
    expect(view.state).toBe("cc-new");
    expect(view.line).toBe("Quill gets its own cloud desktop from Boat the first time a task needs one. The first start takes about a minute.");
    expect(view.action?.id).toBe("start");
    expect(placeView(facts({ boat: "none" })).action?.id).toBe("add-boat-key");
  });

  it("Simular Box, connected: names it, says the desktop is shared, and offers no start", () => {
    const view = placeView(facts({ backend: "simular", simular: true }));
    expect(view.state).toBe("cc-new");
    expect(view.line).toContain("from Simular Box in your own Box account");
    expect(view.line).toContain("one desktop, shared by every bot");
    expect(view.action).toBeNull();
    expect(placeView(facts({ backend: "simular", simular: true, computer: "asleep" })).action).toBeNull();
  });

  it("Simular Box, not connected: asks to connect it, whatever Boat's state", () => {
    for (const boat of ["none", "own-key", "included"] as const) {
      const view = placeView(facts({ backend: "simular", simular: false, boat }));
      expect(view.state).toBe("cc-needs-key");
      expect(view.short).toBe("Connect Simular Box first");
      expect(view.line).toContain("needs a Simular account");
      expect(view.action).toEqual({ id: "connect-simular", label: "Connect Simular Box" });
    }
    expect(placeView(facts({ backend: "simular", role: "user" })).line).toMatch(/Ask an Admin to change it\.$/);
  });

  it("a failed Simular Box turn names Simular Box, and its row reads whole on a phone", () => {
    const row = { state: "cc-needs-key" as const, params: { bot: "Quill", provider: "simular" as const }, source: "works-on" as const };
    expect(placeRowText(row)).toBe(`${PLACE_EN["place.view.ccNeedsKey.lineSimular"]} ${PLACE_WORDS["connect-simular"]}`);
  });

  it("the English mirror matches en.json", () => {
    for (const key of Object.keys(PLACE_EN).filter((name) => name.includes("Simular"))) {
      expect((en as Record<string, string>)[key], key).toBe(PLACE_EN[key as keyof typeof PLACE_EN]);
    }
  });
});
