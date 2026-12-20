// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireToolDiff } from "../../shared/wire-tool";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const copyTextMock = vi.fn<() => Promise<"copied" | "empty" | "failed">>();
vi.mock("@/lib/copy-text", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/copy-text")>();
  return {
    ...actual,
    useCopyFeedback: (text: string) => actual.useCopyFeedback(text, () => copyTextMock()),
  };
});

const { ToolActivity } = await import("./ToolActivity");

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  copyTextMock.mockReset();
  copyTextMock.mockResolvedValue("copied");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const placedDiff: WireToolDiff = {
  path: "src/app.ts",
  patch: [
    "@@ -12,3 +12,4 @@",
    " const before = 1;",
    "-const value = 'old';",
    "+const value = 'new';",
    "+const extra = true;",
    " const after = 2;",
  ].join("\n"),
  added: 2,
  removed: 1,
};

describe("ToolActivity diff rendering", () => {
  it("keeps the collapsed summary chip calm and renders placed hunks with line gutters", () => {
    const html = renderToStaticMarkup(
      createElement(ToolActivity, {
        tool: { name: "edit_file", ok: true, diff: placedDiff },
      }),
    );
    const summaryEnd = html.indexOf("</summary>");
    const summaryHtml = html.slice(0, summaryEnd);
    expect(summaryHtml).toContain("Edit a file");
    expect(summaryHtml).not.toContain("src/app.ts");
    expect(summaryHtml).not.toContain("+2");

    expect(html).toContain('data-testid="tool-diff"');
    expect(html).toContain("src/app.ts");
    expect(html).toContain('dir="ltr" class="flex items-center gap-1.5 font-mono text-[12px] leading-5 tabular-nums" data-testid="tool-diff-stats"');
    expect(html).toContain("+2");
    expect(html).toContain("−1");
    expect(html).toContain("@@ -12,3 +12,4 @@");
    expect(html).toContain("min-w-9");
    expect(html).toContain("touch:size-10");
    expect(html).toContain("focus-visible:outline-focus");
    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="tool-diff-old-line"');
    expect(html).toContain('data-testid="tool-diff-new-line"');
  });

  it("renders New file badge, omits line gutters for unlocated snippets, and shows truncation footer", () => {
    const newHtml = renderToStaticMarkup(
      createElement(ToolActivity, {
        tool: {
          name: "write_to_file",
          ok: true,
          diff: {
            path: "src/created.ts",
            patch: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;",
            added: 2,
            removed: 0,
            isNew: true,
          },
        },
      }),
    );
    expect(newHtml).toContain('data-testid="tool-diff-badge-new"');
    expect(newHtml).toContain("New file");

    const approxHtml = renderToStaticMarkup(
      createElement(ToolActivity, {
        tool: {
          name: "replace_file_content",
          ok: true,
          diff: {
            path: "src/dup.ts",
            patch: "@@ -1,1 +1,1 @@\n-oldLine\n+newLine",
            added: 1,
            removed: 1,
            located: false,
            truncated: true,
          },
        },
      }),
    );
    expect(approxHtml).toContain('data-testid="tool-diff-badge-approx"');
    expect(approxHtml).toContain("Approximate lines");
    expect(approxHtml).not.toContain('data-testid="tool-diff-old-line"');
    expect(approxHtml).not.toContain("@@ -1,1 +1,1 @@");
    expect(approxHtml).toContain('data-testid="tool-diff-truncated"');
    expect(approxHtml).toContain("Diff shortened to fit");

    const multiHtml = renderToStaticMarkup(
      createElement(ToolActivity, {
        tool: {
          name: "edit_file",
          ok: true,
          diff: {
            path: "src/a.ts",
            patch: [
              "--- a/src/a.ts",
              "+++ b/src/a.ts",
              "@@ -1,2 +1,2 @@",
              " ",
              "-oldA",
              "+newA",
              "--- a/src/b.ts",
              "+++ b/src/b.ts",
              "@@ -1,1 +1,1 @@",
              "-oldB",
              "+newB",
            ].join("\n"),
            added: 2,
            removed: 2,
            located: false,
          },
        },
      }),
    );
    expect(multiHtml).toContain("min-h-5");
    const fileHeaders = [...multiHtml.matchAll(/<div class="([^"]*)" data-testid="tool-diff-file">/g)].map((m) => m[1]);
    expect(fileHeaders).toHaveLength(2);
    expect(fileHeaders[0]).not.toContain("border-t");
    expect(fileHeaders[1]).toContain("border-t");

    const multiLocatedHtml = renderToStaticMarkup(
      createElement(ToolActivity, {
        tool: {
          name: "edit_file",
          ok: true,
          diff: {
            path: "src/a.ts",
            patch: [
              "--- a/src/a.ts",
              "+++ b/src/a.ts",
              "@@ -1,1 +1,1 @@",
              "-oldA",
              "+newA",
              "--- a/src/b.ts",
              "+++ b/src/b.ts",
              "@@ -1,1 +1,1 @@",
              "-oldB",
              "+newB",
            ].join("\n"),
            added: 2,
            removed: 2,
          },
        },
      }),
    );
    const hunkHeaders = [...multiLocatedHtml.matchAll(/<div class="([^"]*)" data-testid="tool-diff-hunk">/g)].map((m) => m[1]);
    expect(hunkHeaders).toHaveLength(2);
    expect(hunkHeaders[1]).not.toContain("border-t");
  });

  it("copies the diff patch on click, announces failure with danger icon, and preserves error output on failed edits", async () => {
    await act(async () => {
      root.render(
        createElement(ToolActivity, {
          tool: { name: "edit_file", ok: false, output: "Permission denied", diff: placedDiff },
        }),
      );
    });

    const details = host.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });

    expect(host.textContent).toContain("Permission denied");
    const copyButton = host.querySelector<HTMLButtonElement>('[data-testid="tool-diff-copy"]')!;
    const statusRegion = host.querySelector<HTMLElement>('[role="status"]')!;
    expect(copyButton.getAttribute("aria-label")).toBe("Copy diff");

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });

    expect(copyTextMock).toHaveBeenCalledTimes(1);
    expect(copyButton.getAttribute("aria-label")).toBe("Diff copied");
    expect(statusRegion.textContent).toBe("Diff copied");

    copyTextMock.mockResolvedValueOnce("failed");
    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });

    expect(copyButton.getAttribute("aria-label")).toBe("Could not copy diff");
    expect(statusRegion.textContent).toBe("Could not copy diff");
    expect(copyButton.innerHTML).toContain("text-danger");
  });
});
