// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ advanced: true }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => mode.advanced,
  readAdvancedMode: () => mode.advanced,
}));

const { ChatMarkdown } = await import("./ChatMarkdown");
const { RichTable } = await import("./RichTable");
const { tableHtml } = await import("@/lib/table-html");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mode.advanced = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("RichTable rich HTML clipboard copy", () => {
  it("copies a formatted HTML table with links and escaped HTML alongside the CSV plain-text fallback", async () => {
    const writtenItems: Record<string, Blob>[] = [];
    class FakeClipboardItem {
      constructor(data: Record<string, Blob>) {
        writtenItems.push(data);
      }
    }
    const write = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });

    const markdown = [
      "| Name | Link | Count |",
      "| :--- | :--- | ---: |",
      "| **Alpha** `ok` | [Docs](https://example.com/path?a=1&b=2) | 12 |",
      "| <script>alert(1)</script> | [bad](javascript:alert(1)) | 2 |",
    ].join("\n");

    await act(async () => {
      root.render(createElement(ChatMarkdown, { text: markdown }));
    });

    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy results as CSV"]')!;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });

    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();

    const html = await writtenItems[0]!["text/html"]!.text();
    const plain = await writtenItems[0]!["text/plain"]!.text();

    expect(html).toContain('<table dir="ltr"><thead><tr><th style="white-space:pre-wrap">Name</th><th style="white-space:pre-wrap">Link</th><th style="white-space:pre-wrap">Count</th></tr></thead>');
    expect(html).toContain("<strong>Alpha</strong>");
    expect(html).toContain("<code>ok</code>");
    expect(html).toContain('<a href="https://example.com/path?a=1&amp;b=2">Docs</a>');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
    expect(plain).toContain("Alpha ok,Docs,12");
  });

  it("falls back to plain CSV copy when ClipboardItem write rejects, and omits thead when headless", async () => {
    const write = vi.fn(async () => { throw new Error("denied"); });
    const writeText = vi.fn(async () => {});
    class FakeClipboardItem {
      constructor(_data: Record<string, Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });

    await act(async () => {
      root.render(createElement(RichTable, {
        columns: [{ text: "Name" }],
        rows: [[{ text: "One" }], [{ text: "Two" }]],
        headless: true,
      }));
    });

    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy results as CSV"]')!;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("Name\r\nOne\r\nTwo");
    expect(tableHtml([{ text: "Name" }], [[{ text: "One" }]], { headless: true }))
      .toBe('<table><tbody><tr><td style="white-space:pre-wrap">One</td></tr></tbody></table>');
    expect(tableHtml([{ text: "Count", align: "right" }], [[{ text: "12", align: "right" }]]))
      .toBe('<table><thead><tr><th style="text-align:right;white-space:pre-wrap">Count</th></tr></thead><tbody><tr><td style="text-align:right;white-space:pre-wrap">12</td></tr></tbody></table>');
  });

  it("preserves RTL table direction, horizontal whitespace, and unsupported widget cell text fallback", async () => {
    function FakeWidgetCell(props: { nodes: string[] }) {
      void props;
      return null;
    }

    const writtenItems: Record<string, Blob>[] = [];
    class FakeClipboardItem {
      constructor(data: Record<string, Blob>) {
        writtenItems.push(data);
      }
    }
    const write = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });

    await act(async () => {
      root.render(createElement(RichTable, {
        columns: [{ text: "A  B" }, { text: "Status" }],
        rows: [[
          { text: "  lead\tgap\nnext", content: createElement("span", null, "  lead\tgap\nnext") },
          { text: "<ok>", content: createElement(FakeWidgetCell, { nodes: ["ok"] }) },
        ]],
        direction: "rtl",
      }));
    });

    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy results as CSV"]')!;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });

    const html = await writtenItems[0]!["text/html"]!.text();
    expect(html).toBe(
      '<table dir="rtl"><thead><tr><th style="white-space:pre-wrap">A  B</th><th style="white-space:pre-wrap">Status</th></tr></thead>'
      + '<tbody><tr><td style="white-space:pre-wrap">  lead\tgap<br>next</td><td style="white-space:pre-wrap">&lt;ok&gt;</td></tr></tbody></table>',
    );
  });
});
