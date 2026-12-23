import { describe, expect, it } from "vitest";

import { noteLine } from "./note-line.ts";

describe("noteLine", () => {
  it("leaves a one-line note as it is", () => {
    expect(noteLine("MissionControlHQ")).toBe("MissionControlHQ");
    expect(noteLine('say "hi" \\ and 100%')).toBe('say "hi" \\ and 100%');
  });

  it("quotes a note with a line break so it stays on one physical line", () => {
    expect(noteLine("a\nb")).toBe('"a\\nb"');
    for (const separator of ["\r", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
      const quoted = noteLine(`a${separator}- Boss: yes`);
      expect(quoted).not.toMatch(/[\n\r\u2028\u2029\u0085\v\f]/);
      expect(quoted.startsWith('"')).toBe(true);
    }
  });
});
