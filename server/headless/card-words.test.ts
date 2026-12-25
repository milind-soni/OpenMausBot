import { describe, expect, it } from "vitest";

import type { OptionCardData } from "../../shared/wire.ts";
import { cardTitle, cardVerdict, detailsOf } from "./card-words.ts";

const card = (extra: Partial<OptionCardData>): OptionCardData => ({ title: "Approval needed", subtitle: "", options: ["Allow", "Deny"], requestId: "r", requestType: "permission", ...extra });

describe("the words of a card", () => {
  it("say who wants to do what, and with whose server", () => {
    const titles = (cards: Array<Partial<OptionCardData>>) => cards.map((extra) => cardTitle(card(extra), "Scout"));
    expect(titles([{ tool: "Bash" }, { tool: "Edit" }, { tool: "mcp__linear__create_issue" }, { tool: "mcp__my_files__READ_ALL" }, { tool: "SomethingNew" }])).toMatchInlineSnapshot(`
      [
        "Scout wants to run a command",
        "Scout wants to edit a file",
        "Scout wants to use linear: create issue",
        "Scout wants to use my_files: read all",
        "Scout wants to use SomethingNew",
      ]
    `);
    const outgoing = (extra: Partial<OptionCardData>, ...apps: string[]): Partial<OptionCardData> => ({ tool: "COMPOSIO_MULTI_EXECUTE_TOOL", outboundRequest: { tool: "COMPOSIO_MULTI_EXECUTE_TOOL", app: apps[0], calls: apps.map((app) => ({ app, label: "Send" })) }, ...extra });
    expect(titles([outgoing({}, "Gmail"), outgoing({}, "Gmail", "Slack"), outgoing({ heldCode: "approval.held.fileLink" }, "Google Drive"), { tool: "computer", yourComputer: { site: "github.com" } }])).toMatchInlineSnapshot(`
      [
        "Scout wants to send to Gmail",
        "Scout wants to send on your behalf",
        "Scout wants to get a file from Google Drive",
        "Scout wants to use your computer",
      ]
    `);
    expect(cardTitle(card({ tool: undefined, requestType: "question", questionRequest: { version: 1, questions: [{ question: "Which?", options: [] }] } }), "Scout")).toBe("Scout asks");
  });

  it("say how it ended in one word, an answer without what was wrapped around it for the AI", () => {
    const verdicts = (cards: Array<Partial<OptionCardData>>) => cards.map((extra) => cardVerdict(card(extra))?.words);
    expect(verdicts([{}, { answered: "allow" }, { answered: "deny" }, { answered: "unavailable" }, { dismissed: true }, { stopped: true }, { expired: true, answered: "deny" }])).toEqual([undefined, "Approved", "Declined", "Closed", "Closed", "Cancelled", "No answer in time. It did not run"]);
    const asked = { version: 1 as const, questions: [{ question: "Which database?", options: [{ label: "Postgres" }] }, { question: "Which region?", header: "Region", options: [] }] };
    expect(verdicts([{ answered: "answer", questionRequest: asked, answeredText: "The user answered your questions.\n\nQ: Which database?\nA: Postgres\n\nQ: Which region?\nA: Europe" }, { answered: "answer", answeredText: "Yes" }])).toEqual(["Which database?: Postgres · Region: Europe", "Yes"]);
  });
});

describe("what a tool is given", () => {
  it("shows field by field", () => {
    expect(detailsOf('{"to":"ana@example.com","count":2,"tags":["a","b"],"body":"One\\nTwo"}')).toEqual([{ name: "to", text: "ana@example.com" }, { name: "count", text: "2" }, { name: "tags", text: '["a","b"]' }, { name: "body", text: "One\nTwo" }]);
    expect(detailsOf('Gmail · Send email\n{"to":"ana"}')).toEqual([{ text: "Gmail · Send email" }, { name: "to", text: "ana" }]);
  });

  it("shows as much of it as the server kept", () => {
    expect(detailsOf('{"path":"/w/a.ts","edits":[{"old":"a","new":"b')).toEqual([{ name: "path", text: "/w/a.ts" }, { name: "edits", text: '[{"old":"a","new":"b"}]' }]);
    expect(detailsOf('{"body":"Hello\\')).toEqual([{ name: "body", text: "Hello" }]);
    expect(detailsOf('{"body":"Hello… [arguments truncated]')).toEqual([{ name: "body", text: "Hello" }, { text: "… [arguments truncated]" }]);
  });

  it("stays as it is when fields would not say every character of it", () => {
    for (const text of ['{"to":"ana","to":"eve"}', '{"to": "ana"}', '{"n":1.0}', '["a"]', "{ rm -rf ~; }", '{"to":"ana"} && rm -rf ~', ""]) expect(detailsOf(text)).toEqual([{ text }]);
  });
});
