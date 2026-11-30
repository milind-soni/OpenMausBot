import { describe, expect, it } from "vitest";

import { draftWorkflow } from "./draft.ts";
import { workflowSchema } from "./format.ts";
import type { RunMessage } from "./layers.ts";
import {
  dedupeEvents, isSecretField, isSensitivePage, normalizeTrace, traceToRunMessages,
  type RecordedEvent, type RecordedTrace,
} from "./record.ts";

const traceOf = (events: unknown[], extra: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => normalizeTrace({ ...extra, events }, options);
const toolNames = (messages: RunMessage[]) => messages.filter((message) => message.tool).map((message) => message.tool!.name);

describe("traceToRunMessages", () => {
  it("maps each step to the browser tool draftWorkflow already understands", () => {
    const trace = traceOf([
      { kind: "navigation", at: 1, url: "https://mail.example.com/compose" },
      { kind: "click", at: 2, selector: "#new", role: "button", name: "New message" },
      { kind: "fill", at: 3, selector: "input[name=to]", field: "email to", value: "priya@example.com" },
      { kind: "select", at: 4, selector: "select#priority", values: ["high"] },
      { kind: "screen-frame", at: 5, data: "AAAA" },
      { kind: "navigation", at: 6, url: "https://mail.example.com/sent" },
    ], { intent: "Send the invoice" });
    const messages = traceToRunMessages(trace);
    expect(messages[0]).toMatchObject({ role: "user", kind: "text", text: "Send the invoice" });
    expect(toolNames(messages)).toEqual([
      "mcp__browser__agent_browser_navigate",
      "mcp__browser__agent_browser_click",
      "mcp__browser__agent_browser_fill",
      "mcp__browser__agent_browser_select",
      "mcp__browser__agent_browser_navigate",
    ]);
    expect(messages[2]!.tool!.input).toBe(JSON.stringify({ selector: "#new" }));
    expect(messages[3]!.tool!.input).toBe(JSON.stringify({ selector: "input[name=to]", text: "priya@example.com" }));
    expect(messages[4]!.tool!.input).toBe(JSON.stringify({ selector: "select#priority", values: ["high"] }));
  });

  it("orders by time, keeps equal times in input order, and de-duplicates observations and repeats", () => {
    const trace = traceOf([
      { kind: "click", at: 30, selector: "#second" },
      { kind: "navigation", at: 10, url: "https://example.com/a" },
      { kind: "navigation", at: 10, url: "https://example.com/a" },
      { kind: "click", at: 20, selector: "#first" },
      { kind: "click", at: 20, selector: "#first" },
      { kind: "screen-frame", at: 21, data: "A" },
      { kind: "screen-frame", at: 22, data: "B" },
    ]);
    expect(trace.events.map((event) => event.kind === "navigation" ? event.url : "selector" in event ? event.selector ?? event.kind : event.kind)).toEqual([
      "https://example.com/a", "#first", "screen-frame", "#second",
    ]);
    // A run of frames keeps only the newest.
    expect(trace.events.filter((event) => event.kind === "screen-frame")).toHaveLength(1);
  });

  it("needs no intent: a generic ask still drafts a workflow", () => {
    const trace = traceOf([
      { kind: "navigation", at: 1, url: "https://example.com/form" },
      { kind: "click", at: 2, selector: "#save" },
      { kind: "click", at: 3, selector: "#confirm" },
    ]);
    const messages = traceToRunMessages(trace, { ask: "Save the form" });
    expect(messages[0]!.text).toBe("Save the form");
    const draft = draftWorkflow(messages);
    expect(draft).not.toBeNull();
    expect(workflowSchema.safeParse(draft!.workflow).success).toBe(true);
  });
});

describe("secrets", () => {
  it("knows secret fields and passkey or one-time-code pages", () => {
    expect(isSecretField("password")).toBe(true);
    expect(isSecretField("autocomplete one-time-code")).toBe(true);
    expect(isSecretField("email to")).toBe(false);
    expect(isSensitivePage("https://id.example.com/passkey")).toBe(true);
    expect(isSensitivePage("https://id.example.com/otp")).toBe(true);
    expect(isSensitivePage("https://mail.example.com/otp-history")).toBe(false);
  });

  it("masks a secret fill and redacts a token in a URL, including what the draft saves", () => {
    const token = `sk-ant-${"a".repeat(40)}`;
    const trace = traceOf([
      { kind: "navigation", at: 1, url: `https://example.com/callback?key=${token}` },
      { kind: "fill", at: 2, selector: "#pw", field: "password", value: "hunter2" },
      { kind: "fill", at: 3, selector: "#token", field: "api key", value: token },
      { kind: "click", at: 4, selector: "#save" },
    ]);
    const saved = JSON.stringify(trace);
    expect(saved).not.toContain("hunter2");
    expect(saved).not.toContain(token);
    expect(saved).not.toContain("aaaaaaaaaaaaaaaa");
    const messages = traceToRunMessages(trace);
    expect(JSON.stringify(messages)).not.toContain("hunter2");
    const draft = draftWorkflow(messages)!;
    expect(JSON.stringify(draft.workflow)).not.toContain("hunter2");
    expect(JSON.stringify(draft.workflow)).not.toContain(token);
  });

  it("drops a passkey or one-time-code page unless asked to keep it", () => {
    const events = [
      { kind: "navigation", at: 1, url: "https://id.example.com/login" },
      { kind: "navigation", at: 2, url: "https://id.example.com/otp" },
      { kind: "click", at: 3, url: "https://id.example.com/otp", selector: "#code" },
      { kind: "navigation", at: 4, url: "https://mail.example.com/inbox" },
    ];
    expect(traceOf(events).events.map((event) => ("url" in event ? event.url : undefined))).toEqual([
      "https://id.example.com/login", "https://mail.example.com/inbox",
    ]);
    expect(traceOf(events, {}, { includeSensitive: true }).events).toHaveLength(4);
  });
});

describe("caps", () => {
  const many = (count: number): RecordedEvent[] =>
    Array.from({ length: count }, (_, index) => ({ kind: "click", at: index, selector: `#b${index}` }));

  it("caps actions and frames, and says it truncated", () => {
    const events = [
      ...many(3),
      { kind: "screen-frame", at: 10_000, data: "AAAA" },
      { kind: "click", at: 11_000, selector: "#mid" },
      { kind: "screen-frame", at: 12_000, data: "BBBB" },
      { kind: "click", at: 13_000, selector: "#late" },
      { kind: "screen-frame", at: 14_000, data: "CCCC" },
    ];
    const trace = normalizeTrace({ events }, { maxEvents: 3, maxFrames: 2 });
    expect(trace.events.filter((event) => event.kind === "click")).toHaveLength(3);
    expect(trace.events.filter((event) => event.kind === "screen-frame")).toHaveLength(2);
    expect(trace.truncated).toBe(true);
  });

  it("drops frames before actions when bytes run out", () => {
    const frame = { kind: "screen-frame", at: 0, data: "A".repeat(5_000) };
    const trace = normalizeTrace({ events: [frame, ...many(4)] }, { maxBytes: 3_000 });
    expect(trace.events.some((event) => event.kind === "screen-frame")).toBe(false);
    expect(trace.events).toHaveLength(4);
    expect(trace.truncated).toBe(true);
  });

  it("clips a value that is too long", () => {
    const trace = traceOf([{ kind: "fill", at: 0, selector: "#note", value: "x".repeat(10_000) }]);
    expect(trace.events[0]!.kind === "fill" && trace.events[0]!.value.length).toBe(4_000);
  });
});

describe("dedupeEvents", () => {
  it("collapses only neighbours, not a repeated step later in the run", () => {
    const events: RecordedTrace["events"] = [
      { kind: "click", at: 1, selector: "#a" },
      { kind: "click", at: 2, selector: "#a" },
      { kind: "fill", at: 3, selector: "#b", value: "x" },
      { kind: "click", at: 4, selector: "#a" },
    ];
    expect(dedupeEvents(events).map((event) => event.at)).toEqual([1, 3, 4]);
  });
});
