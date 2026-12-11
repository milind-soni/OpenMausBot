import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createRoomPlanStore, type RoomPlanStore } from "./room-plan-store.ts";

const dirs: string[] = [];
const actor = { id: "bot-1", name: "Atlas" };
const other = { id: "bot-2", name: "Pepper" };

function setup(): { store: RoomPlanStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "room-plan-store-"));
  dirs.push(dir);
  const store = createRoomPlanStore({ dataDir: dir, now: () => 1_700_000_000_000,
    redact: (value) => value.replaceAll("SECRET", "[redacted]") });
  return { store, dir };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("room plan pages", () => {
  it("creates, reads and lists redacted pages with revisions and authorship", async () => {
    const { store } = setup();
    const written = await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Ship SECRET safely." });
    expect(written).toMatchObject({ status: 200, body: { slug: "goal", revision: expect.any(String), updated_by: { bot_id: "bot-1", name: "Atlas" }, content: "Ship [redacted] safely." } });
    expect((await store.call("room", other, { action: "read", slug: "goal" })).body.content).toBe("Ship [redacted] safely.");
    expect(await store.call("room", actor, { action: "list" })).toMatchObject({ status: 200, body: { pages: [{ slug: "goal", title: "Goal", kind: "plan" }] } });
  });

  it("rejects a stale write with the current text and serializes competing writes", async () => {
    const { store } = setup();
    const created = await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Original" });
    const base = created.body.revision;
    const [first, second] = await Promise.all([
      store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "First", base_revision: base }),
      store.call("room", other, { action: "write", slug: "goal", title: "Goal", content: "Second", base_revision: base }),
    ]);
    expect(first.status).toBe(200);
    expect(second).toMatchObject({ status: 409, body: { conflict: true, current_revision: first.body.revision, content: "First", updated_by: { bot_id: "bot-1" } } });
  });

  it("appends without a base revision but still enforces the page cap", async () => {
    const { store } = setup();
    await store.call("room", actor, { action: "write", slug: "decisions", title: "Decisions", content: "One" });
    const appended = await store.call("room", other, { action: "append", slug: "decisions", content: "Two" });
    expect(appended).toMatchObject({ status: 200, body: { content: "One\n\nTwo", updated_by: { bot_id: "bot-2" } } });
    expect((await store.call("room", actor, { action: "append", slug: "decisions", content: "x".repeat(4_096) })).status).toBe(400);
    expect((await store.call("room", actor, { action: "write", slug: "large", title: "Large", content: "x".repeat(4_097) })).status).toBe(400);
    expect((await store.call("room", actor, { action: "write", slug: "handoff", title: "Handoff", kind: "handoff", content: "x".repeat(2_049) })).status).toBe(400);
  });

  it("links part two in both directions and refuses a second continuation", async () => {
    const { store } = setup();
    await store.call("room", actor, { action: "write", slug: "decisions", title: "Decisions", content: "Part one" });
    expect((await store.call("room", actor, { action: "write", slug: "decisions-2", title: "Decisions 2", content: "Part two", continues_from: "decisions" })).status).toBe(200);
    const listed = await store.call("room", actor, { action: "list" });
    expect(listed.body.pages).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: "decisions", continued_by: "decisions-2" }),
      expect.objectContaining({ slug: "decisions-2", continues_from: "decisions" }),
    ]));
    expect((await store.call("room", actor, { action: "write", slug: "decisions-3", title: "Decisions 3", content: "Part three", continues_from: "decisions" })).status).toBe(409);
  });

  it("versions the 600-character summary independently", async () => {
    const { store } = setup();
    const created = await store.call("room", actor, { action: "summary", summary: "We are shipping the plan.", base_revision: "" });
    expect(created.status).toBe(200);
    expect(await store.call("room", other, { action: "summary", summary: "Stale", base_revision: "" })).toMatchObject({ status: 409, body: { conflict: true, summary: "We are shipping the plan." } });
    expect((await store.call("room", actor, { action: "summary", summary: "x".repeat(601), base_revision: created.body.summary_revision })).status).toBe(400);
  });

  it("bounds the prompt, includes handoff guidance and removes a deleted group's files", async () => {
    const { store, dir } = setup();
    for (let index = 0; index < 24; index += 1) await store.call("room", actor, { action: "write", slug: `page-${index}`, title: `A long page title ${index}`, content: "Plan" });
    expect((await store.call("room", actor, { action: "write", slug: "overflow", title: "Overflow", content: "No" })).status).toBe(409);
    const prompt = store.prompt("room", { tool: true, handoff: true });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(1_200);
    expect(prompt).toContain("kind=handoff");
    expect(store.snapshot("room").pages).toHaveLength(24);
    store.removeGroup("room");
    expect(() => readFileSync(join(dir, "room-plans", "room", "manifest.json"), "utf8")).toThrow();
    expect(store.snapshot("room")).toMatchObject({ summary: "", pages: [] });
  });
});
