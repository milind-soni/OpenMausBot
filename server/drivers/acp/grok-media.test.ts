// Grok's media tools as grok-build 1.0.45 reports them over ACP, against the scripted ACP peer. Never run against a real
// Grok sign-in.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { IMAGE_MAX_BYTES } from "../../attachments.ts";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { decodeGeneratedImage } from "../../generated-image.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { GrokAgentDriver } from "./grok.ts";
import { grokToolImages, readEngineImage } from "./grok-media.ts";
import { acpToolEndEvents } from "./tool-items.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
// A 1×1 JPEG's first bytes are enough for the reply's own type check.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("JFIF-fixture")]);
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const scratches: string[] = [];
afterEach(async () => { for (const dir of scratches.splice(0)) await removeTempDir(dir); });

function machine() {
  const root = mkdtempSync(join(tmpdir(), "omb-grok-media-"));
  scratches.push(root);
  const grokHome = join(root, "grok"), cwd = join(root, "work"), session = join(grokHome, "sessions", "-work", "s-1");
  mkdirSync(join(session, "images"), { recursive: true }); mkdirSync(join(session, "videos"), { recursive: true }); mkdirSync(cwd, { recursive: true });
  const saved = (folder: string, name: string, bytes: Buffer = JPEG) => { const path = join(folder, name); writeFileSync(path, bytes); return path; };
  return { root, grokHome, cwd, session, saved, roots: [join(grokHome, "sessions")] };
}

/** Grok's completed update for a media tool: the prose as one text block, the typed result as rawOutput. */
function mediaUpdate(type: string, path: string, extra: Record<string, unknown> = {}) {
  const fields = { path, filename: path.split("/").pop(), session_folder: type.includes("Video") ? "videos" : "images", ...extra };
  return {
    sessionUpdate: "tool_call_update", toolCallId: `tc-${type}`, status: "completed",
    content: [{ type: "content", content: { type: "text", text: JSON.stringify({ ...fields, message: `Saved to ${path}.` }) } }],
    rawOutput: { type, ...fields },
  };
}

describe("the image a Grok media tool made", () => {
  it("is read from the path in image_gen's and image_edit's typed result, inside Grok's sessions folder", () => {
    const { session, saved, roots } = machine();
    const made = saved(join(session, "images"), "1.jpg");
    expect(grokToolImages(mediaUpdate("ImageGen", made), roots)).toEqual([JPEG.toString("base64")]);
    expect(grokToolImages(mediaUpdate("ImageEdit", made), roots)).toEqual([JPEG.toString("base64")]);
  });

  it("is never read from the turn's working folder, or from a folder of Grok's other than images", () => {
    const { cwd, session, saved, roots } = machine();
    expect(grokToolImages(mediaUpdate("ImageGen", saved(cwd, "hero.png", Buffer.from(PNG, "base64"))), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", saved(session, "prompt.jpg")), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", saved(join(session, "videos"), "still.png", Buffer.from(PNG, "base64"))), roots)).toEqual([]);
  });

  it("is never read outside those folders, through a link, as another type, empty or too large", () => {
    const { root, session, saved, roots } = machine();
    expect(grokToolImages(mediaUpdate("ImageGen", saved(root, "elsewhere.jpg")), roots)).toEqual([]);
    const outside = saved(root, "secret.jpg");
    const link = join(session, "images", "2.jpg"); symlinkSync(outside, link);
    expect(grokToolImages(mediaUpdate("ImageGen", link), roots)).toEqual([]);
    const folderLink = join(session, "escape"); symlinkSync(root, folderLink);
    expect(grokToolImages(mediaUpdate("ImageGen", join(folderLink, "secret.jpg")), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", join(session, "images", "..", "..", "..", "..", "..", "secret.jpg")), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", saved(join(session, "images"), "notes.txt")), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", saved(join(session, "images"), "3.jpg", Buffer.alloc(0))), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", saved(join(session, "images"), "4.jpg", Buffer.alloc(IMAGE_MAX_BYTES + 1))), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ImageGen", "images/1.jpg"), roots)).toEqual([]);
    expect(readEngineImage(join(session, "images", "missing.jpg"), roots)).toBeNull();
  });

  it("is nothing for a video, saved or uploaded to a link, which is never fetched", () => {
    const { session, saved, roots } = machine();
    expect(grokToolImages(mediaUpdate("ImageToVideo", saved(join(session, "videos"), "1.mp4")), roots)).toEqual([]);
    expect(grokToolImages(mediaUpdate("ReferenceToVideo", "", { uploaded_url: "https://files.example.com/v.mp4" }), roots)).toEqual([]);
  });

  it("is taken from an image block, an embedded image or a link to a local file, should Grok send one", () => {
    const { session, saved, roots } = machine();
    const made = saved(join(session, "images"), "5.jpg");
    const update = (content: unknown[]) => ({ ...mediaUpdate("ImageGen", "/nowhere.jpg"), content });
    expect(grokToolImages(update([{ type: "content", content: { type: "image", data: PNG, mimeType: "image/png" } }]), roots)).toEqual([PNG]);
    expect(grokToolImages(update([{ type: "content", content: { type: "resource", resource: { uri: "x", blob: PNG, mimeType: "image/png" } } }]), roots)).toEqual([PNG]);
    expect(grokToolImages(update([{ type: "content", content: { type: "resource", resource: { uri: "x", blob: PNG, mimeType: "text/html" } } }]), roots)).toEqual([]);
    expect(grokToolImages(update([{ type: "content", content: { type: "resource_link", uri: pathToFileURL(made).href, name: "5.jpg" } }]), roots)).toEqual([JPEG.toString("base64")]);
    expect(grokToolImages(update([{ type: "content", content: { type: "resource_link", uri: "https://files.example.com/5.jpg", name: "5.jpg" } }]), roots)).toEqual([]);
  });

  it("is nothing for any other tool, even one whose result carries an image", () => {
    const { roots } = machine();
    expect(grokToolImages({ rawOutput: { type: "ReadFile", path: "/etc/hosts" }, content: [{ type: "content", content: { type: "image", data: PNG, mimeType: "image/png" } }] }, roots)).toEqual([]);
    expect(grokToolImages({ rawOutput: "done" }, roots)).toEqual([]);
  });

  it("becomes the bot's own image, not a tool result's, and only once", () => {
    const { session, saved, roots } = machine();
    const update = mediaUpdate("ImageGen", saved(join(session, "images"), "1.jpg"));
    const ended = new Set<string>();
    const events = acpToolEndEvents(update, "tc-1", ended, { ids: new Set(), servers: new Set() }, (u) => grokToolImages(u, roots));
    expect(events.filter((event) => event.itemType === "assistant_image")).toEqual([
      { type: "item.completed", itemType: "assistant_image", data: JPEG.toString("base64"), alt: "Generated image" },
    ]);
    expect(acpToolEndEvents(update, "tc-1", ended, { ids: new Set(), servers: new Set() }, (u) => grokToolImages(u, roots))).toEqual([]);
    expect(acpToolEndEvents({ ...update, status: "failed" }, "tc-2", ended, { ids: new Set(), servers: new Set() }, (u) => grokToolImages(u, roots))
      .filter((event) => event.itemType === "assistant_image")).toEqual([]);
  });
});

