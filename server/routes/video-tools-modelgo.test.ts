import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { recordMediaCards } from "../testing/media-card-recorder.ts";
import { FAKE_MODELGO_CLIP, fakeModelgo, MODELGO_CLIP_URL, MODELGO_TASK } from "../testing/fake-modelgo.ts";
import { createVideoDailyCap, VIDEO_DAY_FILE } from "../video-daily-cap.ts";
import { createVideoProviders, type VideoCredentials } from "../video-generation.ts";
import { generateVideoForTurn, type VideoToolDeps } from "./video-tools.ts";

const KEY = "modelgo-secret-key";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const MODELGO: VideoCredentials = { modelgo: { key: KEY } };
const UNIFIED: VideoCredentials = { ...MODELGO, videoGen: { provider: "modelgo", model: "unified-video-1" } };
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "omb-video-modelgo-")));

function setup(cfg: VideoCredentials = MODELGO) {
  const fake = fakeModelgo();
  const folder = scratch(), dataDir = scratch();
  const slept: number[] = [];
  let time = 0;
  const media = recordMediaCards();
  const deps: VideoToolDeps = {
    cfg,
    providers: createVideoProviders(fake.fetch),
    personTurn: true,
    turn: "turn-1",
    card: (ask) => media.open({ threadId: "thread", turnId: "turn-1" }, ask),
    show: async (saved) => ({ kind: "file" as const, path: `/store/${saved}`, mime: "video/mp4", name: saved.split("/").at(-1)!, source: join(folder, saved) }),
    clips: new Map(),
    threadId: "thread",
    daily: createVideoDailyCap(dataDir),
    folders: async () => ({ roots: [folder], vmWorkspace: null }),
    tempDir: join(dataDir, "video-tmp"),
    signal: new AbortController().signal,
    clock: { now: () => time, sleep: async (ms) => { slept.push(ms); time += ms; } },
    now: () => new Date(2026, 11, 2, 9, 15, 0),
  };
  const make = (args: Record<string, unknown> = {}) => generateVideoForTurn({ prompt: "an owl lands on a brass compass", ...args }, deps);
  const posts = () => fake.requests.filter((request) => request.method === "POST");
  const keyedHosts = () => new Set(fake.requests.filter((request) => request.keyed).map((request) => request.host));
  const spentToday = () => existsSync(join(dataDir, VIDEO_DAY_FILE)) ? (JSON.parse(readFileSync(join(dataDir, VIDEO_DAY_FILE), "utf8")) as { usd: number }).usd : 0;
  return { fake, folder, make, posts, keyedHosts, slept, spentToday, media };
}

const text = (outcome: { body: { text: string } | { error: string } }) => "text" in outcome.body ? outcome.body.text : outcome.body.error;
const refusedWith = (status: number, body: unknown) => ({ status, body });

