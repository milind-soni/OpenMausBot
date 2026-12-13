// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SubagentRecord } from "../../shared/subagents";
import type { Message } from "@/state/store";
import { noteTurnEvent, resetTurnLive } from "@/state/turn-status";
import { setAdvancedMode } from "@/lib/interface-mode";
import { ToolActivity } from "./ToolActivity";
import { SubagentBadge } from "./SubagentBadge";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;

const agents: SubagentRecord[] = [
  {
    agentId: "task-done", parentItemId: "parent", description: "Inspect the code", subagentType: "Explore", model: "haiku",
    prompt: "Inspect safely", status: "done", startedAt: 1_000, completedAt: 5_000,
    entries: [
      { kind: "text", text: "Child narration stays here" },
      { kind: "tool", itemId: "child-read", name: "Read", input: "src/app.ts", output: "file contents", ok: true },
    ],
    usage: { input: 120, output: 30 }, output: "Inspection report",
  },
  { agentId: "task-failed", parentItemId: "parent", description: "Plan the change", subagentType: "Plan", status: "failed", startedAt: 2_000, completedAt: 6_000, entries: [], output: "Plan failed" },
  { agentId: "task-running", parentItemId: "parent", description: "Keep looking", status: "running", startedAt: 3_000, entries: [] },
];

beforeEach(() => {
  setAdvancedMode(true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetTurnLive();
  setAdvancedMode(false);
  vi.useRealTimers();
});

describe("subagent activity", () => {
  it("expands parallel child records under the parent call, with status, elapsed, tokens and reports", () => {
    act(() => root.render(createElement(ToolActivity, { tool: { name: "Agent" }, live: true, subagents: agents })));
    expect(host.querySelector("[data-testid=subagent-mark]")?.textContent).toBe("2/3");
    const parent = host.querySelector<HTMLElement>("summary")!;
    act(() => parent.click());
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    const records = host.querySelectorAll<HTMLElement>("[data-testid=subagent-record]");
    expect([...records].map((record) => record.dataset.status)).toEqual(["done", "failed", "running"]);

    const done = records[0]!;
    act(() => done.querySelector("summary")!.click());
    expect(done.querySelector("summary")!.getAttribute("aria-label")).toContain("Inspect the code · Done");
    expect(done.textContent).toContain("Inspect safely");
    expect(done.textContent).toContain("Child narration stays here");
    expect(done.textContent).toContain("src/app.ts");
    expect(done.textContent).toContain("file contents");
    expect(done.textContent).toContain("120 input · 30 output tokens");
    expect(done.textContent).toContain("Inspection report");
    expect(done.textContent).toContain("4s");
    expect(records[1]!.textContent).toContain("Plan failed");
    expect(records[2]!.textContent).toContain("No activity recorded yet.");
  });

  it("counts only the sidebar thread's current turn", () => {
    const messages: Message[] = [
      ...agents.map((subagent) => ({ id: subagent.agentId, at: subagent.startedAt, role: "bot" as const, kind: "subagent" as const, turnId: "turn-current", subagent })),
      { id: "old", at: 1, role: "bot", kind: "subagent", turnId: "turn-old", subagent: { ...agents[0]!, agentId: "old" } },
    ];
    noteTurnEvent({ eventId: "start", provider: "claudeAgent", threadId: "thread", turnId: "turn-current", createdAt: "2026-01-01T00:00:00.000Z", type: "turn.started" });
    act(() => root.render(createElement(SubagentBadge, { messages, threadId: "thread" })));
    expect(host.querySelector("[data-testid=subagent-mark]")?.textContent).toBe("2/3");
    expect(host.querySelector("[data-testid=subagent-mark]")?.getAttribute("aria-label")).toBe("2/3 subagents");
  });

  it("keeps model and token usage in Advanced mode", () => {
    setAdvancedMode(false);
    act(() => root.render(createElement(ToolActivity, { tool: { name: "Agent" }, subagents: [agents[0]!] })));
    expect(host.textContent).not.toContain("haiku");
    expect(host.textContent).not.toContain("120 input · 30 output tokens");
    setAdvancedMode(true);
    act(() => root.render(createElement(ToolActivity, { tool: { name: "Agent" }, subagents: [agents[0]!] })));
    expect(host.textContent).toContain("haiku");
    expect(host.textContent).toContain("120 input · 30 output tokens");
  });
});
