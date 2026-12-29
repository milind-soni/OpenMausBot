// pin_widget end to end: the synthetic Claude CLI calls the real agents tool, so the catalog, the call branch, the
// internal route, the store, the chat preview and the live frames are all the shipped ones.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { HomeWidget } from "../shared/home-widget.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const meeting = {
  type: "Card",
  children: [
    { type: "Caption", value: "in 24 min" },
    { type: "Title", value: "Budget review" },
    { type: "Button", label: "Join", onClickAction: { type: "open_url", payload: { url: "https://meet.example.com/abc" } } },
  ],
};
const noMeetings = { type: "Card", children: [{ type: "Text", value: "No more meetings today" }] };

type Row = { id: string; role: string; kind: string; text?: string; serverCard?: boolean; widget?: { root: unknown }; tool?: { name: string; output?: string } };

let fixture: VerificationServer;
let stream: SseRecorder;
let script = "";
let url = "";
let scout: { id: string; threadId: string };

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const rows = async () => (await api("GET", `/api/threads/${scout.threadId}/messages?limit=200`)).body.messages as Row[];
const pinned = async () => (await api("GET", "/api/home-widgets")).body.widgets as HomeWidget[];
const idle = async () => ((await api("GET", "/api/bots")).body.bots as Array<{ id: string; busy?: boolean }>).filter((bot) => bot.id === scout.id).every((bot) => !bot.busy);
async function until(done: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
/** One turn whose engine makes exactly `call` on the agents server, then says `reply`; what the tool answered. */
async function turn(text: string, call: { name: string; input: unknown }, reply: string): Promise<string> {
  writeFileSync(join(script, "tool-calls.json"), JSON.stringify([{ ...call, server: "agents" }]));
  writeFileSync(join(script, "reply.txt"), reply);
  const sent = await api("POST", `/api/bots/${scout.id}/messages`, { text, threadId: scout.threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await until(async () => await idle() && (await rows()).some((row) => row.role === "bot" && row.kind === "text" && row.text === reply));
  const output = (await rows()).filter((row) => row.kind === "activity" && row.tool?.name === call.name).at(-1)!.tool!.output!;
  return (JSON.parse(output) as Array<{ text: string }>).map((block) => block.text).join("\n");
}

beforeAll(async () => {
  script = mkdtempSync(join(tmpdir(), "omb-home-widgets-e2e-"));
  writeFileSync(join(script, "tool-calls.json"), "[]");
  writeFileSync(join(script, "reply.txt"), "Hello.");
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TOOL_CALLS_FILE: join(script, "tool-calls.json"), FAKE_CLAUDE_REPLY_FILE: join(script, "reply.txt") });
  url = fixture.info.url;
  const created = await api("POST", "/api/bots", { name: "Scout" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  scout = { id: created.body.bot.id, threadId: created.body.bot.mainThreadId ?? created.body.bot.threadId };
  stream = await openSse(`${url}/api/events`, { origin: url });
}, hostTimeout(120_000));

afterAll(async () => {
  stream?.close();
  await fixture?.close();
  if (script) rmSync(script, { recursive: true, force: true });
});

it("pins a widget with a preview in the chat, re-pins it in place, unpins it, and a deleted bot takes its widgets along", async () => {
  const made = await turn("Put my next meeting on my home screen", { name: "pin_widget", input: { title: "Next meeting", size: "small", widget: meeting } }, "Pinned.");
  const [widget] = await pinned();
  expect(widget).toMatchObject({ botId: scout.id, threadId: scout.threadId, title: "Next meeting", size: "small", root: { type: "Card", children: [{ type: "Caption" }, { type: "Title" }, { type: "Button" }] } });
  expect(made).toContain(`Pinned as widget ${widget!.id}`);
  expect(made).toContain('choose MausBot "Pinned widget"');
  expect(await stream.until((frame) => frame.kind === "home-widget" && frame.widget.id === widget!.id)).toMatchObject({ widget });
  const previews = (await rows()).filter((row) => row.kind === "widget");
  expect(previews).toEqual([expect.objectContaining({ role: "bot", serverCard: true, widget: expect.objectContaining({ root: widget!.root }) })]);

  const updated = await turn("Refresh it", { name: "pin_widget", input: { widget_id: widget!.id, title: "Next meeting", size: "medium", widget: noMeetings } }, "Updated.");
  expect(updated).toBe(`Updated pinned widget ${widget!.id}.`);
  const [after] = await pinned();
  expect(after).toMatchObject({ id: widget!.id, threadId: scout.threadId, size: "medium", createdAt: widget!.createdAt, root: { children: [{ type: "Text", value: "No more meetings today" }] } });
  expect(await stream.until((frame) => frame.kind === "home-widget" && frame.widget.size === "medium")).toMatchObject({ widget: after });
  expect((await rows()).filter((row) => row.kind === "widget")).toHaveLength(1);

  const refused = await turn("Show a photo there", { name: "pin_widget", input: { title: "Photo", size: "small", widget: { type: "Card", children: [{ type: "Image", src: "https://example.com/a.png" }] } } }, "Could not.");
  expect(refused).toContain("cannot be drawn on a home screen");
  expect(await pinned()).toHaveLength(1);

  const unpinned = await turn("Take it off", { name: "unpin_widget", input: { widget_id: widget!.id } }, "Removed.");
  expect(unpinned).toBe(`Unpinned widget ${widget!.id}.`);
  expect(await pinned()).toEqual([]);
  await stream.until((frame) => frame.kind === "home-widget.deleted" && frame.id === widget!.id);

  await turn("Pin it again", { name: "pin_widget", input: { title: "Next meeting", size: "small", widget: meeting } }, "Pinned again.");
  const [again] = await pinned();
  expect((await api("DELETE", `/api/bots/${scout.id}`)).status).toBeLessThan(300);
  await stream.until((frame) => frame.kind === "home-widget.deleted" && frame.id === again!.id);
  expect(await pinned()).toEqual([]);
}, hostTimeout(180_000));
