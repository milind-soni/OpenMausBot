import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OutboundHoldBot } from "../outbound-hold.ts";
import type { MeetingEngine, SpeechGrant } from "./engine.ts";
import { createMeetings, type MeetingDeps } from "./manager.ts";
import { createMeetingRoutes } from "./routes.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  cleanup.push(async () => {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections(); await stopped;
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP listener");
  return `http://127.0.0.1:${address.port}`;
}

async function harness(stage: "grant" | "computer") {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-meeting-cancel-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const ready = deferred<void>();
  const grant = deferred<SpeechGrant>();
  const computer = deferred<{ boxId: string }>();
  const computerFor = vi.fn(async () => {
    if (stage === "computer") { ready.resolve(); return computer.promise; }
    return { boxId: "bx_fixture" };
  });
  const engine: MeetingEngine = {
    join: vi.fn(async () => {}),
    events: vi.fn(async () => ({ alive: false, events: [
      { seq: 1, at: 1_000, type: "phase" as const, phase: "in_meeting" as const },
      { seq: 2, at: 2_000, type: "ended" as const, reason: "meeting_ended" as const },
    ] })),
    leave: vi.fn(async () => {}), chatSend: vi.fn(async () => {}), supply: vi.fn(async () => {}), heard: vi.fn(async () => {}),
  };
  const phases: string[] = [];
  const deps: MeetingDeps = {
    dataDir, engine, computerFor,
    speech: () => ({ kind: "eleven", grant: async () => {
      if (stage === "grant") { ready.resolve(); return grant.promise; }
      return { kind: "eleven", token: "fixture-single-use" };
    } }),
    computer: () => ({ run: async () => ({ ok: true, stdout: "", stderr: "" }), start: async () => ({ ok: true }) }),
    touch: () => {}, card: { show: () => "card", update: (record) => { phases.push(record.phase); } },
    say: () => {}, followUp: async () => {}, log: () => {},
  };
  const meetings = createMeetings(deps);
  cleanup.push(() => meetings.close());
  const routes = createMeetingRoutes({
    meetings: () => meetings, computerOwner: () => "bot", personName: () => "Person", sendsFreely: () => false,
    outbound: () => ({ hold: async () => ({ ok: true, approved: true }), beforeDispatch: () => {} }),
    markOutside: () => {}, folder: () => null, postNotes: async () => null, createRoutine: () => "", dateLine: () => "",
  });
  const server = createServer((req, res) => {
    void routes.internal({
      method: req.method ?? "", path: req.url ?? "", res, bot: { id: "bot", name: "Ada" } as OutboundHoldBot,
      threadId: "thread", active: () => true,
      readBody: async () => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk)); return JSON.parse(Buffer.concat(chunks).toString()); },
      json: (response, status, value) => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value)); },
    }).catch((error: unknown) => res.destroy(error instanceof Error ? error : undefined));
  });
  const url = await listen(server);
  const request = async (action: string, body: Record<string, unknown>) => {
    const response = await fetch(`${url}/api/internal/meetings/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const reply = await response.json() as { text?: string; error?: string };
    expect(response.status, JSON.stringify(reply)).toBe(200);
    return reply;
  };
  const begin = async () => {
    const reply = await request("join", { link: "https://meet.google.com/abc-defg-hij" });
    const id = /^meeting_id ([\w-]+)\./.exec(reply.text ?? "")?.[1];
    if (!id) throw new Error(`No meeting ID: ${JSON.stringify(reply)}`);
    await ready.promise;
    return id;
  };
  const release = async () => {
    if (stage === "grant") grant.resolve({ kind: "eleven", token: "fixture-single-use" });
    else computer.resolve({ boxId: "bx_fixture" });
    // All later fixture engine operations resolve immediately; let the production begin continuation finish.
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const saved = () => JSON.parse(readFileSync(join(dataDir, "meetings", "meetings.json"), "utf8")).meetings;
  return { begin, release, request, saved, meetings, engine, computerFor, phases };
}

describe("leaving a meeting during startup", () => {
  it.each(["grant", "computer"] as const)("does not restart a left meeting when its pending %s preparation completes", async (stage) => {
    const h = await harness(stage);
    const id = await h.begin();
    expect(h.meetings.record(id)?.phase).toBe("starting");
    await h.request("leave", { meeting_id: id });
    expect(h.saved()).toEqual([expect.objectContaining({ id, phase: "ended", endReason: "left", notes: "none" })]);
    await h.release();
    expect(h.engine.join).not.toHaveBeenCalled();
    expect(h.engine.events).not.toHaveBeenCalled();
    if (stage === "grant") expect(h.computerFor).not.toHaveBeenCalled();
    expect(h.meetings.keepsAwake("bot")).toBe(false);
    expect(h.phases).toEqual(["ended"]);
    expect(h.saved()).toEqual([expect.objectContaining({ id, phase: "ended", endReason: "left", notes: "none" })]);
    expect((await h.request("status", { meeting_id: id })).text).toContain("ended after");
  });

  it("still starts and follows a meeting when preparation finishes without a leave request", async () => {
    const h = await harness("computer");
    const id = await h.begin();
    await h.release();
    expect(h.engine.join).toHaveBeenCalledTimes(1);
    expect(h.engine.events).toHaveBeenCalledTimes(1);
    expect(h.phases).toEqual(["joining", "in_meeting", "ended"]);
    expect(h.saved()).toEqual([expect.objectContaining({ id, phase: "ended", endReason: "meeting_ended" })]);
  });
});
