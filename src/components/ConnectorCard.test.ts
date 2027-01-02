import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { t } from "@/lib/i18n";
import { inStore } from "@/testing/in-store";
import { ConnectorCard } from "./ConnectorCard";

const view = (connector: Partial<NonNullable<Message["connector"]>>) => renderToStaticMarkup(inStore(createElement(ConnectorCard, {
  botId: "atlas",
  threadId: "thread",
  message: {
    id: "m1",
    role: "bot",
    kind: "connector",
    at: 1,
    connector: { slug: "github", label: "GitHub", description: "Read pull requests", status: "required", resumeKey: "resume1", ...connector },
  },
})));

describe("ConnectorCard ask card", () => {
  it("asks for the sign-in in the shared ask card, the app its title in clear ink", () => {
    const html = view({});
    expect(html).toContain('data-ask-card="pending"');
    expect(html).toContain('data-tour="connector"');
    expect(html).toMatch(/font-medium leading-\[22px\] text-ink"><bdi dir="auto">/);
    expect(html).not.toContain("text-accent-text\"><bdi");
    expect(html).toContain(t("connectors.card.connectSecurely"));
    expect(html).toContain(`aria-label="${t("connectors.card.notNow")}"`);
  });

  it("folds into one line once connected and the bot is continuing", () => {
    const html = view({ status: "connected", resumed: true });
    expect(html).toContain('data-ask-card="settled"');
    expect(html).toContain(t("connectors.card.connected"));
    expect(html).toContain(t("connectors.card.continuing"));
    expect(html).not.toContain(t("connectors.card.connectSecurely"));
    expect(html).not.toContain(t("connectors.card.notNow"));
  });

  it("keeps Continue task on the line while the task is still paused", () => {
    const html = view({ status: "connected" });
    expect(html).toContain('data-ask-card="settled"');
    expect(html).toContain(t("connectors.card.continueTask"));
  });

  it("asks for a label instead of retrying the same request when the app needs one", () => {
    const html = view({ status: "failed", error: "Add an account alias so the existing connection is not replaced" });
    expect(html).toContain(`aria-label="${t("connectors.aliasAriaAnother", { service: "GitHub" })}"`);
    expect(html).toContain(t("connectors.aliasNeeded"));
    expect(html).not.toContain("Add an account alias");
    expect(html.match(/<button[^>]*>(?:(?!<\/button>)[^])*Try again/)?.[0]).toContain('disabled=""');

    const taken = view({ status: "failed", alias: "work", error: 'Account alias "work" is already in use for github' });
    expect(taken).toContain(t("connectors.aliasTaken"));
    expect(taken).toContain("<input");

    const other = view({ status: "failed", error: "Connection FAILED" });
    expect(other).toContain("Connection FAILED");
    expect(other).not.toContain("<input");
  });

  it("reads as a sign-in for an MCP server and as today for a Composio app", () => {
    const mcp = view({ source: "mcp", slug: "linear", label: "Linear" });
    expect(mcp).toContain("Sign in to Linear");
    expect(mcp).toMatch(/<button[^>]*>(?:(?!<\/button>)[^])*Sign in<\/button>/);
    expect(mcp).not.toContain(t("connectors.card.connectSecurely"));
    expect(mcp).toContain(t("connectors.card.mcpSignInHint"));
    expect(mcp).not.toContain(t("connectors.card.signInHint"));
    const composio = view({ source: "composio" });
    expect(composio).toContain(t("connectors.card.connectSecurely"));
    expect(composio).not.toContain("Sign in to");
    expect(composio).toContain(t("connectors.card.signInHint"));
    expect(composio).not.toContain(t("connectors.card.mcpSignInHint"));
  });

  it("offers Reconnect for an app that was signed out, and speaks of no paused task", () => {
    const description = "Gmail is signed out, so “Morning mail” can't use it.";
    const html = view({ slug: "gmail", label: "Gmail", description, signedOut: true });
    for (const text of ["Gmail is signed out, so", t("connectors.action.reconnect"), t("connectors.card.signedOut"), t("connectors.card.signInHint")]) expect(html).toContain(text);
    for (const text of [t("connectors.card.connectSecurely"), t("connectors.card.requested")]) expect(html).not.toContain(text);
    expect(view({ signedOut: true, status: "authorizing" })).toContain(t("connectors.card.waiting"));
    const connected = view({ slug: "gmail", label: "Gmail", signedOut: true, status: "connected" });
    expect(connected).toContain(t("connectors.card.connected"));
    for (const text of [t("connectors.card.continueTask"), t("connectors.card.paused"), t("connectors.card.continuing")]) expect(connected).not.toContain(text);
  });

  it("draws nothing once superseded", () => {
    expect(view({ source: "mcp", superseded: true })).toBe("");
  });

  it("draws nothing once dismissed", () => {
    expect(view({ dismissed: true })).toBe("");
  });
});
