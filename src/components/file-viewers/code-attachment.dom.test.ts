// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { codeFileLanguage, isCodeFile } from "@/lib/code-file";
import CodeViewer from "./CodeViewer";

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

describe("a Python script a bot attached", () => {
  it("opens in the code viewer as Python, by its name", async () => {
    const source = "import json\n\n\ndef load(path):\n    with open(path) as handle:\n        return json.load(handle)\n";
    expect(isCodeFile("route.py")).toBe(true);
    expect(codeFileLanguage("route.py")).toBe("python");
    await act(async () => root.render(createElement(CodeViewer, { source, name: "route.py" })));
    expect(host.querySelector("[data-code-file]")?.textContent).toContain("def load(path):");
  });

  it("treats a name ending in an Object property as plain text", () => {
    for (const name of ["notes.constructor", "notes.toString", "notes.__proto__"]) {
      expect(isCodeFile(name)).toBe(false);
      expect(codeFileLanguage(name)).toBe("text");
    }
  });
});
