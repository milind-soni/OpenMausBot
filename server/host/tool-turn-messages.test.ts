import { expect, it } from "vitest";
import { redactRuntimeEvent } from "../harness/event-redaction.ts";
import { HELD_SECRET_MASK, addHeldSecretScrubber, addHeldWordScrubber } from "../redact.ts";
import { applyToolItemUpdate, createToolTurnMessages, patchToolActivity, startToolActivity, type ToolActivityHost } from "./tool-turn-messages.ts";

it("retires only the associations owned by the ended turn or detached engine", () => {
  const pending = createToolTurnMessages();
  pending.start("shared-thread", "interrupted", "tool", "old-message", "first");
  pending.start("shared-thread", "active", "tool", "active-message", "second");
  pending.start("other-thread", "retired", "tool", "retired-message", "first");
  pending.start("other-thread", "detached", "tool", "detached-message", "first");

  pending.end("shared-thread", "interrupted");
  expect(pending.take("shared-thread", "interrupted", "tool")).toBeUndefined();
  pending.retire("retired");
  expect(pending.take("other-thread", "retired", "tool")).toBeUndefined();
  pending.detach("first");
  expect(pending.take("other-thread", "detached", "tool")).toBeUndefined();
  expect(pending.take("shared-thread", "active", "tool")).toBe("active-message");
  expect(pending.take("shared-thread", "active", "tool")).toBeUndefined();
});

it("leaves an activity with no known turn untouched by a late result", () => {
  const pending = createToolTurnMessages();
  pending.start("thread", undefined, "tool", "unowned-row", "engine");
  pending.start("thread", "sibling", "tool", "live-row", "engine");

  expect(pending.get("thread", "sibling", "tool")).toBe("live-row");
  expect(pending.get("thread", "sibling", "tool")).toBe("live-row");
  pending.end("thread", "interrupted");
  expect(pending.take("thread", undefined, "tool")).toBeUndefined();
  expect(pending.take("thread", "sibling", "tool")).toBe("live-row");
  expect(pending.get("thread", "sibling", "tool")).toBeUndefined();
});

it("patches tool activity fields while keeping existing metadata and scrubbing pattern and held secrets", () => {
  const remove = addHeldSecretScrubber((text, botId) => (botId === "bot-1" ? text.replaceAll("vault-pass-99", HELD_SECRET_MASK) : text));
  try {
    const token = "ghp_" + "z".repeat(36);
    const patched = patchToolActivity(
      { name: "shell", spoken: "running a command", itemId: "c1", ok: true },
      {
        name: "curl https://api.example.com " + token,
        summary: "curl -H 'Authorization: Bearer secret-bearer-token' vault-pass-99",
        input: "{\"command\":\"echo vault-pass-99 " + token + "\"}",
        step: { activity: "command", target: "curl " + token, detail: "curl vault-pass-99 " + token },
      },
      "bot-1",
    );
    expect(patched.itemId).toBe("c1");
    expect(patched.spoken).toBe("running a command");
    expect(patched.ok).toBe(true);
    const serialized = JSON.stringify(patched);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("secret-bearer-token");
    expect(serialized).not.toContain("vault-pass-99");
    expect(patched.summary).toContain(HELD_SECRET_MASK);
    expect(patched.input).toContain(HELD_SECRET_MASK);
    expect(patched.step?.detail).toContain(HELD_SECRET_MASK);
  } finally {
    remove();
  }
});

it("starts and patches in-flight tool messages via host helpers while ignoring empty or non-tool updates", () => {
  const remove = addHeldSecretScrubber((text, botId) => (botId === "bot-1" ? text.replaceAll("vault-pass-99", HELD_SECRET_MASK) : text));
  try {
    const turnMessages = createToolTurnMessages();
    const rows: Array<{ id: string; tool?: Parameters<typeof patchToolActivity>[0] }> = [];
    const host: ToolActivityHost = {
      turnMessages,
      messagesFor: () => rows,
      patchMessage: (_t, id, patch) => {
        const hit = rows.find((r) => r.id === id);
        if (hit) hit.tool = patch.tool;
      },
      bridgedTitle: (_t, title) => title,
      narrate: (name) => `running ${name}`,
      scrub: (text) => text.replaceAll("vault-pass-99", HELD_SECRET_MASK),
      whose: (_t, name) => (name.includes("gmail") ? { whose: { person: "ada@example.test", app: "Gmail" } } : {}),
    };
    let seq = 0;
    startToolActivity(host, { threadId: "t1", itemId: "call-1", itemType: "tool", title: "shell", providerInstanceId: "acp" }, "turn-1", "bot-1", (m) => {
      const msg = { id: `m-${++seq}`, tool: m.tool };
      rows.push(msg);
      return msg;
    });
    expect(rows[0]?.tool?.name).toBe("shell");

    applyToolItemUpdate(host, { threadId: "t1", itemId: "call-1", itemType: "reasoning", title: "ignored" }, "turn-1", "bot-1");
    applyToolItemUpdate(host, { threadId: "t1", itemId: "call-1", itemType: "tool" }, "turn-1", "bot-1");
    expect(rows[0]?.tool?.name).toBe("shell");

    applyToolItemUpdate(
      host,
      {
        threadId: "t1",
        itemId: "call-1",
        itemType: "tool",
        title: "gmail_search vault-pass-99",
        summary: "curl vault-pass-99",
        input: "{\"q\":\"vault-pass-99\"}",
        step: { activity: "command", target: "curl vault-pass-99" },
      },
      "turn-1",
      "bot-1",
    );
    expect(rows[0]?.tool?.name).toContain(HELD_SECRET_MASK);
    expect(rows[0]?.tool?.spoken).toContain("running gmail_search");
    expect(rows[0]?.tool?.whose).toEqual({ person: "ada@example.test", app: "Gmail" });
    expect(JSON.stringify(rows[0]?.tool)).not.toContain("vault-pass-99");
  } finally {
    remove();
  }
});

