import { mkdtempSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createImageToolRoutes } from "../routes/image-tools.ts";
import type { Message } from "../store.ts";
import { createMediaCards } from "./media-cards.ts";
import { landTurnFiles } from "./turn-attachments.ts";

function thread() {
  const path: Message[] = [];
  const store = {
    activePath: () => path,
    appendMessage: (_thread: string, line: Omit<Message, "id" | "at">) => {
      const message = { ...line, id: `m${path.length}`, at: path.length } as Message;
      path.push(message);
      return message;
    },
    patchMessage: (_thread: string, id: string, patch: Partial<Message>) => Object.assign(path.find((message) => message.id === id)!, patch),
    insertMessageAfter: (_thread: string, _after: string | undefined, line: Omit<Message, "id" | "at">) => line as Message,
  };
  return { path, store, cards: createMediaCards(store) };
}

const turn = { threadId: "thread", turnId: "turn-1" };
const picture = { kind: "image" as const, path: "/store/owl.png", mime: "image/png" };

it("writes the card where the call was made and shows the made image on that same line", () => {
  const t = thread();
  const card = t.cards.open(turn, { tool: "generate_image", prompt: "a navy owl", aspect: "16:9" });
  expect(t.path).toEqual([{ id: "m0", at: 0, role: "bot", kind: "text", text: "", sentInTurn: "turn-1", media: { tool: "generate_image", prompt: "a navy owl", aspect: "16:9", status: "making" } }]);

  card.done({ model: "gpt-image-2", width: 1536, height: 1024 }, picture);
  expect(t.path).toHaveLength(1);
  expect(t.path[0]!.media).toEqual({ tool: "generate_image", prompt: "a navy owl", aspect: "16:9", status: "done", model: "gpt-image-2", width: 1536, height: 1024 });
  expect(t.path[0]!.attachments).toEqual([picture]);
});

it("does not attach the image again when the turn ends: the reply keeps no copy and the card's line stays the only one", () => {
  const t = thread();
  t.cards.open(turn, { tool: "generate_image", prompt: "a navy owl" }).done({ model: "gpt-image-2" }, picture);
  t.store.appendMessage("thread", { role: "bot", kind: "text", text: "Here is your owl.", turnId: "turn-1" });
  landTurnFiles(t.store, turn, [], () => { throw new Error("nothing was parked, so no line is written"); });

  const withPicture = t.path.filter((message) => JSON.stringify(message.attachments ?? []).includes(picture.path));
  expect(withPicture.map((message) => message.id)).toEqual(["m0"]);
  expect(t.path[1]!.attachments).toBeUndefined();
});

it("never makes a card's line the turn's reply: a voice note parked in the same turn lands on its own line", () => {
  const t = thread();
  t.cards.open(turn, { tool: "generate_image", prompt: "a navy owl" }).done({ model: "gpt-image-2" }, picture);
  const note = { kind: "audio" as const, path: "/store/note.mp3", mime: "audio/mpeg" };
  const written: Array<Omit<Message, "id" | "at">> = [];
  landTurnFiles(t.store, turn, [note], (line) => written.push(line));
  expect(t.path[0]!.attachments).toEqual([picture]);
  expect(written.map((line) => line.attachments)).toEqual([[note]]);
});

it("keeps a working file out of the line's attachments, so only its card draws it", () => {
  const t = thread();
  t.cards.open(turn, { tool: "generate_image", prompt: "frame 1", savedAs: "board/1.png" }).done({ model: "gpt-image-2", savedAs: "board/1.png" }, picture);
  expect(t.path[0]!.attachments).toBeUndefined();
  expect(t.path[0]!.media).toMatchObject({ status: "done", savedAs: "board/1.png", attachments: [picture] });
  expect(t.cards.shownImages("thread", "turn-1")).toBe(0);
});

it("shows a clip as a file and knows the saved clip it already shows, so attach_file cannot show it twice", () => {
  const t = thread();
  const clip = { kind: "file" as const, path: "/store/clip.mp4", mime: "video/mp4", name: "clip.mp4", source: "/work/videos/clip.mp4" };
  t.cards.open(turn, { tool: "generate_video", prompt: "an owl lands", seconds: 5 }).done({ model: "veo", seconds: 5, usd: 0.33 }, clip);
  expect(t.path[0]!.attachments).toEqual([clip]);
  expect(t.cards.shows("thread", "turn-1", "/work/videos/clip.mp4")).toBe(true);
  expect(t.cards.shows("thread", "turn-1", "/work/videos/other.mp4")).toBe(false);
  expect(t.cards.shows("thread", "turn-2", "/work/videos/clip.mp4")).toBe(false);
  expect(t.cards.shows("thread", "turn-1", undefined)).toBe(false);
});

it("counts the images a turn's cards show, and ends a card once", () => {
  const t = thread();
  const first = t.cards.open(turn, { tool: "generate_image", prompt: "one" });
  first.done({ model: "m" }, picture);
  first.failed("late");
  t.cards.open(turn, { tool: "generate_image", prompt: "two" }).failed("The provider refused.");
  t.cards.open({ ...turn, turnId: "turn-2" }, { tool: "generate_image", prompt: "three" }).done({ model: "m" }, picture);
  expect(t.path.map((message) => message.media?.status)).toEqual(["done", "failed", "done"]);
  expect(t.path[1]!.attachments).toBeUndefined();
  expect(t.cards.shownImages("thread", "turn-1")).toBe(1);
});

it("shows an image made from a reference attached in the chat once, on the generate_image call's card", async () => {
  const t = thread();
  const dir = mkdtempSync(join(tmpdir(), "omb-media-cards-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const orb = join(dir, "orb.png");
  writeFileSync(orb, png);
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] })));
  const routes = createImageToolRoutes({
    config: () => ({ imageGen: { key: "openai-secret", primary: { provider: "openai" as const } } }), dataDir: dir, fetchImpl,
    liveTurn: () => turn.turnId, key: (threadId, turnId) => `${threadId}:${turnId}`, images: t.cards.shownImages, card: t.cards.open,
    keep: (image) => ({ path: "/store/gladiators.png", mime: image.mime }),
    conversationImage: (threadId, file) => (threadId === turn.threadId && file === orb ? orb : null),
  });
  let status = 0;
  await routes.internal({
    method: "POST", path: "/api/internal/images/generate", res: new ServerResponse(new IncomingMessage(new Socket())), json: (_res, sent) => { status = sent; },
    readBody: async () => ({ prompt: "orb gladiators in the colosseum", references: [orb] }), folders: async () => ({ roots: [], vmWorkspace: null }),
    threadId: turn.threadId, requireActive: () => {}, personTurn: true,
  });
  expect(status).toBe(201);
  expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/images/edits");

  t.store.appendMessage("thread", { role: "bot", kind: "text", text: "Here are your gladiators.", turnId: "turn-1" });
  landTurnFiles(t.store, turn, [], () => { throw new Error("nothing was parked, so no line is written"); });
  expect(t.path.filter((message) => message.attachments?.length).map((message) => [message.media?.status, message.attachments])).toEqual([
    ["done", [{ kind: "image", path: "/store/gladiators.png", mime: "image/png" }]],
  ]);
});
