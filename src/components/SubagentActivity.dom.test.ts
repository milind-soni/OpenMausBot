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
    expect(done.querySelector("[data-testid=subagent-entries]")).toBeNull();
    expect(records[1]!.textContent).not.toContain("Plan failed");
    expect(records[2]!.textContent).not.toContain("No activity recorded yet.");

    act(() => done.querySelector("summary")!.click());
    expect(done.querySelector("summary")!.getAttribute("aria-label")).toContain("Inspect the code · Done");
    expect(done.textContent).toContain("Inspect safely");
    expect(done.textContent).toContain("Child narration stays here");
    expect(done.textContent).toContain("src/app.ts");
    expect(done.textContent).toContain("file contents");
    expect(done.textContent).toContain("120 input · 30 output tokens");
    expect(done.textContent).toContain("Inspection report");
    expect(done.textContent).toContain("4s");

    act(() => records[1]!.querySelector("summary")!.click());
    expect(records[1]!.textContent).toContain("Plan failed");
    act(() => records[2]!.querySelector("summary")!.click());
    expect(records[2]!.textContent).toContain("No activity recorded yet.");
  });

  it("defers mounting closed record details until expanded and unmounts them on collapse", () => {
    const heavy: SubagentRecord = {
      agentId: "task-heavy", parentItemId: "parent", description: "Audit full repository", subagentType: "Explore", model: "sonnet",
      prompt: "Audit every module", status: "running", startedAt: 1_000,
      entries: Array.from({ length: 500 }, (_, i) => i % 2 === 0
        ? { kind: "text" as const, text: `Step ${i}` }
        : { kind: "tool" as const, itemId: `tool-${i}`, name: "Read", input: `file-${i}.ts`, output: `contents-${i}`, ok: true }),
      liveText: "Streaming live status",
      output: "Final audit summary",
    };
    act(() => root.render(createElement(ToolActivity, { tool: { name: "Agent" }, live: true, subagents: [heavy] })));
    const record = host.querySelector<HTMLElement>("[data-testid=subagent-record]")!;
    expect(record.querySelector("summary")?.textContent).toContain("Audit full repository");
    expect(record.querySelector("[data-testid=subagent-entries]")).toBeNull();
    expect(record.querySelectorAll("[data-testid=subagent-tool]")).toHaveLength(0);
    expect(record.querySelector("[data-testid=subagent-live-text]")).toBeNull();
    expect(record.textContent).not.toContain("Audit every module");
    expect(record.textContent).not.toContain("Final audit summary");

    act(() => record.querySelector("summary")!.click());
    expect(record.querySelector("[data-testid=subagent-entries]")).not.toBeNull();
    expect(record.querySelectorAll("[data-testid=subagent-tool]")).toHaveLength(250);
    expect(record.querySelector("[data-testid=subagent-live-text]")?.textContent).toBe("Streaming live status");
    expect(record.textContent).toContain("Audit every module");
    expect(record.textContent).toContain("Final audit summary");

    act(() => record.querySelector("summary")!.click());
    expect(record.querySelector("[data-testid=subagent-entries]")).toBeNull();
    expect(record.querySelectorAll("[data-testid=subagent-tool]")).toHaveLength(0);
    expect(record.querySelector("[data-testid=subagent-live-text]")).toBeNull();
    expect(record.textContent).not.toContain("Audit every module");
    expect(record.textContent).not.toContain("Final audit summary");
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
    const recordSummary = host.querySelector<HTMLElement>("[data-testid=subagent-record] summary")!;
    act(() => recordSummary.click());
    expect(host.textContent).not.toContain("haiku");
    expect(host.textContent).not.toContain("120 input · 30 output tokens");
    act(() => setAdvancedMode(true));
    expect(host.textContent).toContain("haiku");
    expect(host.textContent).toContain("120 input · 30 output tokens");
  });

  it("lazy-loads omitted subagent entries only when expanded and retries after a failed fetch", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        entries: [{ kind: "text", text: "Fetched child entry" }],
        omittedEntries: 2,
      }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const lazy = {
        ...agents[0]!,
        entries: [],
        entryCount: 1,
        messageId: "msg-sub-1",
      };
      act(() => root.render(createElement(ToolActivity, {
        tool: { name: "Agent" },
        source: { threadId: "th-1", messageId: "msg-tool-1" },
        subagents: [lazy],
      })));
      expect(fetchMock).not.toHaveBeenCalled();

      const summary = host.querySelector<HTMLElement>("[data-testid=subagent-record] summary")!;
      await act(async () => { summary.click(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/threads/th-1/messages/msg-sub-1/subagent");
      expect(host.textContent).toContain("Could not load subagent activity");

      // Close and reopen to retry.
      await act(async () => { summary.click(); });
      await act(async () => { summary.click(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(host.textContent).toContain("Fetched child entry");
      expect(host.textContent).toContain("2 earlier entries omitted");
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
        .mockRejectedValueOnce(new Error("refresh failed"));
      const updated = { ...lazy, entryRevision: 2 };
      await act(async () => { root.render(createElement(ToolActivity, {
        tool: { name: "Agent" },
        source: { threadId: "th-1", messageId: "msg-tool-1" },
        subagents: [updated],
      })); });
      for (const entryRevision of [3, 4]) {
        await act(async () => { root.render(createElement(ToolActivity, {
          tool: { name: "Agent" },
          source: { threadId: "th-1", messageId: "msg-tool-1" },
          subagents: [{ ...updated, entryRevision }],
        })); });
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(host.textContent).toContain("Fetched child entry");
      await act(async () => {
        finish(new Response(JSON.stringify({ entries: [{ kind: "text", text: "Slow response" }] }),
          { headers: { "content-type": "application/json" } }));
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(host.textContent).toContain("Could not load subagent activity");
      expect(host.textContent).toContain("Slow response");
      fetchMock.mockRejectedValueOnce(new Error("different message"));
      await act(async () => { root.render(createElement(ToolActivity, {
        tool: { name: "Agent" },
        source: { threadId: "th-1", messageId: "msg-tool-1" },
        subagents: [{ ...updated, messageId: "msg-sub-2" }],
      })); });
      expect(host.textContent).not.toContain("Slow response");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
