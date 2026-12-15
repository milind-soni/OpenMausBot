// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { api, ApiError } from "@/state/store";
import { PrivateDesktopFolders } from "./PrivateDesktopFolders";

vi.mock("@/state/store", async () => ({ api: vi.fn(), ApiError: (await import("@/state/api")).ApiError }));

it.each([
  { action: "Keep the saved version", locked: false },
  { action: "Overwrite with mine", locked: false },
  { action: "Keep the saved version", locked: true },
])("reviews saved grants before $action (locked: $locked)", async ({ action, locked }) => {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text);
  const original = [{ path: "/tmp/Notes", editable: false }];
  const current = locked ? original : [{ path: "/tmp/Output", editable: false }];
  const draft = [{ path: "/tmp/Notes", editable: true }];
  const request = vi.mocked(api).mockReset()
    .mockResolvedValueOnce({ locked: false, folders: original })
    .mockRejectedValueOnce(new ApiError("Desktop already exists or is changing", 409))
    .mockResolvedValueOnce({ locked, folders: current })
    .mockResolvedValueOnce({ locked: false, folders: draft });
  try {
    flushSync(() => root.render(createElement(PrivateDesktopFolders, { botId: "test" })));
    await vi.waitFor(() => expect(host.textContent).toContain("/tmp/Notes"));
    flushSync(() => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    button("Save access")!.click();
    await vi.waitFor(() => expect(button("Keep the saved version")).toBeDefined());
    expect(host.textContent).toContain(current[0]!.path);
    if (locked) {
      expect(button("Overwrite with mine")).toBeUndefined();
      expect(host.querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled).toBe(true);
    }
    expect(host.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
    expect(button("Save access")).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(3);
    button(action)!.click();
    await vi.waitFor(() => expect(button(action)).toBeUndefined());
    if (action === "Overwrite with mine") {
      expect(request).toHaveBeenLastCalledWith("/api/bots/test/local-computer/folders", {
        method: "PUT", body: JSON.stringify({ folders: draft, previous: current }),
      });
      expect(host.textContent).not.toContain("/tmp/Output");
    } else {
      expect(request).toHaveBeenCalledTimes(3);
      if (locked) expect(host.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(false);
      else expect(host.textContent).not.toContain("/tmp/Notes");
    }
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