describe("generate_video on a ModelGo key, on the content generation task API the catalog lists for most models", () => {
  it("orders the clip as a content generation task, polls it at /v1/videos, downloads metadata.url without the key and counts ModelGo's own charge", async () => {
    const t = setup();
    t.fake.script.steps = [{ status: "queued" }, { status: "in_progress" }, { status: "completed", billing: { status: "settled", amount: "0.3048", currency: "USD" } }];
    t.fake.script.clipIn = "metadata";
    const outcome = await t.make({ save_as: "shots/owl.mp4" });
    expect(text(outcome)).toBe("Saved shots/owl.mp4 (6 s, 720p, 16:9), made by veo-3.1-lite on ModelGo for $0.30. It is a working file: the person sees only a small mark for it in the chat. Show it with attach_file when it is the result they asked for.");
    expect(readFileSync(join(t.folder, "shots/owl.mp4"))).toEqual(FAKE_MODELGO_CLIP);
    expect(t.posts()).toEqual([{
      method: "POST", host: "api.modelgo.ai", path: "/v1/content_generation/tasks", keyed: true,
      body: { model: "veo-3.1-lite", content: [{ type: "text", text: "an owl lands on a brass compass" }], resolution: "720p", ratio: "16:9", duration: 6 },
    }]);
    expect(t.fake.requests.filter((request) => request.host === "api.modelgo.ai").map((request) => `${request.method} ${request.path} ${request.keyed}`)).toEqual([
      "GET /v1/models true", "POST /v1/content_generation/tasks true",
      `GET /v1/videos/${MODELGO_TASK} true`, `GET /v1/videos/${MODELGO_TASK} true`, `GET /v1/videos/${MODELGO_TASK} true`,
      `GET /v1/videos/${MODELGO_TASK}/content false`,
    ]);
    expect(t.slept).toEqual([10_000, 10_000]);
    expect(t.spentToday()).toBeCloseTo(0.3048);
  });

  it("tags each image with its role, sends sound only when asked, reads a task_id, and says the length ModelGo made when it differs", async () => {
    const t = setup();
    writeFileSync(join(t.folder, "owl.png"), PNG);
    t.fake.script.taskField = "task_id";
    t.fake.script.steps = [{ status: "completed" }];
    t.fake.script.duration = 8;
    const image = { type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } };
    const outcome = await t.make({ first_frame: "owl.png", last_frame: "owl.png", references: ["owl.png"], audio: false, save_as: "a.mp4" });
    expect(text(outcome)).toContain("Saved a.mp4 (8 s, 720p, 16:9, without audio), made by veo-3.1-lite on ModelGo for about $0.18. It is 8 s long, not the 6 s asked.");
    expect(t.posts()[0]!.body).toEqual({
      model: "veo-3.1-lite", resolution: "720p", ratio: "16:9", duration: 6, generate_audio: false,
      content: [{ type: "text", text: "an owl lands on a brass compass" }, { ...image, role: "first_frame" }, { ...image, role: "last_frame" }, { ...image, role: "reference_image" }],
    });
    expect(t.media.cards()[0]).toMatchObject({ status: "done", seconds: 8 });
  });

  it("never sends a task again after a 5xx, and never looks for it: only the unified API takes an Idempotency-Key", async () => {
    const t = setup();
    t.fake.script.create = { status: 503 };
    expect(await t.make()).toEqual(refusedWith(504, { error: "ModelGo answered HTTP 503 when the clip was sent (model veo-3.1-lite), so a job may have started" }));
    expect(t.posts()).toHaveLength(1);
    expect(t.posts()[0]!.idempotencyKey).toBeUndefined();
    expect(t.fake.requests.some((request) => request.path.startsWith("/v1/modelgo/videos"))).toBe(false);
    expect(t.spentToday()).toBeCloseTo(0.3048);
  });

  it("prices the clip from the catalog before anything is sent, refuses a model priced per token, and leaves out a model only on another vendor's API", async () => {
    const t = setup();
    expect(text(await t.make({ quote: true }))).toBe("This clip would cost about $0.30 (veo-3.1-lite, 6 s, 720p, 16:9). Nothing was made.");
    expect(text(await t.make({ quote: true, audio: false, seconds: 8, resolution: "1080p" }))).toBe("This clip would cost about $0.41 (veo-3.1-lite, 8 s, 1080p, 16:9, without audio). Nothing was made.");
    expect(text(await t.make({ quote: true, model: "heygen-video-1", seconds: 10 }))).toBe("This clip would cost about $0.36 (heygen-video-1, 10 s, 768p, 16:9). Nothing was made.");
    expect(text(await t.make({ model: "doubao-seedance-2.0" }))).toBe("The price of a 720p clip from doubao-seedance-2.0 cannot be worked out from its catalog entry, so nothing was made. Use another model.");
    expect(text(await t.make({ model: "wan3.0-video" }))).toBe("ModelGo has no video model wan3.0-video. Leave model out to use the person's own choice.");
    expect(t.posts()).toEqual([]);
  });

  it("uses the first priced model the key lists when it does not list the default", async () => {
    const t = setup();
    t.fake.script.models = t.fake.script.models.filter((model) => model.id !== "veo-3.1-lite");
    expect(text(await t.make({ quote: true }))).toBe("This clip would cost about $0.38 (minimax-h3, 5 s, 768p, 16:9). Nothing was made.");
  });

  it("frees the day's dollars when the task fails and ModelGo says it was not charged, and shows its trimmed error without the key", async () => {
    const t = setup();
    t.fake.script.steps = [{ status: "in_progress" }, { status: "failed", error: { code: "task_expired", message: `no result\n before ${KEY}` }, billing: { status: "not_charged" } }];
    expect(await t.make()).toEqual(refusedWith(502, { error: "The clip failed: task_expired: no result before [key]. ModelGo usually does not charge for a clip that was not made." }));
    expect(t.posts()).toHaveLength(1);
    expect(t.spentToday()).toBe(0);
  });

  it("waits as long as ModelGo asks when it rate limits a poll", async () => {
    const t = setup();
    t.fake.script.steps = [{ http: 429, retryAfter: 30 }, { http: 503 }, { status: "completed" }];
    expect((await t.make()).status).toBe(201);
    expect(t.slept).toEqual([30_000, 10_000]);
  });

  it("turns ModelGo's documented refusals into sentences and frees the day's dollars", async () => {
    const refusals: Array<[number, unknown, string]> = [
      [400, { error: { code: 400, message: "model does not offer content_generation", metadata: { error_class: "model_protocol_not_offered" } } },
        "ModelGo does not offer veo-3.1-lite on an API clips can be made with here (it needs ModelGo's task API). Pick another ModelGo model in Settings → AI → Video generation."],
      [402, { error: { code: 402, metadata: { error_class: "billing_insufficient" } } },
        "Your ModelGo balance has run out, so billing stopped this request. Top up in the ModelGo console, then run it again."],
    ];
    for (const [status, body, sentence] of refusals) {
      const t = setup();
      t.fake.script.create = { status, body };
      expect(await t.make()).toEqual(refusedWith(502, { error: `No clip was made and nothing was charged: ${sentence}` }));
      expect(t.posts()).toHaveLength(1);
      expect(t.spentToday()).toBe(0);
    }
  });

  it("never sends the key off api.modelgo.ai, never fetches a clip link elsewhere, and never shows the link", async () => {
    for (const off of ["https://api.modelgo.ai.evil.example/clip.mp4", "http://api.modelgo.ai/v1/videos/x/content", "https://modelgo-web-api.modelgo.ai/clip.mp4"]) {
      const t = setup();
      t.fake.script.clipUrl = off;
      const outcome = await t.make({ save_as: "a.mp4" });
      expect(text(outcome)).toBe("ModelGo made the clip and charged for it, but ModelGo gave a download address that is not on api.modelgo.ai, so the clip was not fetched.");
      expect(t.fake.requests.map((request) => request.path)).not.toContain(new URL(off).pathname);
      expect(readdirSync(t.folder)).toEqual([]);
    }
    const t = setup();
    const outcome = await t.make();
    expect(outcome.status).toBe(201);
    for (const shown of [JSON.stringify(outcome), JSON.stringify(t.media.cards())]) {
      expect(shown).not.toContain(MODELGO_CLIP_URL);
      expect(shown).not.toContain(MODELGO_TASK);
    }
    expect(t.keyedHosts()).toEqual(new Set(["api.modelgo.ai"]));
    expect(t.fake.requests.filter((request) => request.host === "modelgo-web-api.modelgo.ai").every((request) => !request.keyed)).toBe(true);
  });
});

