import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { StoreContext } from "@/state/store";
import type { SetupDetection } from "../../shared/setup-import";
import { AiAppsImportView, ImportSettings, type AiAppsImportViewProps } from "./ImportSettings";
import { SettingsLook } from "./SettingsPrimitives";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const FOUND: SetupDetection = {
  skills: [{ name: "pdf", source: "claudeCode" }, { name: "review", source: "codex" }],
  tools: [{ name: "notion", source: "cursor" }],
};
const view = (overrides: Partial<AiAppsImportViewProps> = {}) => createElement(AiAppsImportView, {
  local: true, detection: FOUND, chosen: { skills: true, tools: true }, status: "idle", result: null, onChoose: vi.fn(), onBring: vi.fn(), ...overrides,
});
const apps = (overrides: Partial<AiAppsImportViewProps> = {}) => text(renderToStaticMarkup(view(overrides)));

describe("Settings → Import", () => {
  it("presents one-time choices as checkboxes in Settings", () => {
    const markup = renderToStaticMarkup(createElement(SettingsLook.Provider, { value: true }, view()));
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
    expect(text(markup)).toContain("only to this import");
  });

  it.each(["skills", "tools"] as const)("ignores a hidden %s choice when enabling import", (hidden) => {
    const detection = { ...FOUND, [hidden]: [] };
    const chosen = { skills: hidden === "skills", tools: hidden === "tools" };
    const button = /<button[^>]*disabled=""[^>]*>Bring them in<\/button>/;
    expect(renderToStaticMarkup(view({ detection, chosen }))).toMatch(button);
    expect(renderToStaticMarkup(view({ detection }))).not.toMatch(button);
  });

  it("draws From your AI apps and the one button for moving from Grok Bot, and opens nothing until it is pressed", () => {
    const value = { state: { config: {} }, dispatch: vi.fn() } as never;
    const markup = renderToStaticMarkup(createElement(StoreContext.Provider, { value }, createElement(ImportSettings, {
      client: { detect: vi.fn(() => new Promise<SetupDetection>(() => {})), apply: vi.fn() },
    })));
    expect(markup).toContain('data-import-section="apps"');
    expect(markup).toContain('data-import-section="grok"');
    const shown = text(markup);
    expect(shown).toContain("From your AI apps");
    expect(shown).toContain("Claude Code, Codex, Cursor, Claude Desktop, Gemini, Hermes Agent and OpenClaw");
    expect(shown).toContain("Tools arrive switched off; logins and history are never read.");
    expect(shown).toContain("Move from Grok Bot");
    expect(markup).toContain("data-grok-move-open");
    expect(markup).not.toContain("data-grok-move=");
    expect(markup.indexOf('data-import-section="grok"')).toBeLessThan(markup.indexOf('data-import-section="apps"'));
  });

  it("offers the welcome step's rows, with its counts, sources and switched-off note", () => {
    const shown = apps();
    expect(shown).toContain("2 from Claude Code and Codex");
    expect(shown).toContain("1 MCP server from Cursor");
    expect(shown).toContain("Added switched off.");
    expect(shown).toContain("Bring them in");
  });

  it("says what happened: looking, nothing new, not this computer, or the result", () => {
    expect(apps({ detection: undefined })).toContain("Looking on this computer…");
    expect(apps({ detection: { skills: [], tools: [] } })).toContain("Nothing new to bring in from your AI apps.");
    expect(apps({ local: false })).toContain("Only the desktop app on the computer running MausBot");
    expect(apps({ result: { skills: { added: ["pdf"], present: [], skipped: [], filesLeftOut: 0, review: [] } } })).toContain("Added 1 skill.");
  });
});
