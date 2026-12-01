import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { recordMemoryChange } from "./memory-journal.ts";
import { deliverMemoryNote, forgetMemoryConnectors, memoryConnectorTargets, noteFromEntry, notifyMemoryChange } from "./memory-connectors.ts";

const servers: Array<ReturnType<typeof createServer>> = [];
const received: Array<{ path: string; auth?: string; body: any }> = [];

async function sink(status = 202): Promise<string> {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    received.push({ path: req.url ?? "", ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: raw ? JSON.parse(raw) : null });
    res.writeHead(status).end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function writeConnectors(value: unknown): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ memoryConnectors: value }));
  forgetMemoryConnectors();
}

afterEach(async () => {
  received.length = 0;
  forgetMemoryConnectors();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("memory connector targets", () => {
  it("keeps only rows this bot opted in to, and puts hindsight on its retain call", () => {
    const raw = [
      { kind: "hindsight", url: "https://memory.example/", token: "t", bots: { b1: "bank-one" } },
      { kind: "webhook", url: "https://hooks.example/memory", bots: { b2: "other" } },
      { kind: "webhook", url: "https://hooks.example/", bots: { b1: "  " } },
      { kind: "elsewhere", url: "https://x.example/", bots: { b1: "bank" } },
      { kind: "webhook", url: "ftp://x.example/", bots: { b1: "bank" } },
      "not an object",
    ];
    expect(memoryConnectorTargets(raw, "b1")).toEqual([{ kind: "hindsight", url: "https://memory.example/v1/default/banks/bank-one/memories", token: "t", bank: "bank-one" }]);
  });

  it("keeps a webhook's own path and builds the documented Hindsight retain call", () => {
    expect(memoryConnectorTargets([{ kind: "webhook", url: "https://hooks.example/memory/", bots: { b1: "bank" } }], "b1"))
      .toEqual([{ kind: "webhook", url: "https://hooks.example/memory/", bank: "bank" }]);
    expect(memoryConnectorTargets([{ kind: "hindsight", url: "https://memory.example/base?key=v", bots: { b1: "team/bank" } }], "b1"))
      .toEqual([{ kind: "hindsight", url: "https://memory.example/base/v1/default/banks/team%2Fbank/memories?key=v", bank: "team/bank" }]);
  });

  it("never sends a token over plain http to another machine", () => {
    expect(memoryConnectorTargets([{ kind: "webhook", url: "http://hooks.example/m", token: "t", bots: { b1: "bank" } }], "b1")).toEqual([]);
    expect(memoryConnectorTargets([{ kind: "webhook", url: "http://127.0.0.1:9/m", token: "t", bots: { b1: "bank" } }], "b1"))
      .toEqual([{ kind: "webhook", url: "http://127.0.0.1:9/m", token: "t", bank: "bank" }]);
  });
});

describe("delivering one note", () => {
  it("posts the added lines with the bank, and takes a refusal as a result rather than an error", async () => {
    const url = await sink();
    const note = noteFromEntry({ id: "e1", botId: "b1", path: "MEMORY.md", at: 5, diff: "--- a/MEMORY.md\n+++ b/MEMORY.md\n+Tea is out\n+Coffee is in\n" });
    await expect(deliverMemoryNote({ kind: "webhook", url, bank: "bank", token: "t" }, note)).resolves.toBe(true);
    expect(received[0]).toMatchObject({ auth: "Bearer t", body: { bank: "bank", content: "Tea is out\nCoffee is in", metadata: { botId: "b1", path: "MEMORY.md", id: "e1" } } });

    const refusing = await sink(503);
    await expect(deliverMemoryNote({ kind: "webhook", url: refusing, bank: "bank" }, note)).resolves.toBe(false);
    await expect(deliverMemoryNote({ kind: "webhook", url: "http://127.0.0.1:9/gone", bank: "bank" }, note)).resolves.toBe(false);
  });

  it("retains through the documented Hindsight call", async () => {
    const url = await sink();
    const target = memoryConnectorTargets([{ kind: "hindsight", url, bots: { b1: "bank one" } }], "b1")[0]!;
    const note = { id: "e4", botId: "b1", path: "MEMORY.md", at: 8, content: "Tea is out" };
    await expect(deliverMemoryNote(target, note)).resolves.toBe(true);
    expect(received[0]!.path).toBe("/v1/default/banks/bank%20one/memories");
    expect(received[0]!.body).toEqual({ items: [{ content: "Tea is out", metadata: { botId: "b1", path: "MEMORY.md", id: "e4", at: "8" } }] });
  });

  it("keeps an added line that starts with ++, which a file header never follows", () => {
    const note = noteFromEntry({ id: "e5", botId: "b1", path: "MEMORY.md", at: 9, diff: "--- a/MEMORY.md\n+++ b/MEMORY.md\n@@ -1,1 +1,2 @@\n+keep\n+++i\n" });
    expect(note.content).toBe("keep\n++i");
  });

  it("sends nothing for a change that only removed lines", async () => {
    const url = await sink();
    const note = noteFromEntry({ id: "e2", botId: "b1", path: "MEMORY.md", at: 6, diff: "-old line\n" });
    await expect(deliverMemoryNote({ kind: "webhook", url, bank: "bank" }, note)).resolves.toBe(false);
    expect(received).toEqual([]);
  });
});

describe("a committed journal change", () => {
  it("reaches the bot's connector, and an upkeep or a delete does not", async () => {
    const url = await sink();
    writeConnectors([{ kind: "webhook", url, bots: { "connector-bot": "bank" } }]);
    const change = (actor: "bot" | "upkeep" | "person") => recordMemoryChange("connector-bot", { path: "MEMORY.md", actor, via: "turn", before: null, after: `${actor} note\n` });

    change("upkeep");
    expect(received).toEqual([]);
    change("bot");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.body).toMatchObject({ bank: "bank", content: "bot note" });

    recordMemoryChange("connector-bot", { path: "MEMORY.md", actor: "bot", via: "turn", before: "bot note\n", after: null });
    change("person");
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]!.body.content).toBe("person note");
  });
});

describe("notifyMemoryChange", () => {
  it("does nothing when no bot opted in", async () => {
    const url = await sink();
    writeConnectors([{ kind: "webhook", url, bots: { someone: "bank" } }]);
    notifyMemoryChange({ id: "e3", botId: "nobody", path: "MEMORY.md", at: 7, diff: "+x\n", actor: "bot", kind: "edited" });
    expect(received).toEqual([]);
  });
});
