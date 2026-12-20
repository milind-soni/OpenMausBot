// @vitest-environment happy-dom
import { deflateRawSync } from "node:zlib";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilePreviewContent } from "../HtmlFilePreview";
import { inertWordDocument, pageLayoutFits, wordLayout, PAGE_LAYOUT_MAX_BYTES, PAGE_LAYOUT_MAX_HTML } from "./WordViewer";

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(files: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const raw = encoder.encode(text);
    const packed = deflateRawSync(raw);
    const crc = crc32(raw);
    const local = new Uint8Array(30 + nameBytes.length + packed.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(8, 8, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, packed.length, true);
    localView.setUint32(22, raw.length, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(packed, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(10, 8, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, packed.length, true);
    centralView.setUint32(24, raw.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, locals.length, true);
  endView.setUint16(10, locals.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of locals) { out.set(part, at); at += part.length; }
  for (const part of centrals) { out.set(part, at); at += part.length; }
  out.set(end, at);
  return out;
}

function sampleDocx(): Uint8Array {
  return zip({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    "word/_rels/document.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/notice" TargetMode="External"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
</Relationships>`,
    "word/styles.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:r><w:t>The north shore stays closed until the dock is fixed.</w:t></w:r></w:p>
    <w:p><w:hyperlink r:id="rId2"><w:r><w:t>public notice</w:t></w:r></w:hyperlink></w:p>
    <w:p><w:hyperlink r:id="rId3"><w:r><w:t>script link</w:t></w:r></w:hyperlink></w:p>
    <w:p><w:r><w:lastRenderedPageBreak/><w:t>Second page</w:t></w:r></w:p>
    <w:tbl>
      <w:tblPr><w:tblBorders>
        <w:top w:val="single" w:sz="8" w:color="1F4E79"/>
        <w:left w:val="single" w:sz="8" w:color="1F4E79"/>
        <w:bottom w:val="single" w:sz="8" w:color="1F4E79"/>
        <w:right w:val="single" w:sz="8" w:color="1F4E79"/>
      </w:tblBorders></w:tblPr>
      <w:tr><w:tc><w:p><w:r><w:t>Closed</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`,
  });
}

describe("Word page layout", () => {
  it("keeps A4 pages, table text and Word's saved page breaks, and drops every link target", async () => {
    const layout = await wordLayout(sampleDocx());
    expect(layout.querySelectorAll(".docx-wrapper > section.docx").length).toBeGreaterThan(1);
    expect(layout.body.textContent).toContain("The north shore stays closed until the dock is fixed.");
    expect(layout.body.textContent).toContain("Closed");
    expect(layout.body.textContent).toContain("Second page");
    expect([...layout.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([null, null]);
    expect(layout.querySelector("script, iframe, object, embed")).toBeNull();
    expect(layout.body.childNodes.length).toBeGreaterThan(0);
    expect(layout.body.textContent).toContain("public notice");
  });

  it("strips scripted nodes and non-data URLs from a generated document", () => {
    const layout = document.implementation.createHTMLDocument();
    layout.body.innerHTML = `<a href="javascript:alert(1)">x</a><img src="https://evil.example/x.png"><img src="data:image/png;base64,aaa"><script>alert(1)</script><iframe srcdoc="<p>x</p>"></iframe><p onclick="alert(1)">ok</p>`;
    inertWordDocument(layout);
    expect(layout.querySelector("script, iframe")).toBeNull();
    expect(layout.querySelector("a")?.getAttribute("href")).toBeNull();
    expect(layout.querySelector("img[src^='https']")).toBeNull();
    expect(layout.querySelector("img[src^='data:']")).not.toBeNull();
    expect(layout.querySelector("p")?.getAttribute("onclick")).toBeNull();
  });

  it("falls back to Mammoth HTML when the file or converted text is too large for page layout", () => {
    expect(pageLayoutFits(1024, 2000)).toBe(true);
    expect(pageLayoutFits(PAGE_LAYOUT_MAX_BYTES + 1, 2000)).toBe(false);
    expect(pageLayoutFits(1024, PAGE_LAYOUT_MAX_HTML + 1)).toBe(false);
  });
});

describe("Word preview toolbar", () => {
  const message = { threadId: "t", messageId: "m" };
  let host: HTMLDivElement, root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("puts zoom on the same row as reload and download", async () => {
    class LayoutWorker {
      onmessage: ((event: MessageEvent<{ html?: string }>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { html: "<p>The north shore stays closed until the dock is fixed.</p>" } } as MessageEvent<{ html?: string }>));
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", LayoutWorker);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Uint8Array.from(sampleDocx()))));
    await act(async () => root.render(createElement(FilePreviewContent, {
      kind: "word", path: "/workspace/lake-survey.docx", shownPath: "/workspace/lake-survey.docx", name: "lake-survey.docx", message, fill: true,
    })));
    const zoomIn = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
      expect(button).not.toBeNull();
      return button!;
    }, { timeout: 10_000 });
    const reload = host.querySelector<HTMLButtonElement>('button[aria-label="Reload"]')!;
    const save = host.querySelector<HTMLButtonElement>('button[aria-label="Save a copy of lake-survey.docx"]')!;
    const row = reload.parentElement!;
    expect(row.contains(zoomIn)).toBe(true);
    expect(row.contains(save)).toBe(true);
    expect(row.contains(host.querySelector("iframe"))).toBe(false);
    expect([...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") || button.textContent?.trim())).toEqual([
      "Zoom out", "Fit to width", "Zoom in", "Reload", "Save a copy of lake-survey.docx",
    ]);
    await act(async () => zoomIn.click());
    expect(row.textContent).toContain("110%");
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("steps zoom once for %j plus on a portaled toolbar button", async (modifier) => {
    class LayoutWorker {
      onmessage: ((event: MessageEvent<{ html?: string }>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { html: "<p>The north shore stays closed until the dock is fixed.</p>" } } as MessageEvent<{ html?: string }>));
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", LayoutWorker);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Uint8Array.from(sampleDocx()))));
    await act(async () => root.render(createElement(FilePreviewContent, {
      kind: "word", path: "/workspace/lake-survey.docx", shownPath: "/workspace/lake-survey.docx", name: "lake-survey.docx", message, fill: true,
    })));
    const zoomIn = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
      expect(button).not.toBeNull();
      return button!;
    }, { timeout: 10_000 });
    const fit = host.querySelector<HTMLButtonElement>('button[aria-label="Fit to width"]')!;
    expect(fit.textContent).toBe("100%");
    await act(async () => {
      zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true, ...modifier }));
    });
    expect(fit.textContent).toBe("110%");
    await act(async () => {
      zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true, cancelable: true, ...modifier }));
    });
    expect(fit.textContent).toBe("100%");
  });

  it("hides zoom controls when page layout falls back to Mammoth", async () => {
    class LayoutWorker {
      onmessage: ((event: MessageEvent<{ html?: string }>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { html: "x".repeat(PAGE_LAYOUT_MAX_HTML + 1) } } as MessageEvent<{ html?: string }>));
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", LayoutWorker);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(Uint8Array.from(sampleDocx()))));
    await act(async () => root.render(createElement(FilePreviewContent, {
      kind: "word", path: "/workspace/lake-survey.docx", shownPath: "/workspace/lake-survey.docx", name: "lake-survey.docx", message, fill: true,
    })));
    await vi.waitFor(() => {
      expect(host.querySelector('iframe[data-commentable="passage"]')).not.toBeNull();
    }, { timeout: 10_000 });
    expect(host.querySelector('button[aria-label="Zoom in"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Zoom out"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Fit to width"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Reload"]')).not.toBeNull();
  });
});
