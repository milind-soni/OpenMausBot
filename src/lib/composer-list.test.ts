import { describe, expect, it } from "vitest";
import { listNewline } from "./composer-list";

describe("continuing a Markdown list in the composer", () => {
  it.each([
    ["- first", "\n- "], ["+ first", "\n+ "], ["009) first", "\n010) "],
    ["- groceries\n  * fruit", "\n  * "], ["9. first", "\n10. "],
  ])("continues %j", (draft, insert) => {
    expect(listNewline(draft, draft.length, draft.length)).toEqual({ start: draft.length, end: draft.length, insert });
  });

  it("edits only the current line, including an empty item between paragraphs", () => {
    expect(listNewline("- one two\nafter", 5, 5)).toEqual({ start: 5, end: 5, insert: "\n- " });
    expect(listNewline("- one\n- \nend", 8, 8)).toEqual({ start: 6, end: 8, insert: "" });
  });

  it.each(["ordinary prose", "    - code", "~~~md\n- example", "- - -", "999999999. last"])("leaves %j alone", (draft) => {
    expect(listNewline(draft, draft.length, draft.length)).toBeNull();
  });

  it("leaves selections and a caret inside the marker to the textarea", () => {
    expect(listNewline("- first", 2, 5)).toBeNull();
    expect(listNewline("- first", 1, 1)).toBeNull();
  });
});
