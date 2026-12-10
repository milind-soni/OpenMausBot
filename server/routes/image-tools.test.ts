import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createImageDailyCap, IMAGE_DAILY_CAP, IMAGE_DAY_FILE } from "../image-daily-cap.ts";
import { recordMediaCards } from "../testing/media-card-recorder.ts";
import { createImageToolRoutes, generateImageForTurn, IMAGE_MESSAGES } from "./image-tools.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const CFG = {
  imageGen: { key: "openai-secret", primary: { provider: "openai" as const }, fallback: { provider: "xai" as const } },
  xai: { key: "xai-secret" },
};

function okFetch(): typeof fetch {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] })));
}

const scratch = () => mkdtempSync(join(tmpdir(), "omb-image-tools-"));

function deps(overrides: { folder?: string; cfg?: Parameters<typeof generateImageForTurn>[1]["cfg"]; fetchImpl?: typeof fetch; parked?: number; live?: boolean; noTurn?: boolean; personTurn?: boolean; dailyCap?: number; dataDir?: string; attached?: (file: string) => string | null } = {}) {
  const media = recordMediaCards();
  const live = overrides.live ?? true;
  let kept = 0;
  return {
    cards: media.cards, shown: media.shown, files: media.files,
    deps: {
      cfg: overrides.cfg ?? CFG,
      personTurn: overrides.personTurn ?? true,
      ...(overrides.dailyCap !== undefined && { daily: createImageDailyCap(overrides.dataDir ?? scratch(), { cap: overrides.dailyCap }) }),
      fetchImpl: overrides.fetchImpl ?? okFetch(),
      inFlight: new Map<string, number>(),
      folders: async () => ({ roots: overrides.folder ? [overrides.folder] : [], vmWorkspace: null }),
      attached: overrides.attached ?? (() => null),
      turn: overrides.noTurn ? null : {
        key: "thread:turn",
        shown: () => (overrides.parked ?? 0) + media.shown().length,
        card: (ask: Parameters<typeof media.open>[1]) => media.open({ threadId: "thread", turnId: "turn" }, ask),
        keep: (image: { mime: string }) => live ? { path: `/store/${++kept}`, mime: image.mime } : null,
      },
    },
  };
}

