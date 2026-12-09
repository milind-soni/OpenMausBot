// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPOSER_ACTION_PLACEMENTS, DEFAULT_COMPOSER_ACTIONS, applyComposerActions, readComposerActions } from "./composer-actions";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "styles.css"), "utf8");

describe("composer actions placement", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      clear: () => store.clear(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    applyComposerActions("inline");
    vi.unstubAllGlobals();
  });

  it("keeps the buttons beside the field unless the person says otherwise", () => {
    expect(DEFAULT_COMPOSER_ACTIONS).toBe("inline");
    expect(readComposerActions()).toBe("inline");
  });

  it("remembers where this device put them", () => {
    applyComposerActions("below");
    expect(readComposerActions()).toBe("below");
    applyComposerActions("inline");
    expect(readComposerActions()).toBe("inline");
  });

  it("keeps the session choice when storage refuses to write, until a later write succeeds", () => {
    applyComposerActions("inline");
    const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    applyComposerActions("below");
    expect(localStorage.getItem("omb-composer-actions")).toBe("inline");
    expect(readComposerActions()).toBe("below");
    write.mockRestore();
    applyComposerActions("inline");
    expect(readComposerActions()).toBe("inline");
  });

  it("does not let a session choice hide a later storage clear from another window", () => {
    applyComposerActions("inline");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    applyComposerActions("below");
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    expect(readComposerActions()).toBe("below");
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(readComposerActions()).toBe("inline");
  });

  it("reads anything it does not know as the default", () => {
    localStorage.setItem("omb-composer-actions", "sideways");
    expect(readComposerActions()).toBe("inline");
  });

  it("draws the below row from the stylesheet, wrapping the buttons under the field", () => {
    expect([...COMPOSER_ACTION_PLACEMENTS]).toEqual(["inline", "below"]);
    const rule = css.match(/\[data-composer-row\]\[data-composer-actions-below\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/flex-wrap:\s*wrap/);
    const actions = css.match(/\[data-composer-row\]\[data-composer-actions-below\]\s*>\s*\[data-composer-actions\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(actions).toMatch(/flex:\s*0 0 100%/);
    expect(actions).toMatch(/justify-content:\s*flex-end/);
  });
});