describe("generate_video on a ModelGo key, on the unified video API for a model the catalog lists there", () => {
  it("orders the clip with an Idempotency-Key, follows the task to completed and downloads outputs[0]", async () => {
    const t = setup(UNIFIED);
    t.fake.script.steps = [{ status: "queued" }, { status: "completed", billing: { status: "settled", amount: "0.25", currency: "USD" } }];
    t.fake.script.duration = 5;
    expect(text(await t.make({ save_as: "a.mp4" }))).toContain("Saved a.mp4 (5 s, 720p, 16:9), made by unified-video-1 on ModelGo for $0.25.");
    expect(t.posts()).toEqual([{
      method: "POST", host: "api.modelgo.ai", path: "/v1/modelgo/videos", keyed: true, idempotencyKey: expect.stringMatching(/^omb-[\w-]{36}$/),
      body: { model: "unified-video-1", prompt: "an owl lands on a brass compass", duration: 5, resolution: "720p", aspect_ratio: "16:9" },
    }]);
    expect(t.spentToday()).toBeCloseTo(0.25);
  });

  it("finds a task whose create answered 5xx by its Idempotency-Key, follows it, and is charged once", async () => {
    const t = setup(UNIFIED);
    t.fake.script.create = { status: 503 };
    t.fake.script.createdAnyway = true;
    expect((await t.make({ save_as: "a.mp4" })).status).toBe(201);
    const [post] = t.posts();
    expect(t.posts()).toHaveLength(1);
    expect(t.fake.requests.find((request) => request.path.startsWith("/v1/modelgo/videos?"))).toMatchObject({ method: "GET", keyed: true, path: `/v1/modelgo/videos?idempotency_key=${post!.idempotencyKey}` });
    expect(t.spentToday()).toBeCloseTo(0.3048);
  });

  it("keeps the clip counted when the lookup finds no task yet, and never sends it again or to another model", async () => {
    const t = setup(UNIFIED);
    t.fake.script.create = { status: 502 };
    expect(await t.make()).toEqual(refusedWith(504, { error: "ModelGo answered HTTP 502 when the clip was sent (model unified-video-1), so a job may have started" }));
    expect(t.posts()).toHaveLength(1);
    expect(t.spentToday()).toBeGreaterThan(0);
  });

  it("names each field the unified API refused with the values it takes", async () => {
    const t = setup(UNIFIED);
    t.fake.script.create = { status: 400, body: { error: { code: 400, metadata: { admission_code: "unsupported_value", admission_problems: [
      { param: "aspect_ratio", code: "unsupported_value", reason: "value is outside the guaranteed enum", allowed: ["16:9", "9:16"] },
    ] } } } };
    expect(await t.make({ aspect: "1:1" })).toEqual(refusedWith(502, { error: "No clip was made and nothing was charged: ModelGo did not take this request for unified-video-1: aspect_ratio must be one of 16:9, 9:16." }));
    expect(t.spentToday()).toBe(0);
  });
});
