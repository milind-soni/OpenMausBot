import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { PEER_HOW, PeerCompactRow, PeerExchangeView, PeerOpenedActions } from "./PeerExchange";
import { peerExchange } from "@/lib/peer-message";

const peer = { botId: "L", name: "Liaison", delivery: "coordinate_bots" as const, body: "Long request" };

describe("PeerCompactRow", () => {
  it("is one clickable line with the folded request", () => {
    const html = renderToStaticMarkup(createElement(PeerCompactRow, { preview: "Please check the build and tell me", onOpen: () => {} }));
    expect(html).toContain('data-testid="peer-compact"');
    expect(html).toContain("<button");
    expect(html).toContain("truncate");
    expect(html).toContain("Please check the build and tell me");
    expect(html).toContain('title="Show full message"');
  });
});

describe("PeerOpenedActions", () => {
  it("folds the request again or opens the exchange", () => {
    const html = renderToStaticMarkup(createElement(PeerOpenedActions, { peer, bots: [], botId: "me", botName: "Helper", onFold: () => {} }));
    expect(html).toContain(">Show less<");
    expect(html).toContain('data-testid="peer-view-exchange"');
    expect(html).toContain("View exchange");
  });
});

describe("PeerExchangeView", () => {
  it("keeps the delivery warning separate from the peer's words and off confirmed lines", () => {
    const ask = { role: "user", kind: "text", peerAsk: { botId: "L", name: "Liaison" } } as const;
    const lines = peerExchange([
      { ...ask, id: "p1", text: "First request", at: 1 },
      { ...ask, id: "p2", text: "And the tests", at: 2, steerUnconfirmed: true },
    ], "me", peer);
    expect(lines.map((line) => line.text)).toEqual(["First request", "And the tests"]);
    const html = renderToStaticMarkup(createElement(PeerExchangeView, { lines, peerName: peer.name, botName: "Helper", onClose: () => {} }));
    expect(html.match(/Delivery unconfirmed/g)).toHaveLength(1);
    expect(html.indexOf("Delivery unconfirmed")).toBeGreaterThan(html.indexOf("And the tests"));
  });

  it("lists both bots' lines in order, named, beside the chat", () => {
    const html = renderToStaticMarkup(createElement(PeerExchangeView, {
      lines: [
        { id: "p1", from: "peer", text: "First request", at: 1 },
        { id: "b1", from: "bot", text: "Done with the first", at: 2 },
      ],
      peerName: "Liaison",
      botName: "Helper",
      onClose: () => {},
    }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain('tabindex="-1"');
    expect(html).not.toContain("autofocus");
    expect(html).toContain("Liaison and Helper");
    expect(html).toContain('aria-label="Close"');
    expect(html.indexOf("First request")).toBeLessThan(html.indexOf("Done with the first"));
    expect(html).toContain('data-from="peer"');
    expect(html).toContain('data-from="bot"');
  });
});

describe("PEER_HOW", () => {
  it("labels how a bot reached this one in words, never by a tool's name, in every language", () => {
    const tools = Object.keys(PEER_HOW);
    for (const file of readdirSync("src/locales").filter((name) => name.endsWith(".json") && name !== "source-hashes.json")) {
      const catalog = JSON.parse(readFileSync(`src/locales/${file}`, "utf8")) as Record<string, string>;
      for (const key of Object.values(PEER_HOW)) {
        const label = catalog[key];
        if (label === undefined) continue;
        expect(tools.filter((tool) => label.includes(tool)), `${file} ${key}`).toEqual([]);
      }
    }
  });
});
