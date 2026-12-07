import { describe, expect, it } from "vitest";

import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { WireMessage as Message } from "../../shared/wire.ts";
import { createConnectCardSettle, settleOpenConnectCards, settleRoutineAppAsks } from "./connect-card-settle.ts";

const NOW = Date.parse("2026-11-12T10:00:00Z");
const card = (id: string, connector: Partial<ConnectorCardData>): Message => ({
  id, role: "bot", kind: "connector", text: "", at: NOW,
  connector: { slug: "instagram", label: "Instagram", description: "", status: "required", resumeKey: `key-${id}`, ...connector },
} as Message);

function harness(threads: Record<string, Message[]>) {
  const resumed: Array<[string, string]> = [];
  const deps = {
    threadsWithCards: () => Object.keys(threads),
    messagesFor: (threadId: string) => threads[threadId] ?? [],
    patchMessage: (threadId: string, messageId: string, patch: Partial<Message>) => {
      const list = threads[threadId]!;
      const at = list.findIndex((message) => message.id === messageId);
      list[at] = { ...list[at]!, ...patch };
    },
    resume: (threadId: string, resumeKey: string) => { resumed.push([threadId, resumeKey]); },
    now: () => NOW,
  };
  const status = (threadId: string, id: string) => threads[threadId]!.find((message) => message.id === id)!.connector!.status;
  return { deps, resumed, status };
}

describe("reconnecting an app settles older open connect cards for it", () => {
  it("marks an older run's open card for the same app connected and lets its parked work carry on", () => {
    const h = harness({ "old-run": [card("a", { status: "authorizing" })], "other-app": [card("b", { slug: "gmail", label: "Gmail" })] });
    expect(settleOpenConnectCards(h.deps, "Instagram")).toBe(1);
    expect(h.status("old-run", "a")).toBe("connected");
    expect(h.status("other-app", "b")).toBe("required");
    expect(h.resumed).toEqual([["old-run", "key-a"]]);
  });

  it("leaves a card older than a week even when the same conversation has a newer one", () => {
    const h = harness({ t: [{ ...card("old", {}), at: NOW - 8 * 24 * 60 * 60_000 }, card("new", {})] });
    expect(settleOpenConnectCards(h.deps, "instagram")).toBe(1);
    expect(h.status("t", "old")).toBe("required");
    expect(h.status("t", "new")).toBe("connected");
    expect(h.resumed).toEqual([["t", "key-new"]]);
  });

  it("only settles cards for that same account", () => {
    const h = harness({ t: [card("work", { alias: "Work" }), card("plain", {}), card("home", { alias: "home" })] });
    expect(settleOpenConnectCards(h.deps, "instagram", " work ")).toBe(1);
    expect([h.status("t", "work"), h.status("t", "plain"), h.status("t", "home")]).toEqual(["connected", "required", "required"]);
  });

  it("leaves cards the person closed, stopped or already finished, and MCP sign-in cards", () => {
    const h = harness({ t: [
      card("dismissed", { dismissed: true }), card("superseded", { superseded: true }), card("stopped", { stopped: true }),
      card("resumed", { resumed: true }), card("mcp", { source: "mcp" }), card("done", { status: "connected" }),
    ] });
    expect(settleOpenConnectCards(h.deps, "instagram")).toBe(0);
    expect(h.resumed).toEqual([]);
  });

  it("resumes each request once even when it had several cards for the app", () => {
    const h = harness({ t: [card("one", { resumeKey: "k" }), card("two", { resumeKey: "k", status: "failed", error: "Connection expired" })] });
    expect(settleOpenConnectCards(h.deps, "instagram")).toBe(2);
    expect(h.resumed).toEqual([["t", "k"]]);
  });

  it("settles from what Settings reads once an app or an account is active, and nothing for one still pending", () => {
    const h = harness({ t: [card("plain", {}), card("work", { alias: "work" }), card("gmail", { slug: "gmail", label: "Gmail" }), card("drive", { slug: "googledrive", label: "Drive" })] });
    createConnectCardSettle(h.deps).services({
      instagram: { connected: true, accounts: [{ alias: "work", status: "ACTIVE" }] },
      gmail: { connected: false, accounts: [{ status: "INITIATED" }] },
      googledrive: undefined,
    });
    expect(["plain", "work", "gmail", "drive"].map((id) => h.status("t", id))).toEqual(["connected", "connected", "required", "required"]);
  });
});

