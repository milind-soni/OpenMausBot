import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_TEXT_SIZE_IDS, DEFAULT_CHAT_TEXT_SIZE, applyChatTextSize, readChatTextSize } from "./chat-text-size";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "styles.css"), "utf8");
const blocks = new Set(
  [...css.matchAll(/:root\[data-chat-text-size="([a-z-]+)"\]/g)].map(([, id]) => id),
);

describe("chat text size", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    vi.stubGlobal("document", { documentElement: { dataset: {} as DOMStringMap } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("defaults to medium", () => {
    expect(DEFAULT_CHAT_TEXT_SIZE).toBe("medium");
    expect(readChatTextSize()).toBe("medium");
  });

  it("gives every non-default size a stylesheet block", () => {
    for (const id of CHAT_TEXT_SIZE_IDS.filter((s) => s !== DEFAULT_CHAT_TEXT_SIZE)) {
      expect(blocks).toContain(id);
      const body = css.match(new RegExp(`:root\\[data-chat-text-size="${id}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? "";
      expect(body).toMatch(/--chat-text-font-size\s*:/);
      expect(body).toMatch(/--chat-text-line-height\s*:/);
    }
  });

  it("sets chat-text and chat-md to use the text size variables", () => {
    expect(css).toMatch(/\.chat-text\s*,\s*\.chat-md\s*\{[^}]*line-height:\s*var\(--chat-text-line-height/);
    expect(css).toMatch(/\.chat-text\s*,\s*\.chat-md\s*\{[^}]*font-size:\s*var\(--chat-text-font-size/);
  });

  it("stamps and remembers each size", () => {
    for (const id of CHAT_TEXT_SIZE_IDS) {
      applyChatTextSize(id);
      if (id === DEFAULT_CHAT_TEXT_SIZE) {
        expect(document.documentElement.dataset.chatTextSize).toBeUndefined();
      } else {
        expect(document.documentElement.dataset.chatTextSize).toBe(id);
      }
      expect(readChatTextSize()).toBe(id);
    }
  });

  it("ignores an unknown stored value", () => {
    localStorage.setItem("omb-chat-text-size", "huge");
    expect(readChatTextSize()).toBe("medium");
  });

  it.each(CHAT_TEXT_SIZE_IDS)("restores %s before paint without changing other appearance preferences", (id) => {
    localStorage.setItem("omb-chat-text-size", id);
    localStorage.setItem("omb-color-user-bubbles", "1");
    document.documentElement.dataset.skin = "midnight";
    applyChatTextSize(readChatTextSize());
    expect(document.documentElement.dataset.chatTextSize).toBe(id === DEFAULT_CHAT_TEXT_SIZE ? undefined : id);
    expect(document.documentElement.dataset.skin).toBe("midnight");
    expect(localStorage.getItem("omb-color-user-bubbles")).toBe("1");
  });

  it("still applies a session choice when storage cannot be read or written", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("quota"); },
    });
    expect(readChatTextSize()).toBe("medium");
    expect(() => applyChatTextSize("small")).not.toThrow();
    expect(document.documentElement.dataset.chatTextSize).toBe("small");
    applyChatTextSize("medium");
    expect(document.documentElement.dataset.chatTextSize).toBeUndefined();
  });
});