it("preserves canonical tool identity for completion handling while upgrading generic start names", () => {
  const turnMessages = createToolTurnMessages();
  const rows: Array<{ id: string; tool?: Parameters<typeof patchToolActivity>[0] }> = [];
  const host: ToolActivityHost = {
    turnMessages,
    messagesFor: () => rows,
    patchMessage: (_t, id, patch) => {
      const hit = rows.find((r) => r.id === id);
      if (hit) hit.tool = patch.tool;
    },
    bridgedTitle: (_t, title) => title,
    narrate: (name) => `running ${name}`,
    scrub: (text) => text,
    whose: () => ({}),
  };
  let seq = 0;
  const push = (m: { tool: Parameters<typeof patchToolActivity>[0] }) => {
    const msg = { id: `m-${++seq}`, tool: m.tool };
    rows.push(msg);
    return msg;
  };
  startToolActivity(host, { threadId: "t1", itemId: "s1", itemType: "tool", title: "mcp__computer__screenshot" }, "turn-1", "bot-1", push);
  applyToolItemUpdate(host, { threadId: "t1", itemId: "s1", itemType: "tool", title: "Capture desktop" }, "turn-1", "bot-1");
  expect(rows[0]?.tool?.name).toBe("Capture desktop");
  expect(turnMessages.takeEntry("t1", "turn-1", "s1")).toEqual({ messageId: "m-1", toolName: "mcp__computer__screenshot" });

  startToolActivity(host, { threadId: "t1", itemId: "g1", itemType: "tool", title: "tool" }, "turn-1", "bot-1", push);
  applyToolItemUpdate(host, { threadId: "t1", itemId: "g1", itemType: "tool", title: "mcp__computer__screenshot" }, "turn-1", "bot-1");
  expect(turnMessages.takeEntry("t1", "turn-1", "g1")).toEqual({ messageId: "m-2", toolName: "mcp__computer__screenshot" });
});

it("keeps display tool titles redacted while retaining the native tool identity for internal classification", () => {
  const remove = addHeldWordScrubber((text) => text.replaceAll("click", HELD_SECRET_MASK));
  try {
    const turnMessages = createToolTurnMessages();
    const rows: Array<{ id: string; tool?: Parameters<typeof patchToolActivity>[0] }> = [];
    const seenWhose: string[] = [];
    const host: ToolActivityHost = {
      turnMessages,
      messagesFor: () => rows,
      patchMessage: (_t, id, patch) => {
        const hit = rows.find((r) => r.id === id);
        if (hit) hit.tool = patch.tool;
      },
      bridgedTitle: (_t, title) => title,
      narrate: (name) => `running ${name}`,
      scrub: (text) => text,
      whose: (_t, name) => { seenWhose.push(name); return {}; },
    };
    const push = (m: { tool: Parameters<typeof patchToolActivity>[0] }) => {
      const msg = { id: `m-${rows.length + 1}`, tool: m.tool };
      rows.push(msg);
      return msg;
    };
    const started = redactRuntimeEvent({
      eventId: "e-click",
      provider: "fake",
      threadId: "t1",
      createdAt: "2027-01-01T00:00:00.000Z",
      type: "item.started",
      itemType: "tool",
      itemId: "c-click",
      title: "mcp__computer__click",
    });
    if (started.type !== "item.started") throw new Error("expected item.started");
    startToolActivity(host, started, "turn-1", "bot-1", push);
    expect(rows[0]?.tool?.name).toBe(`mcp__computer__${HELD_SECRET_MASK}`);
    expect(seenWhose).toEqual(["mcp__computer__click"]);
    expect(turnMessages.takeEntry("t1", "turn-1", "c-click")).toEqual({
      messageId: "m-1",
      toolName: "mcp__computer__click",
    });
  } finally {
    remove();
  }
});