describe("connecting an app settles a routine's question that asked for it", () => {
  const APPS = [{ slug: "gmail", label: "Gmail" }, { slug: "googlesheets", label: "Google Sheets" }, { slug: "github", label: "GitHub" }];
  const WEEK = 7 * 24 * 60 * 60_000;
  const ask = (id: string, text: string, extra: Record<string, unknown> = {}, at = NOW): Message => ({
    id, role: "bot", kind: "text", text, at,
    automation: { routineId: "r", runId: `run-${id}`, name: "Inbox", trigger: "schedule", executionThreadId: "x", scheduledFor: 1, needsYou: true, ...extra },
  } as Message);
  const asking = (threads: Record<string, Message[]>) => Object.values(threads).flatMap((list) => list.filter((m) => m.automation?.needsYou).map((m) => m.id)).sort();

  it("settles a question naming the app once every app it names is connected, and leaves the rest", async () => {
    const threads = {
      a: [ask("both", "Please reconnect Gmail and Google Sheets."), ask("other", "Reconnect GitHub?"), ask("copy", "Reconnect Gmail", { copyOf: "w" })],
      b: [ask("old", "Reconnect gmail.", {}, NOW - WEEK - 1), ask("unnamed", "Which folder?")],
    };
    const h = harness(threads);
    const asked: string[][] = [];
    const connected = async (slugs: string[]) => { asked.push(slugs); return new Set(slugs.filter((slug) => slug !== "github")); };
    expect(await settleRoutineAppAsks({ ...h.deps, apps: APPS, connected }, ["GMAIL"])).toBe(1);
    expect(asked).toEqual([["gmail", "googlesheets"]]);
    expect(asking(threads)).toEqual(["copy", "old", "other", "unnamed"]);
  });

  it("keeps a question open while another app it names is still not connected", async () => {
    const threads = { a: [ask("both", "Reconnect Gmail and Google Sheets")] };
    const h = harness(threads);
    expect(await settleRoutineAppAsks({ ...h.deps, apps: APPS, connected: async () => new Set(["gmail"]) }, ["gmail"])).toBe(0);
    expect(asking(threads)).toEqual(["both"]);
  });

  it("does not read a word that only contains an app's name as asking for it", async () => {
    const threads = { a: [ask("x", "Check the gmailbox export")] };
    const h = harness(threads);
    let read = false;
    expect(await settleRoutineAppAsks({ ...h.deps, apps: APPS, connected: async () => { read = true; return new Set(["gmail"]); } }, ["gmail"])).toBe(0);
    expect(read).toBe(false);
  });

  it("settles a question still held behind a busy chat once every app it names is connected", async () => {
    const h = harness({});
    const settled: string[] = [];
    const held = { asks: () => [{ runId: "run-g", text: "Reconnect Gmail?" }, { runId: "run-x", text: "Reconnect Gmail and GitHub?" }, { runId: "run-n", text: "Which folder?" }], settle: (runId: string) => settled.push(runId) };
    await settleRoutineAppAsks({ ...h.deps, apps: APPS, connected: async () => new Set(["gmail"]), held }, ["gmail"]);
    expect(settled).toEqual(["run-g"]);
  });

  it("settles a held question its chat wrote while the connection was read", async () => {
    const threads: Record<string, Message[]> = { a: [] };
    const h = harness(threads);
    const settled: string[] = [];
    const held = { asks: () => [{ runId: "run-w", text: "Reconnect Gmail?" }], settle: (runId: string) => settled.push(runId) };
    const connected = async () => { threads.a!.push(ask("w", "Reconnect Gmail?")); return new Set(["gmail"]); };
    expect(await settleRoutineAppAsks({ ...h.deps, apps: APPS, connected, held }, ["gmail"])).toBe(1);
    expect(settled).toEqual(["run-w"]);
    expect(asking(threads)).toEqual([]);
  });

  it("settles from the card check and from what Settings reads", async () => {
    const threads = { a: [ask("g", "Reconnect Gmail")], b: [ask("s", "Reconnect Google Sheets")] };
    const h = harness(threads);
    const settle = createConnectCardSettle({ ...h.deps, routineAsks: { apps: APPS, connected: async (slugs) => new Set(slugs) } });
    settle.card("gmail");
    await new Promise((resolve) => setImmediate(resolve));
    expect(asking(threads)).toEqual(["s"]);
    settle.services({ googlesheets: { connected: true }, github: { connected: false } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(asking(threads)).toEqual([]);
  });
});
