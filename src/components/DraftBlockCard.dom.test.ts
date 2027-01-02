// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { forgetKeptDrafts } from "@/lib/kept-drafts";
import type { Message } from "@/state/store";

const voice = vi.hoisted(() => ({ configured: false, voice: "demo", playbackRate: 1.25 }));
vi.mock("@/state/store-select", async (original) => ({
  ...await original<typeof import("@/state/store-select")>(),
  useStoreSelector: (select: (state: unknown) => unknown) => select({ bots: [], config: { tts: voice } }),
}));

const posted = vi.hoisted(() => [] as Array<{ path: string; body: unknown }>);
const answered = vi.hoisted(() => ({ when: Promise.resolve() }));
const composed = vi.hoisted(() => [] as Array<{ id: string; text: string }>);
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: async (path: string, init?: { body?: string }) => { posted.push({ path, body: JSON.parse(init?.body ?? "null") }); await answered.when; return { ok: true }; },
}));
vi.mock("@/lib/drafts", async (original) => ({
  ...await original<typeof import("@/lib/drafts")>(),
  appendComposerDraft: (id: string, text: string) => { composed.push({ id, text }); },
}));

const block: Message = {
  id: "m1", role: "bot", kind: "text", at: 1, text: "LinkedIn post\n\nWe shipped it.",
  draftBlock: { botId: "b1", title: "LinkedIn post", text: "We shipped it." },
};

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  posted.length = 0;
  composed.length = 0;
  forgetKeptDrafts();
  answered.when = Promise.resolve();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

async function shown(message: Message = block, viewOnly = false) {
  const { DraftBlockCard } = await import("./DraftBlockCard");
  await act(async () => { root.render(createElement(DraftBlockCard, { botId: "b1", message, threadId: "t1", viewOnly })); });
}

const buttons = () => [...container.querySelectorAll("button")].map((one) => one.textContent);
const click = async (label: string) => { await act(async () => { [...container.querySelectorAll("button")].find((one) => one.textContent === label)!.click(); }); };

