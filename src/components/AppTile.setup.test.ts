import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AppTileView, type AppTileActions, type AppTileProps } from "./AppTile";

const tile = (props: Partial<AppTileProps>) => renderToStaticMarkup(createElement(AppTileView, {
  card: { slug: "gmail", label: "Gmail", blurb: "Read and send email", logo: null, domain: null },
  serviceStatus: undefined, pendingUrl: undefined, aliasDraft: null, busy: false, configured: true, inventoryPhase: "ready",
  mode: "self-hosted", policy: undefined, usedBy: [], limited: [], canChangeBots: false, whom: null, actions: {} as AppTileActions,
  ...props,
}));

describe("an app's Connect button", () => {
  it("is offered when connected apps are set up", () => {
    expect(tile({})).toMatch(/<button[^>]*>Connect<\/button>/);
  });

  it("is left out when connected apps are not set up, so no row shows a dead button", () => {
    expect(tile({ configured: false })).not.toContain("<button");
  });

  it("says why when it is disabled while connections are still being checked", () => {
    expect(tile({ inventoryPhase: "loading" })).toMatch(/<button[^>]*disabled=""[^>]*title="Checking connected apps…"/);
  });
});
