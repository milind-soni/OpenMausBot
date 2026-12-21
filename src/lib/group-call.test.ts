import { describe, expect, it } from "vitest";

import type { Bot } from "@/state/store";
import { routeSpokenGroupMessage as nativeRoute } from "../../electron/spoken-group.mjs";
import { routeSpokenGroupMessage } from "./group-call";

const members = [
  { id: "atlas", name: "Atlas" },
  { id: "milind", name: "Milind" },
  { id: "research", name: "Deep Research" },
] as Bot[];

describe("routeSpokenGroupMessage", () => {
  it("turns a spoken member name into an explicit mention", () => {
    expect(routeSpokenGroupMessage("Atlas, can you take this?", members)).toEqual({
      text: "@Atlas can you take this?",
      addressed: true,
    });
    expect(routeSpokenGroupMessage("Hey Deep Research: find the source", members)).toEqual({
      text: "@Deep Research find the source",
      addressed: true,
    });
    expect(routeSpokenGroupMessage("Atlas", members)).toEqual({
      text: "@Atlas",
      addressed: true,
    });
  });

  it("turns natural room-wide addresses into @everyone", () => {
    expect(routeSpokenGroupMessage("Everyone, give me your view", members)).toEqual({
      text: "@everyone give me your view",
      addressed: true,
    });
    expect(routeSpokenGroupMessage("everyone", members)).toEqual({
      text: "@everyone",
      addressed: true,
    });
  });

  it("preserves explicit tags and ordinary speech", () => {
    expect(routeSpokenGroupMessage("@Milind please continue", members)).toEqual({
      text: "@Milind please continue",
      addressed: true,
    });
    expect(routeSpokenGroupMessage("What should we build next?", members)).toEqual({
      text: "What should we build next?",
      addressed: false,
    });
  });
});

// The Mac app routes native dictation in its main process with its own plain
// JavaScript copy; both must address the same bots for the same words.
describe("native spoken group routing", () => {
  it("routes every phrase exactly like the page", () => {
    for (const said of [
      "Atlas, can you take this?", "Hey Deep Research: find the source", "Atlas", "Everyone, give me your view",
      "everyone", "hey all - status?", "@Milind please continue", "@everyone listen", "What should we build next?", "  ", "atlasy, hi",
    ]) expect(nativeRoute(said, members)).toEqual(routeSpokenGroupMessage(said, members));
  });
});