describe("Grok's media tools through the driver", () => {
  const start = async (updates: (where: ReturnType<typeof machine>) => unknown[]) => {
    ensureDirs();
    const where = machine();
    writeFileSync(join(where.grokHome, "auth.json"), "{}");
    const updatesFile = join(where.root, "updates.json"), dump = join(where.root, "dump.json");
    writeFileSync(updatesFile, JSON.stringify(updates(where).map((update) => ({ update }))));
    const instance = await GrokAgentDriver.create({
      instanceId: `grok-media-${scratches.length}`, displayName: "Grok", enabled: true,
      environment: { GROK_HOME: where.grokHome, FAKE_ACP_TEXT_REPLY: "Here it is.", FAKE_ACP_UPDATES_FILE: updatesFile, FAKE_ACP_DUMP: dump },
      config: { cli: FAKE_CLI, fullAuto: true },
    } as never) as ProviderInstance;
    const recorder = recordEvents(instance.adapter);
    const ask = async (threadId: string, noEngineImages?: true) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "draw a mouse", cwd: where.cwd, ...(noEngineImages ? { noEngineImages } : {}) });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return recorder.events.filter((event) => "turnId" in event && event.turnId === turnId);
    };
    const env = () => existsSync(dump) ? (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env : {};
    return { where, instance, ask, env };
  };

  it("attaches image_gen's saved JPEG to the reply, and leaves a video and an outside path as Grok's own words", async () => {
    const { instance, ask } = await start(({ session, root, saved }) => [
      { sessionUpdate: "tool_call", toolCallId: "tc-image", title: "image_gen", kind: "other", status: "pending", rawInput: { prompt: "a mouse" } },
      mediaUpdate("ImageGen", saved(join(session, "images"), "1.jpg")),
      { sessionUpdate: "tool_call", toolCallId: "tc-video", title: "image_to_video", kind: "other", status: "pending", rawInput: {} },
      { ...mediaUpdate("ImageToVideo", saved(join(session, "videos"), "1.mp4")), toolCallId: "tc-video" },
      { sessionUpdate: "tool_call", toolCallId: "tc-outside", title: "image_gen", kind: "other", status: "pending", rawInput: {} },
      { ...mediaUpdate("ImageGen", saved(root, "outside.jpg")), toolCallId: "tc-outside" },
    ]);
    try {
      const events = await ask("t-grok-media");
      const images = events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_image");
      expect(images).toHaveLength(1);
      expect(images[0]).not.toHaveProperty("fromTool");
      expect(decodeGeneratedImage((images[0] as { data: string }).data).mime).toBe("image/jpeg");
      expect(JSON.stringify(events)).toContain("1.mp4");
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    } finally {
      await instance.dispose?.();
    }
  });

  it("starts Grok with its media tools off for a turn that may not make pictures, and on otherwise", async () => {
    const { instance, ask, env } = await start(() => []);
    try {
      await ask("t-grok-person");
      expect(env().GROK_IMAGE_GEN).toBeUndefined();
      await ask("t-grok-routine", true);
      expect(env()).toMatchObject({ GROK_IMAGE_GEN: "false", GROK_IMAGE_EDIT: "false", GROK_VIDEO_GEN: "false" });
    } finally {
      await instance.dispose?.();
    }
  });
});
