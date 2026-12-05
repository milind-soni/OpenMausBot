import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Bot } from "@/state/store";
import { StackedMauses } from "./StackedMauses";

const bot = (id: string): Bot => ({
  id,
  name: id,
  color: "blue",
  threadId: `${id}-main`,
  modelSelection: { instanceId: "claude", model: "opus" },
} as Bot);

describe("StackedMauses", () => {
  it("keeps a single face in the standard avatar slot", () => {
    const html = renderToStaticMarkup(createElement(StackedMauses, { members: [bot("a")], density: "comfortable" }));
    expect(html).toContain("data-stacked-mauses");
    expect(html).toContain("size-8");
    expect(html).not.toContain("data-stacked-count");
  });

  it("keeps a multi-face stack in the same avatar column with a readable +N chip", () => {
    const members = [bot("a"), bot("b"), bot("c"), bot("d")];
    const html = renderToStaticMarkup(createElement(StackedMauses, { members, density: "comfortable", large: true }));
    expect(html).toContain('data-stacked-count="4"');
    expect(html).toContain("size-9");
    expect(html).not.toContain("w-12");
    expect(html).toContain("+2");
    expect(html).toContain("min-w-4");
    expect(html).toContain("text-[10px]");
    expect(html).toContain("-space-x-2.5");
  });
});
