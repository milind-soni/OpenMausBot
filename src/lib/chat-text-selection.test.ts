import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const css = readFileSync(join(root, "src/styles.css"), "utf8");

function declarations(selector: RegExp): string {
  const match = selector.exec(css);
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

describe("chat text selection", () => {
  it("limits selection to message content and editable fields", () => {
    const disabled = declarations(/:root,\s*:root \*\s*\{([^}]*)\}/);
    expect(disabled).toContain("-webkit-user-select: none;");
    expect(disabled).toContain("user-select: none;");

    const messages = declarations(/:root :is\(\[data-citation-source\], \[data-citation-source\] \*\)\s*\{([^}]*)\}/);
    expect(messages).toContain("-webkit-user-select: text;");
    expect(messages).toContain("user-select: text;");

    const fields = declarations(/:root :is\(input, textarea, \[contenteditable\]:not\(\[contenteditable="false"\]\)\)\s*\{([^}]*)\}/);
    expect(fields).toContain("-webkit-user-select: text;");
    expect(fields).toContain("user-select: text;");
  });

  it("keeps direct-chat and room messages inside the selectable source region", () => {
    for (const file of ["src/components/ChatView.tsx", "src/components/RoomTextMessage.tsx"]) {
      expect(readFileSync(join(root, file), "utf8")).toContain("data-citation-source");
    }
  });
});
