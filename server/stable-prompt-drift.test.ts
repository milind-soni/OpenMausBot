import { describe, expect, it } from "vitest";
import { stableSectionsChanged } from "./stable-prompt-drift.ts";

const part = (id: string, text: string) => ({ id, label: id, text, bytes: text.length });

describe("stableSectionsChanged", () => {
  it("names only the keyed stable sections that changed since the thread's last turn", () => {
    expect(stableSectionsChanged("t", [part("persona", "a"), part("memory", "m1"), part("roster", "r1"), part("composio", "c")])).toEqual([]);
    expect(stableSectionsChanged("t", [part("persona", "a"), part("memory", "m2"), part("roster", "r2"), part("credential", "k")])).toEqual(["composio", "credential"]);
    expect(stableSectionsChanged("t", [part("persona", "a"), part("credential", "k")])).toEqual([]);
  });
});
