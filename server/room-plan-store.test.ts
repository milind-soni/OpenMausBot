import * as fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { createRoomPlanStore, type RoomPlanStore } from "./room-plan-store.ts";

vi.mock("node:fs", { spy: true });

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
    const written = await store.call("room", actor, { action: "write", slug: "goal", title: "Goal SECRET", content: "Ship SECRET safely." });
    expect(written).toMatchObject({ status: 200, body: { slug: "goal", revision: expect.any(String), updated_by: { bot_id: "bot-1", name: "Atlas" }, content: "Ship [redacted] safely." } });
    expect((await store.call("room", other, { action: "read", slug: "goal" })).body.content).toBe("Ship [redacted] safely.");
    expect(await store.call("room", actor, { action: "list" })).toMatchObject({ status: 200, body: { pages: [{ slug: "goal", title: "Goal [redacted]", kind: "plan" }] } });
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

  it("treats blank continuations as omitted on updates", async () => {
    const { store } = setup();
    await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "One" });
    for (const continues_from of ["", "  ", null]) {
      const current = await store.call("room", actor, { action: "read", slug: "goal" });
      expect(await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Two", base_revision: current.body.revision, continues_from })).toMatchObject({ status: 200 });
    }
    const current = await store.call("room", actor, { action: "read", slug: "goal" });
    expect(await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Two", base_revision: current.body.revision, continues_from: "other" })).toMatchObject({ status: 400 });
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

  it("reserves prompt bytes for handoff guidance and a discoverable page index", async () => {
    const { store } = setup();
    await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Plan" });
    await store.call("room", actor, { action: "summary", summary: "漢".repeat(600), base_revision: "" });
    const prompt = store.prompt("room", { tool: true, handoff: true });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(1_200);
    expect(prompt).toContain("kind=handoff");
    expect(prompt).toContain("Goal [goal]");
  });

  it("keeps the old content and revision visible when the manifest commit fails", async () => {
    const { store } = setup();
    const created = await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Original" });
    const writeFileAtomic = atomic.writeFileAtomic;
    const failing = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      if (path.endsWith("manifest.json")) throw new Error("fixture manifest failure");
      writeFileAtomic(path, data, options);
    });
    try {
      await expect(store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "New", base_revision: created.body.revision })).rejects.toThrow("fixture manifest failure");
      expect(await store.call("room", actor, { action: "read", slug: "goal" })).toMatchObject({ status: 200, body: { revision: created.body.revision, content: "Original" } });
      await expect(store.call("room", actor, { action: "append", slug: "goal", content: "New" })).rejects.toThrow("fixture manifest failure");
      expect(await store.call("room", actor, { action: "read", slug: "goal" })).toMatchObject({ status: 200, body: { revision: created.body.revision, content: "Original" } });
    } finally {
      failing.mockRestore();
    }
  });

  it("retries a failed group cleanup on a later store pass", async () => {
    const { store, dir } = setup();
    await store.call("room", actor, { action: "write", slug: "goal", title: "Goal", content: "Plan" });
    const failing = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => { throw new Error("fixture cleanup failure"); });
    store.removeGroup("room");
    failing.mockRestore();
    const manifest = join(dir, "room-plans", "room", "manifest.json");
    expect(existsSync(manifest)).toBe(true);
    expect(store.snapshot("other")).toMatchObject({ pages: [] });
    expect(existsSync(manifest)).toBe(false);
  });
});
