import { describe, expect, it } from "vitest";

import { askKind } from "./ask-kind.ts";

const one = [{ question: "CSV or Excel?", options: [{ label: "CSV" }, { label: "Excel" }] }];

describe("askKind", () => {
  it("reads one question from a known question tool as a choice, whatever language it is in", () => {
    expect(askKind({ tool: "ask_user", asks: one })).toBe("choice");
    expect(askKind({ tool: "AskUserQuestion", asks: one })).toBe("choice");
    expect(askKind({ tool: "ask_user", summary: "¿Mando el informe al cliente?" })).toBe("choice");
  });

  it("gives the person what the request's shape says is theirs", () => {
    expect(askKind({ tool: "mcp", asks: one })).toBe("person");
    expect(askKind({ tool: "mcp__stripe", asks: one })).toBe("person");
    expect(askKind({ tool: "ask_user", asks: one, declinable: true })).toBe("person");
    expect(askKind({ tool: "ask_user", asks: one, requiresExplicitApproval: true })).toBe("person");
    expect(askKind({ tool: "ask_user", asks: [{ ...one[0]!, custom: false }] })).toBe("person");
    expect(askKind({ tool: "ask_user", asks: [...one, { question: "Which region?", options: [] }] })).toBe("person");
    expect(askKind({ tool: "ask_user", choices: ["Blue", "Green"] })).toBe("person");
    expect(askKind({ tool: "GMAIL_SEND_EMAIL" })).toBe("person");
    expect(askKind({ tool: "STRIPE_CREATE_PAYMENT" })).toBe("person");
    expect(askKind({ tool: "other", summary: "Run mcp_slack_post_message" })).toBe("person");
  });

  it("knows nothing of a tool that is not a question tool", () => {
    expect(askKind({ tool: "Pick an export format" })).toBe("unknown");
    expect(askKind({})).toBe("unknown");
  });
});
