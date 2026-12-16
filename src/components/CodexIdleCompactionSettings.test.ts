import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CodexIdleCompactionSettings } from "./CodexIdleCompactionSettings";

const fixture = vi.hoisted(() => ({ config: undefined as Record<string, unknown> | undefined }));
vi.mock("@/state/store", () => ({ api: vi.fn() }));
vi.mock("@/state/store-select", () => ({
  sameFields: () => true,
  useStoreDispatch: () => vi.fn(),
  useStoreSelector: (select: (state: { config: unknown }) => unknown) => select({ config: fixture.config }),
}));

describe("CodexIdleCompactionSettings", () => {
  it("hides the interval while automatic compaction is off", () => {
    fixture.config = undefined;
    const markup = renderToStaticMarkup(createElement(CodexIdleCompactionSettings));
    expect(markup).not.toContain("codex-idle-compaction-minutes");
  });

  it("shows the selected idle interval when automatic compaction is on", () => {
    fixture.config = { codexIdleCompaction: { enabled: true, idleMinutes: 30 } };
    const markup = renderToStaticMarkup(createElement(CodexIdleCompactionSettings));
    expect(markup).toContain("codex-idle-compaction-minutes");
    expect(markup).toContain('value="30" selected=""');
  });

  it("keeps API-configured intervals selectable", () => {
    fixture.config = { codexIdleCompaction: { enabled: true, idleMinutes: 7 } };
    const markup = renderToStaticMarkup(createElement(CodexIdleCompactionSettings));
    expect(markup).toContain('value="7" selected=""');
  });
});