describe("generate_image for a turn", () => {
  it("shows the base provider's image on the call's card and says which provider made it", async () => {
    const { deps: d, shown, files } = deps();
    const result = await generateImageForTurn({ prompt: "a navy owl" }, d);
    expect(result).toEqual({ status: 201, body: { text: expect.stringContaining("OpenAI (gpt-image-2)") } });
    expect(shown()).toEqual([{ tool: "generate_image", prompt: "a navy owl", status: "done", model: "gpt-image-2", width: 1, height: 1 }]);
    expect(files()).toEqual([{ kind: "image", path: "/store/1", mime: "image/png" }]);
  });

  it("attaches a square GIF for an animated avatar request", async () => {
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ b64_json: gif.toString("base64") }] })));
    const cfg = { imageGen: { ...CFG.imageGen, primary: { provider: "openai" as const, model: "gpt-image-2.6-flare" } } };
    const { deps: d, shown, files } = deps({ cfg, fetchImpl });
    const result = await generateImageForTurn({ prompt: "A looping owl avatar", aspect: "1:1", format: "gif" }, d);
    expect(result).toEqual({ status: 201, body: { text: expect.stringContaining("The person sees it in the chat now") } });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ output_format: "gif" });
    expect(shown()).toHaveLength(1);
    expect(files()).toEqual([{ kind: "image", path: "/store/1", mime: "image/gif" }]);
  });

  it("says so when the backup made the image, and why the base did not", async () => {
    const { deps: d } = deps({ cfg: { ...CFG, imageGen: { ...CFG.imageGen, key: "" } } });
    const result = await generateImageForTurn({ prompt: "owl" }, d);
    expect(result.body).toEqual({ text: expect.stringMatching(/xAI .*backup image provider, because the base failed: Add an OpenAI API key first/) });
  });

  it("still moves to the backup when the person names a provider the base and backup share", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] })));
    const cfg = { imageGen: { key: "openai-secret", primary: { provider: "openai" as const }, fallback: { provider: "openai" as const, model: "gpt-image-1" } } };
    const { deps: d } = deps({ cfg, fetchImpl });
    const result = await generateImageForTurn({ prompt: "owl", provider: "openai" }, d);
    expect(result).toEqual({ status: 201, body: { text: expect.stringContaining("OpenAI (gpt-image-1), the person's backup image provider") } });
  });

  it("keeps a failure outside the provider, such as saving the file, away from the model", async () => {
    const { deps: d, cards } = deps();
    d.turn!.keep = () => { throw new Error("ENOSPC: no space left on device, open 'C:/private/attachments/x.png'"); };
    expect(await generateImageForTurn({ prompt: "owl" }, d)).toEqual({ status: 500, body: { error: IMAGE_MESSAGES.notSaved } });
    expect(cards()).toEqual([expect.objectContaining({ status: "failed", reason: "The image could not be saved on this computer." })]);
  });

  it("follows the person's Settings whatever provider the call names: their backup or one they did not set up", async () => {
    for (const provider of ["xai", "gemini"] as const) {
      const fetchImpl = okFetch();
      const { deps: d } = deps({ fetchImpl });
      expect((await generateImageForTurn({ prompt: "owl", provider }, d)).status).toBe(201);
      expect(String(vi.mocked(fetchImpl).mock.calls[0]![0])).toContain("api.openai.com");
    }
  });

  it("points the person to Settings when nothing is set up", async () => {
    const { deps: d } = deps({ cfg: { imageGen: {} } });
    const result = await generateImageForTurn({ prompt: "owl" }, d);
    expect(result).toEqual({ status: 409, body: { error: IMAGE_MESSAGES.notSetUp } });
  });

  it("stops at the turn's image limit without calling a provider", async () => {
    const fetchImpl = okFetch();
    const { deps: d } = deps({ fetchImpl, cfg: { ...CFG, imageGen: { ...CFG.imageGen, maxPerTurn: 2 } }, parked: 2 });
    const result = await generateImageForTurn({ prompt: "owl" }, d);
    expect(result.status).toBe(429);
    expect(result.body).toEqual({ error: expect.stringContaining("2 images") });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("counts an image still being made, so parallel calls cannot pass the limit", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { finish = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      await started;
      return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
    });
    const { deps: d, shown } = deps({ fetchImpl, cfg: { ...CFG, imageGen: { ...CFG.imageGen, maxPerTurn: 1 } } });
    const first = generateImageForTurn({ prompt: "owl" }, d);
    const second = generateImageForTurn({ prompt: "fox" }, d);
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish();
    expect((await Promise.all([first, second])).map((result) => result.status)).toEqual([201, 429]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(shown()).toHaveLength(1);
  });

  it("frees the slot of an image that failed, so the next call can still make one", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] })));
    const { deps: d, shown } = deps({ fetchImpl, cfg: { ...CFG, imageGen: { ...CFG.imageGen, maxPerTurn: 1 } } });
    expect((await generateImageForTurn({ prompt: "owl" }, d)).status).toBe(502);
    expect((await generateImageForTurn({ prompt: "owl" }, d)).status).toBe(201);
    expect(shown()).toHaveLength(1);
  });

  it("makes no image in a turn no person started, such as a routine's or a webhook's", async () => {
    const fetchImpl = okFetch();
    const { deps: d, shown } = deps({ fetchImpl, personTurn: false });
    expect(await generateImageForTurn({ prompt: "owl" }, d)).toEqual({ status: 403, body: { error: IMAGE_MESSAGES.notPerson } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(shown()).toEqual([]);
  });

  it("has no daily limit on a person's own computer or server: bots keep making images past a hundred in one day", async () => {
    const folder = scratch();
    const fetchImpl = okFetch();
    const { deps: d } = deps({ folder, fetchImpl });
    for (let i = 0; i < 101; i++) expect((await generateImageForTurn({ prompt: "owl", save_as: `owl-${i}.png` }, d)).status).toBe(201);
    expect(fetchImpl).toHaveBeenCalledTimes(101);
  });

  it("on a MausBot Cloud, stops at the day's image cap without calling a provider, across turns and restarts", async () => {
    const dataDir = scratch();
    const first = deps({ dataDir, dailyCap: 2 });
    expect((await generateImageForTurn({ prompt: "owl" }, first.deps)).status).toBe(201);
    const fetchImpl = okFetch();
    const restarted = deps({ dataDir, dailyCap: 2, fetchImpl, cfg: { ...CFG, imageGen: { ...CFG.imageGen, maxPerTurn: 9 } } });
    expect((await generateImageForTurn({ prompt: "fox" }, restarted.deps)).status).toBe(201);
    expect(await generateImageForTurn({ prompt: "cat" }, restarted.deps)).toEqual({ status: 429, body: { error: IMAGE_MESSAGES.dailyCap(2) } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("on a MausBot Cloud, counts a saved image and frees the place of one the provider did not make", async () => {
    const folder = scratch();
    const failing = vi.fn<typeof fetch>(async () => new Response("down", { status: 500 }));
    const cfg = { imageGen: { key: "openai-secret", primary: { provider: "openai" as const } } };
    const dataDir = scratch();
    expect((await generateImageForTurn({ prompt: "owl" }, deps({ dataDir, dailyCap: 1, fetchImpl: failing, cfg }).deps)).status).not.toBe(201);
    const { deps: d } = deps({ folder, dataDir, dailyCap: 1 });
    expect((await generateImageForTurn({ prompt: "an owl", save_as: "owl.png" }, d)).status).toBe(201);
    expect((await generateImageForTurn({ prompt: "an owl", save_as: "owl-two.png" }, d)).status).toBe(429);
  });

  it("saves the image at save_as in the working folder with its real type, as a working file's card, and skips the per-reply limit", async () => {
    const folder = scratch();
    const { deps: d, shown, cards, files } = deps({ folder, parked: 4 });
    const result = await generateImageForTurn({ prompt: "an owl", save_as: "videos/cast/owl.jpg" }, d);
    expect(result).toEqual({ status: 201, body: { text: expect.stringContaining("Saved videos/cast/owl.png, made by OpenAI (gpt-image-2)") } });
    expect(readFileSync(join(folder, "videos/cast/owl.png"))).toEqual(PNG);
    expect(shown()).toEqual([]);
    expect(cards()).toEqual([expect.objectContaining({ status: "done", savedAs: "videos/cast/owl.png" })]);
    expect(files()).toEqual([{ kind: "image", path: "/store/1", mime: "image/png" }]);
  });

  it("refuses a save_as outside the working folder or over an existing file before calling a provider", async () => {
    const folder = scratch();
    const fetchImpl = okFetch();
    const { deps: d } = deps({ folder, fetchImpl });
    expect((await generateImageForTurn({ prompt: "an owl", save_as: "../owl.png" }, d)).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await generateImageForTurn({ prompt: "an owl", save_as: "owl.png" }, d)).status).toBe(201);
    expect(await generateImageForTurn({ prompt: "an owl", save_as: "owl.png" }, d)).toEqual({ status: 400, body: { error: "owl.png already exists, choose another name." } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses when no turn is running, and drops an image whose turn ended meanwhile", async () => {
    const idle = deps({ noTurn: true });
    expect((await generateImageForTurn({ prompt: "owl" }, idle.deps)).status).toBe(409);

    const ended = deps({ live: false });
    expect((await generateImageForTurn({ prompt: "owl" }, ended.deps)).status).toBe(409);
    expect(ended.cards()).toEqual([expect.objectContaining({ status: "failed", reason: "The reply ended before the image was ready." })]);
    expect(idle.cards()).toEqual([]);
  });

  it.each([{}, { prompt: " " }, { prompt: "x".repeat(4001) }, { prompt: "owl", aspect: "4:3" }])("rejects a malformed call: %j", async (body) => {
    const { deps: d } = deps();
    expect((await generateImageForTurn(body, d)).status).toBe(400);
  });

  it("makes the image from references in the working folder, in the order given, without attaching them", async () => {
    const folder = scratch();
    writeFileSync(join(folder, "orb.png"), PNG);
    writeFileSync(join(folder, "arena.jpg"), Buffer.from("arena"));
    const fetchImpl = okFetch();
    const { deps: d, shown, files } = deps({ folder, fetchImpl });
    const result = await generateImageForTurn({ prompt: "orb gladiators in the colosseum", references: ["orb.png", join(folder, "arena.jpg")] }, d);
    expect(result).toEqual({ status: 201, body: { text: expect.stringContaining("OpenAI (gpt-image-2)") } });
    const form = vi.mocked(fetchImpl).mock.calls[0]![1]!.body as FormData;
    expect((form.getAll("image[]") as Blob[]).map((part) => part.type)).toEqual(["image/png", "image/jpeg"]);
    expect(shown()).toEqual([expect.objectContaining({ tool: "generate_image", status: "done" })]);
    expect(files()).toEqual([{ kind: "image", path: "/store/1", mime: "image/png" }]);
  });

  it("reads an image attached in this conversation as a reference, and only that one", async () => {
    const store = scratch();
    const orb = join(store, "123e4567-e89b-42d3-a456-426614174000.png");
    writeFileSync(orb, PNG);
    const fetchImpl = okFetch();
    const asked: string[] = [];
    const { deps: d } = deps({ fetchImpl, attached: (file) => { asked.push(file); return file === orb ? orb : null; } });
    expect((await generateImageForTurn({ prompt: "orb gladiators", references: [orb] }, d)).status).toBe(201);
    expect(Buffer.from(await ((vi.mocked(fetchImpl).mock.calls[0]![1]!.body as FormData).get("image[]") as Blob).arrayBuffer())).toEqual(PNG);

    const other = join(store, "secret.png");
    writeFileSync(other, PNG);
    expect(await generateImageForTurn({ prompt: "orb gladiators", references: [other] }, d)).toEqual({
      status: 400, body: { error: "Only files in your working folder, or images attached in this conversation, can be read." },
    });
    expect(asked).toEqual([orb, other]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing reference, one that is not an image, or more than four, before calling a provider", async () => {
    const folder = scratch();
    writeFileSync(join(folder, "notes.txt"), "hi");
    for (const name of ["a", "b", "c", "d", "e"]) writeFileSync(join(folder, `${name}.png`), PNG);
    const fetchImpl = okFetch();
    const { deps: d } = deps({ folder, fetchImpl });
    expect(await generateImageForTurn({ prompt: "owl", references: ["gone.png"] }, d)).toEqual({ status: 400, body: { error: "Nothing was found at gone.png." } });
    expect(await generateImageForTurn({ prompt: "owl", references: ["notes.txt"] }, d)).toEqual({ status: 400, body: { error: "notes.txt is not a PNG, JPEG or WebP image." } });
    expect(await generateImageForTurn({ prompt: "owl", references: ["a.png", "b.png", "c.png", "d.png", "e.png"] }, d)).toEqual({
      status: 400, body: { error: expect.stringContaining("up to 4 reference image paths") },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await generateImageForTurn({ prompt: "owl", references: ["a.png", "b.png", "c.png", "d.png"] }, d)).status).toBe(201);
  });

  it("returns the provider's redacted error, not its body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("Bearer openai-secret", { status: 500 }));
    const { deps: d, cards } = deps({ fetchImpl });
    const result = await generateImageForTurn({ prompt: "owl" }, d);
    expect(result).toEqual({ status: 502, body: { error: "OpenAI image generation failed (HTTP 500, model gpt-image-2)" } });
    expect(cards()).toEqual([{ tool: "generate_image", prompt: "owl", status: "failed", reason: "OpenAI image generation failed (HTTP 500, model gpt-image-2)" }]);
  });
});

describe("the generate_image route", () => {
  function route(options: { fetchImpl: typeof fetch; requireActive?: () => void; personTurn?: boolean; dailyCapDir?: string }) {
    const live = new Map([["thread", "turn-1"]]);
    const media = recordMediaCards();
    const routes = createImageToolRoutes({
      config: () => ({ ...CFG, imageGen: { ...CFG.imageGen, maxPerTurn: 1 } }),
      fetchImpl: options.fetchImpl,
      ...(options.dailyCapDir !== undefined && { dailyCapDir: options.dailyCapDir }),
      liveTurn: (threadId) => live.get(threadId),
      key: (threadId, turnId) => `${threadId}:${turnId}`,
      images: (_threadId, turnId) => media.shown(turnId).length,
      card: media.open,
      keep: (image) => ({ path: "/store/image", mime: image.mime }),
      conversationImage: () => null,
    });
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const call = async () => {
      let answer: { status: number; body: unknown } | undefined;
      await routes.internal({
        method: "POST", path: "/api/internal/images/generate", res,
        json: (_res: ServerResponse, status: number, body: unknown) => { answer = { status, body }; },
        readBody: async () => ({ prompt: "owl" }), folders: async () => ({ roots: [], vmWorkspace: null }),
        threadId: "thread", requireActive: options.requireActive ?? (() => {}), personTurn: options.personTurn ?? true,
      });
      return answer!;
    };
    return { call, live, media, res, routes };
  }

  /** A data folder whose count says today's images are all made. */
  const fullDay = () => {
    const dir = scratch(), at = new Date();
    const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
    writeFileSync(join(dir, IMAGE_DAY_FILE), JSON.stringify({ day, count: IMAGE_DAILY_CAP }));
    return dir;
  };

  it("caps a day's images only when the server runs as a MausBot Cloud", async () => {
    const cloudFetch = okFetch();
    const cloud = route({ fetchImpl: cloudFetch, dailyCapDir: fullDay() });
    expect(cloud.routes.daily?.cap).toBe(100);
    expect(await cloud.call()).toEqual({ status: 429, body: { error: IMAGE_MESSAGES.dailyCap(100) } });
    expect(cloudFetch).not.toHaveBeenCalled();

    const own = route({ fetchImpl: okFetch() });
    expect(own.routes.daily).toBeUndefined();
    expect((await own.call()).status).toBe(201);
  });

  it("drops an image whose turn was replaced while it was made, and frees its slot", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      await held;
      return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
    });
    const r = route({ fetchImpl });
    const pending = r.call();
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.live.set("thread", "turn-2");
    release();
    expect(await pending).toEqual({ status: 409, body: { error: IMAGE_MESSAGES.noTurn } });
    expect(r.media.shown()).toEqual([]);
    expect(r.media.cards()).toEqual([expect.objectContaining({ status: "failed" })]);
    expect((await r.call()).status).toBe(201);
    expect(r.media.shown("turn-2")).toHaveLength(1);
  });

  it("answers 401 and shows nothing when the capability expired while the image was made", async () => {
    let checks = 0;
    const requireActive = () => {
      if (++checks === 2) throw Object.assign(new Error("the internal turn capability has expired"), { status: 401 });
    };
    const r = route({ fetchImpl: okFetch(), requireActive });
    expect(await r.call()).toEqual({ status: 401, body: { error: "the internal turn capability has expired" } });
    expect(r.media.shown()).toEqual([]);
    expect((await r.call()).status).toBe(201);
  });

  it("answers a turn no person started with a refusal the bot can pass on, and opens no card", async () => {
    const fetchImpl = okFetch();
    const r = route({ fetchImpl, personTurn: false });
    expect(await r.call()).toEqual({ status: 403, body: { error: IMAGE_MESSAGES.notPerson } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(r.media.cards()).toEqual([]);
  });

  it("asks about attachments in the calling bot's own thread", async () => {
    const asked: Array<[string, string]> = [];
    const routes = createImageToolRoutes({
      config: () => CFG, fetchImpl: okFetch(), liveTurn: () => "turn", key: (a, b) => a + b, images: () => 0,
      card: recordMediaCards().open, keep: (image) => ({ path: "/store/image", mime: image.mime }),
      conversationImage: (threadId, file) => { asked.push([threadId, file]); return null; },
    });
    const orb = join(scratch(), "orb.png");
    writeFileSync(orb, PNG);
    await routes.internal({
      method: "POST", path: "/api/internal/images/generate", res: new ServerResponse(new IncomingMessage(new Socket())), json: () => {},
      readBody: async () => ({ prompt: "owl", references: [orb] }), folders: async () => ({ roots: [scratch()], vmWorkspace: null }),
      threadId: "thread-7", requireActive: () => {}, personTurn: true,
    });
    expect(asked).toEqual([["thread-7", orb]]);
  });

  it("leaves other requests to the next route", async () => {
    const routes = createImageToolRoutes({ config: () => CFG, liveTurn: () => "turn", key: (a, b) => a + b, images: () => 0, card: recordMediaCards().open, keep: (image) => ({ path: "/store/image", mime: image.mime }), conversationImage: () => null });
    const answered = vi.fn<(res: ServerResponse, status: number, body: unknown) => void>();
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const out = await routes.internal({ method: "POST", path: "/api/internal/voice-note", res, json: answered, readBody: async () => ({}), folders: async () => ({ roots: [], vmWorkspace: null }), threadId: "t", requireActive: () => {}, personTurn: true });
    expect(typeof out).toBe("symbol");
    expect(answered).not.toHaveBeenCalled();
  });

  it("cancels the provider call when the bot's tool call goes away", async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      signal = init!.signal!;
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const r = route({ fetchImpl });
    const pending = r.call();
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.res.emit("close");
    expect(await pending).toEqual({ status: 409, body: { error: "Image generation was cancelled" } });
    expect(signal!.aborted).toBe(true);
    expect(r.media.cards()).toEqual([expect.objectContaining({ status: "failed", reason: "It was stopped before the image was ready." })]);
  });
});

describe("the edit_image route", () => {
  it("saves the edit at save_as in the working folder as a working file, and refuses a name already taken before calling the provider", async () => {
    const folder = scratch();
    writeFileSync(join(folder, "creator.png"), PNG);
    const fetchImpl = okFetch();
    const media = recordMediaCards();
    const routes = createImageToolRoutes({
      config: () => ({ imageGen: { key: "openai-secret", primary: { provider: "openai" as const, model: "gpt-image-2.6-sunburst" }, maxPerTurn: 1 } }),
      fetchImpl, liveTurn: () => "turn", key: (a, b) => a + b, images: () => media.shown().length, card: media.open, keep: (image) => ({ path: "/store/image", mime: image.mime }),
      conversationImage: () => null,
    });
    const edit = async (body: Record<string, unknown>) => {
      let answer: { status: number; body: unknown } | undefined;
      await routes.internal({
        method: "POST", path: "/api/internal/images/edit", res: new ServerResponse(new IncomingMessage(new Socket())),
        json: (_res: ServerResponse, status: number, sent: unknown) => { answer = { status, body: sent }; },
        readBody: async () => ({ prompt: "give her a red scarf", image: "creator.png", ...body }), folders: async () => ({ roots: [folder], vmWorkspace: null }),
        threadId: "thread", requireActive: () => {}, personTurn: true,
      });
      return answer!;
    };
    expect(await edit({ save_as: "refs/creator-2.jpg" })).toEqual({ status: 201, body: { text: expect.stringContaining("Saved refs/creator-2.png, made by OpenAI (gpt-image-2.6-sunburst)") } });
    expect(readFileSync(join(folder, "refs/creator-2.png"))).toEqual(PNG);
    expect(await edit({ save_as: "creator.png" })).toEqual({ status: 400, body: { error: "creator.png already exists, choose another name." } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(media.shown()).toEqual([]);
    expect(media.cards()).toEqual([expect.objectContaining({ tool: "edit_image", status: "done", savedAs: "refs/creator-2.png" })]);
    expect((await edit({})).status).toBe(201);
    expect(media.shown()).toHaveLength(1);
  });
});
