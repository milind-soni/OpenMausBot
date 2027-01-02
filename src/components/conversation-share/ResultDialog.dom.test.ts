// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { copyText } from "@/lib/copy-text";
import { stayCalculator, templatePrompt } from "@/lib/result-template";
import { download } from "./download";
import { ResultDialog } from "./ResultDialog";

vi.mock("@/lib/steel-body", () => ({ steelBodyImage: () => undefined }));
vi.mock("@/lib/copy-text", () => ({ copyText: vi.fn().mockResolvedValue("copied") }));
vi.mock("./download", () => ({ download: vi.fn() }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button?.click());
}

describe("sharing a reusable template", () => {
  it("keeps the exported file and all prompts separate from the reviewed draft and preview", async () => {
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(ResultDialog, { text: "Confidential destination\nGroup reservation" })));
      const field = document.querySelector("textarea")!;
      expect(field.value).toBe("Group reservation");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Reviewed draft");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Template");
      const frame = document.querySelector("iframe");
      expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame?.srcdoc).toBe(stayCalculator());
      expect(frame?.srcdoc).not.toMatch(/Confidential destination|Group reservation|Reviewed draft|https?:|fetch\(|localStorage|innerHTML/);
      expect(frame?.srcdoc).toContain("default-src 'none'");
      expect(download).not.toHaveBeenCalled();
      expect(copyText).not.toHaveBeenCalled();
      frame?.setAttribute("srcdoc", "Private preview edit");
      await click("Save calculator");
      const [file, name] = vi.mocked(download).mock.calls[0]!;
      expect(name).toBe("MausBot-stays.html");
      expect(await file.text()).toBe(stayCalculator());
      for (const [label, kind] of [["Stays", "stays"], ["Charges", "charges"], ["Plan", "plan"]] as const) {
        await click(label);
        await click("Copy prompt");
        expect(copyText).toHaveBeenLastCalledWith(templatePrompt(kind));
        expect(templatePrompt(kind)).not.toMatch(/Confidential destination|Group reservation|Reviewed draft/);
      }
      expect(document.querySelector("iframe")).toBeNull();
      await click("My result");
      expect(document.querySelector("textarea")?.value).toBe("Reviewed draft");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
