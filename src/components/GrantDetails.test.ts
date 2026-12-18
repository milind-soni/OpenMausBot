import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { GrantDetails, grantLabel } from "./GrantDetails";

const KEY = "provider-tool:openrouter:browser:agent_browser_click:b0eafa43879180d7";
const names = (id: string) => (id === "openrouter" ? "OpenRouter" : undefined);

describe("GrantDetails", () => {
  it("says what a grant is in words, where it applies, and shows the stored key in full", () => {
    const markup = renderToStaticMarkup(createElement(GrantDetails, { entry: KEY, aiName: names }));
    expect(markup).toContain("Agent browser click");
    expect(markup).toContain("browser · OpenRouter");
    expect(markup).toContain("Allowed without asking, for any input, while the server’s setup is unchanged. Guests and linked places still ask.");
    expect(markup).toContain(KEY);
    expect(markup).toContain("break-all");
    expect(markup).not.toContain("truncate");
  });

  it("says a connected-app grant covers any file or code", () => {
    const markup = renderToStaticMarkup(createElement(GrantDetails, { entry: "app-tool:GITHUB_GET_A_PULL_REQUEST", aiName: names }));
    expect(markup).toContain("Github get a pull request");
    expect(markup).toContain("Allowed without asking in your own chat with this bot. Rooms and routines still ask.");
  });

  it("falls back to the AI's id, and shows an unknown entry as it is, wrapped", () => {
    expect(renderToStaticMarkup(createElement(GrantDetails, { entry: KEY, aiName: () => undefined }))).toContain("browser · openrouter");
    const other = renderToStaticMarkup(createElement(GrantDetails, { entry: "shell.run", aiName: names }));
    expect(other).toContain("shell.run");
    expect(other).not.toContain("Allowed for");
  });

  it("names a grant for the Remove button with its tool and its server", () => {
    expect(grantLabel(KEY, names)).toBe("Agent browser click (browser · OpenRouter, b0eafa43)");
    expect(grantLabel("app-tool:GITHUB_GET_A_PULL_REQUEST", names)).toBe("Github get a pull request");
    expect(grantLabel("shell.run", names)).toBe("shell.run");
  });

  it("tells two grants apart that differ only in the server's fingerprint", () => {
    const older = "provider-tool:claude:linear:list_issues:aaaaaaaaaaaaaaaa", newer = "provider-tool:claude:linear:list_issues:bbbbbbbbbbbbbbbb";
    expect(grantLabel(older, names)).not.toBe(grantLabel(newer, names));
  });
});