function type(field: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the draft block", () => {
  it("shows the draft in an editable box with Copy and Use in message", async () => {
    await shown();
    expect(container.textContent).toContain("LinkedIn post");
    expect(container.querySelector("textarea")!.value).toBe("We shipped it.");
    expect(buttons()).toEqual(["Copy", "Use in message"]);
  });

  it("reads the current draft without saving it", async () => {
    const { speaker } = await import("@/lib/tts");
    const speak = vi.spyOn(speaker, "speak").mockResolvedValue();
    voice.configured = true;
    try {
      await shown();
      await act(async () => type(container.querySelector("textarea")!, "The revised draft."));
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Read this aloud"]')!.click());
      expect(speak).toHaveBeenCalledWith("The revised draft.", expect.objectContaining({ botId: "b1", messageId: "m1", playbackRate: 1.25 }));
      expect(posted).toEqual([]);
    } finally {
      voice.configured = false;
      speak.mockRestore();
    }
  });

  it("reports failed playback only on its draft and keeps save errors on retry", async () => {
    const { speaker } = await import("@/lib/tts");
    const { DraftBlockCard } = await import("./DraftBlockCard");
    const store = await import("@/state/store");
    const save = vi.spyOn(store, "api").mockRejectedValueOnce(new Error("Save failed"));
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "Voice unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ready: true, utterances: [] })));
    voice.configured = true;
    try {
      await act(async () => root.render(["m1", "m2"].map(id =>
        createElement(DraftBlockCard, { key: id, botId: "b1", threadId: "t1", message: { ...block, id } }))));
      await act(async () => type(container.querySelector("textarea")!, "Edited draft"));
      await click("Save");
      const read = () => container.querySelector<HTMLButtonElement>('[aria-label="Read this aloud"]')!.click();
      const alerts = () => [...container.querySelectorAll('[data-draft-block="m1"] [role="alert"]')].map(el => el.textContent);
      await act(async () => read());
      expect(speaker.state.error).toBe("Voice unavailable");
      expect(alerts().sort()).toEqual(["Save failed", "Voice unavailable"]);
      expect(container.querySelector('[data-draft-block="m2"] [role="alert"]')).toBeNull();
      await act(async () => read());
      expect(alerts()).toEqual(["Save failed"]);
    } finally {
      await act(async () => speaker.stop());
      save.mockRestore();
      voice.configured = false;
    }
  });

  it("saves the person's edit", async () => {
    await shown();
    await act(async () => { type(container.querySelector("textarea")!, "We shipped it today."); });
    expect(buttons()).toEqual(["Save", "Cancel", "Copy", "Use in message"]);
    await click("Save");
    expect(posted).toEqual([{ path: "/api/draft-block", body: { threadId: "t1", messageId: "m1", text: "We shipped it today." } }]);
  });

  it("puts the edited text in the message box", async () => {
    await shown();
    await act(async () => { type(container.querySelector("textarea")!, "Shorter."); });
    await click("Use in message");
    expect(composed).toEqual([{ id: "bot:b1:t1", text: "Shorter." }]);
    expect(posted).toEqual([]);
  });

  it("is view-only in a room", async () => {
    await shown(block, true);
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).toContain("We shipped it.");
    expect(buttons()).toEqual(["Copy"]);
  });

  describe("an edit that is not saved", () => {
    const text = () => container.querySelector("textarea")!.value;
    const write = (words: string) => act(async () => type(container.querySelector("textarea")!, words));
    const leave = () => act(async () => root.render(null));
    const changed: Message = { ...block, draftBlock: { ...block.draftBlock!, text: "Saved on the phone." } };

    it("is there again after a look at another chat, until it is cancelled or saved", async () => {
      await shown(); await write("My version."); await leave(); await shown();
      expect(text()).toBe("My version.");
      expect(buttons()).toContain("Save");
      await click("Cancel"); await leave(); await shown();
      expect(text()).toBe("We shipped it.");
      await write("My version."); await click("Save"); await leave();
      await shown(changed);
      expect(buttons()).not.toContain("Open my unsaved version");
    });

    it("waits behind a button when the text was changed elsewhere meanwhile", async () => {
      await shown(); await write("My version."); await leave(); await shown(changed);
      expect(text()).toBe("Saved on the phone.");
      await click("Open my unsaved version");
      expect(text()).toBe("My version.");
      await leave(); await shown(changed);
      expect(text()).toBe("My version.");
    });

    it.each(["away", "back on the card"])("keeps newer words when a slow save of older ones ends while the person is %s", async (where) => {
      let answer = () => {};
      answered.when = new Promise((done) => { answer = done; });
      const saved: Message = { ...block, draftBlock: { ...block.draftBlock!, text: "My version." } };
      await shown(); await write("My version."); await click("Save"); await leave();
      await shown(); await write("My newer version.");
      if (where === "away") await leave();
      await act(async () => answer());
      if (where !== "away") {
        await shown(saved);
        expect(text()).toBe("My newer version.");
        await leave();
      }
      await shown(saved);
      await click("Open my unsaved version");
      expect(text()).toBe("My newer version.");
    });

    it("offers no saved version again when the card was left before its new text arrived", async () => {
      await shown(); await write("An old version."); await leave(); await shown(changed);
      await write("A fresh version."); await click("Save"); await leave();
      await shown({ ...block, draftBlock: { ...block.draftBlock!, text: "Written anew by the bot." } });
      expect(buttons()).not.toContain("Open my unsaved version");
    });

    it("keeps the older version when something else typed is cancelled, and drops it when it is cancelled itself", async () => {
      await shown(); await write("My version."); await leave(); await shown(changed);
      await write("Saved on the phone.x"); await click("Cancel");
      expect(buttons()).toContain("Open my unsaved version");
      await leave(); await shown(changed);
      await click("Open my unsaved version");
      expect(text()).toBe("My version.");
      await click("Cancel");
      expect(text()).toBe("Saved on the phone.");
      expect(buttons()).not.toContain("Open my unsaved version");
      await leave(); await shown(changed);
      expect(buttons()).not.toContain("Open my unsaved version");
    });

    it("offers no older version that is the saved text by now", async () => {
      await shown(); await write("My version."); await leave(); await shown(changed);
      expect(buttons()).toContain("Open my unsaved version");
      await shown({ ...block, draftBlock: { ...block.draftBlock!, text: "My version." } });
      expect(buttons()).not.toContain("Open my unsaved version");
    });

    it.each(["before", "after"])("offers no older version after a save whose new text arrives %s the answer", async (order) => {
      let answer = () => {};
      await shown(); await write("An old version."); await leave(); await shown(changed);
      await write("A fresh version.");
      answered.when = new Promise((done) => { answer = done; });
      await click("Save");
      const saved: Message = { ...block, draftBlock: { ...block.draftBlock!, text: "A fresh version." } };
      if (order === "before") await shown(saved);
      await act(async () => answer());
      await shown(saved);
      expect(buttons()).not.toContain("Open my unsaved version");
      await leave(); await shown(saved);
      expect(buttons()).not.toContain("Open my unsaved version");
    });
  });
});
