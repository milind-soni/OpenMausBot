import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { recordMediaCards } from "../testing/media-card-recorder.ts";
import { FAKE_DIRECT_CLIP, fakeDirectVideo } from "../testing/fake-direct-video.ts";
import { createVideoDailyCap, VIDEO_DAY_FILE } from "../video-daily-cap.ts";
import { createVideoProviders, type VideoCredentials } from "../video-generation.ts";
import { generateVideoForTurn, type VideoToolDeps } from "./video-tools.ts";

const KEY = "direct-secret-key";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const DATA_URL = `data:image/png;base64,${PNG.toString("base64")}`;
const GEMINI: VideoCredentials = { tts: { geminiKey: KEY } };
const XAI: VideoCredentials = { xai: { key: KEY } };
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "omb-video-direct-")));

function setup(cfg: VideoCredentials) {
  const fake = fakeDirectVideo();
  const folder = scratch(), dataDir = scratch();
  const slept: number[] = [];
  let time = 0;
  const media = recordMediaCards();
  const deps: VideoToolDeps = {
    cfg,
    providers: createVideoProviders(fake.fetch, fake.fetchPastLimit),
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
    now: () => new Date(2026, 11, 1, 19, 30, 5),
  };
  const make = (args: Record<string, unknown> = {}) => generateVideoForTurn({ prompt: "an owl lands on a brass compass", ...args }, deps);
  const posts = () => fake.requests.filter((request) => request.method === "POST");
  const keyedHosts = () => new Set(fake.requests.filter((request) => request.keyed).map((request) => request.host));
  const spentToday = () => existsSync(join(dataDir, VIDEO_DAY_FILE)) ? (JSON.parse(readFileSync(join(dataDir, VIDEO_DAY_FILE), "utf8")) as { usd: number }).usd : 0;
  return { fake, folder, make, posts, keyedHosts, slept, spentToday };
}

const text = (outcome: { body: { text: string } | { error: string } }) => "text" in outcome.body ? outcome.body.text : outcome.body.error;

describe("generate_video on a Gemini key", () => {
  it("waits out the provider's maintenance interval without ordering the paid clip again", async () => {
    const t = setup(GEMINI);
    t.fake.script.steps = [{ http: 503, retryAfter: 45 }, { state: "ACTIVE" }];
    const outcome = await t.make({ save_as: "owl.mp4" });
    expect(outcome.status).toBe(201);
    expect(t.slept).toEqual([45_000]);
    expect(t.posts()).toHaveLength(1);
    expect(readFileSync(join(t.folder, "owl.mp4"))).toEqual(FAKE_DIRECT_CLIP);
  });

  it("orders the clip from Gemini with the key saved for voices, waits for its file and saves it, priced from the model's listed rate", async () => {
    const t = setup(GEMINI);
    t.fake.script.steps = [{ state: "PROCESSING" }, { http: 503 }, { state: "ACTIVE" }];
    const outcome = await t.make({ seconds: 8, aspect: "9:16", save_as: "shots/owl.mp4" });
    expect(outcome.status).toBe(201);
    expect(text(outcome)).toContain("Saved shots/owl.mp4 (8 s, 720p, 9:16, with audio), made by gemini-omni-1.2-flash on Gemini for about $0.56.");
    expect(readFileSync(join(t.folder, "shots/owl.mp4"))).toEqual(FAKE_DIRECT_CLIP);
    expect(t.posts()).toEqual([{
      method: "POST", host: "generativelanguage.googleapis.com", path: "/v1beta/interactions", keyed: true,
      body: {
        model: "gemini-omni-1.2-flash", input: [{ type: "text", text: "an owl lands on a brass compass" }],
        response_format: { type: "video", aspect_ratio: "9:16", resolution: "720p", duration: "8s", delivery: "uri" }, store: true,
      },
    }]);
    expect(t.fake.requests.slice(1).map((request) => request.path)).toEqual([
      "/v1beta/files/clip-1", "/v1beta/files/clip-1", "/v1beta/files/clip-1", "/v1beta/files/clip-1:download?alt=media",
    ]);
    expect(t.slept).toEqual([10_000, 10_000]);
    expect(t.keyedHosts()).toEqual(new Set(["generativelanguage.googleapis.com"]));
    expect(t.spentToday()).toBeCloseTo(0.56);
  });

  it("uses the Gemini key saved for images when none is saved for voices", async () => {
    const t = setup({ imageGen: { geminiKey: KEY } });
    expect((await t.make()).status).toBe(201);
    expect(t.posts()).toHaveLength(1);
  });

  it("sends a first frame, or reference images, inline and says which they are", async () => {
    const t = setup(GEMINI);
    writeFileSync(join(t.folder, "owl.png"), PNG);
    const image = { type: "image", data: PNG.toString("base64"), mime_type: "image/png" };
    expect((await t.make({ first_frame: "owl.png", save_as: "a.mp4" })).status).toBe(201);
    expect((await t.make({ references: ["owl.png", "owl.png"], save_as: "b.mp4" })).status).toBe(201);
    expect(t.posts().map((post) => [post.body?.input, post.body?.generation_config])).toEqual([
      [[image, { type: "text", text: "an owl lands on a brass compass" }], { video_config: { task: "image_to_video" } }],
      [[image, image, { type: "text", text: "an owl lands on a brass compass" }], { video_config: { task: "reference_to_video" } }],
    ]);
  });

  it("refuses what the model does not make before anything is sent or spent", async () => {
    const t = setup(GEMINI);
    writeFileSync(join(t.folder, "owl.png"), PNG);
    expect(text(await t.make({ aspect: "1:1" }))).toBe("gemini-omni-1.2-flash does not make 1:1 clips. It makes: 16:9, 9:16.");
    expect(text(await t.make({ last_frame: "owl.png" }))).toContain("does not take a last frame. It takes: first frame.");
    expect(text(await t.make({ model: "veo-3.1-generate-preview" }))).toContain("Gemini has no video model veo-3.1-generate-preview.");
    expect(text(await t.make({ audio: false }))).toContain("No clip was made and nothing was charged: Gemini clips always have sound.");
    expect(text(await t.make({ first_frame: "owl.png", references: ["owl.png"] }))).toContain("a first frame or reference images, not both");
    expect(text(await t.make({ seconds: 15, resolution: "1080p", quote: true }))).toBe("This clip would cost about $1.56 (gemini-omni-1.2-flash, 15 s, 1080p, 16:9, with audio). Nothing was made.");
    expect(t.fake.requests).toEqual([]);
    expect(t.spentToday()).toBe(0);
  });

  it("frees the day's dollars when Gemini turns the order down, and never shows its body", async () => {
    const t = setup(GEMINI);
    t.fake.script.submitStatus = 429;
    const outcome = await t.make();
    expect(outcome).toEqual({ status: 502, body: { error: "No clip was made and nothing was charged: Gemini is rate limiting this key (HTTP 429, model gemini-omni-1.2-flash)." } });
    expect(t.spentToday()).toBe(0);
  });

  it("waits past Node fetch's five minutes for Gemini to answer the order with the clip", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const t = setup(GEMINI);
      t.fake.script.geminiAnswerAfterMs = 6 * 60_000;
      const made = t.make();
      await vi.waitFor(() => expect(t.posts()).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect((await made).status).toBe(201);
      expect(t.posts()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never sends a clip again after a 5xx: a paid job may exist, so the estimate stays counted", async () => {
    const t = setup(GEMINI);
    t.fake.script.submitStatus = 503;
    expect(await t.make()).toEqual({ status: 504, body: { error: "Gemini answered HTTP 503 when the clip was sent (model gemini-omni-1.2-flash), so a job may have started" } });
    expect(t.posts()).toHaveLength(1);
    expect(t.spentToday()).toBeCloseTo(0.35);
  });

  it("keeps the estimate counted when Gemini answers without a clip", async () => {
    const t = setup(GEMINI);
    t.fake.script.geminiAnswer = { id: "v1_fake", status: "failed", steps: [{ type: "model_output", content: [{ type: "text", text: "blocked" }] }] };
    const outcome = await t.make();
    expect(outcome).toEqual({ status: 502, body: { error: "Gemini answered without a clip (failed). It may still have charged for it" } });
    expect(t.posts()).toHaveLength(1);
    expect(t.spentToday()).toBeCloseTo(0.35);
  });

  it("follows a download handed on to Google's storage without the key, and nowhere else", async () => {
    const t = setup(GEMINI);
    t.fake.script.geminiRedirect = "https://storage.googleapis.com/clips/clip-1.mp4?sig=1";
    expect((await t.make({ save_as: "a.mp4" })).status).toBe(201);
    expect(t.fake.requests.at(-1)).toMatchObject({ host: "storage.googleapis.com", keyed: false });

    t.fake.script.geminiRedirect = "https://googleapis.com.evil.example/clip.mp4";
    const outcome = await t.make({ save_as: "b.mp4" });
    expect(outcome).toMatchObject({ status: 502, body: { error: expect.stringContaining("made the clip and charged for it, but Gemini gave a download address that is not Google's") } });
    expect(t.fake.requests.map((request) => request.host)).not.toContain("googleapis.com.evil.example");
    expect(t.keyedHosts()).toEqual(new Set(["generativelanguage.googleapis.com"]));
    expect(readdirSync(t.folder)).toEqual(["a.mp4"]);
  });
});

describe("generate_video on an xAI key", () => {
  it("orders the clip from xAI with the Grok key, polls the job and fetches the clip from x.ai without the key", async () => {
    const t = setup(XAI);
    t.fake.script.steps = [{ status: "pending" }, { http: 429, retryAfter: 30 }, { status: "done" }];
    const outcome = await t.make({ seconds: 6, resolution: "1080p", audio: false, save_as: "shots/owl.mp4" });
    expect(text(outcome)).toContain("Saved shots/owl.mp4 (6 s, 1080p, 16:9, without audio), made by grok-imagine-video-1.5 on xAI for about $0.48.");
    expect(readFileSync(join(t.folder, "shots/owl.mp4"))).toEqual(FAKE_DIRECT_CLIP);
    expect(t.fake.requests).toEqual([
      { method: "POST", host: "api.x.ai", path: "/v1/videos/generations", keyed: true, body: {
        model: "grok-imagine-video-1.5", prompt: "an owl lands on a brass compass", duration: 6, aspect_ratio: "16:9", resolution: "1080p", generate_audio: false,
      } },
      { method: "GET", host: "api.x.ai", path: "/v1/videos/req-1", keyed: true },
      { method: "GET", host: "api.x.ai", path: "/v1/videos/req-1", keyed: true },
      { method: "GET", host: "api.x.ai", path: "/v1/videos/req-1", keyed: true },
      { method: "GET", host: "vidgen.x.ai", path: "/clips/req-1/video.mp4", keyed: false },
    ]);
    expect(t.slept).toEqual([10_000, 30_000]);
    expect(t.spentToday()).toBeCloseTo(0.48);
  });

  it("sends frames and reference images as data URLs, on the model the person chose, whatever model the call names", async () => {
    const t = setup({ ...XAI, videoGen: { provider: "xai", model: "grok-imagine-video-1.5-lite" } });
    writeFileSync(join(t.folder, "owl.png"), PNG);
    expect(text(await t.make({ first_frame: "owl.png", references: ["owl.png"] }))).toContain("made by grok-imagine-video-1.5-lite on xAI for about $0.10");
    expect(text(await t.make({ last_frame: "owl.png" }))).toContain("grok-imagine-video-1.5-lite does not take a last frame");
    expect((await t.make({ model: "grok-imagine-video-1.5", first_frame: "owl.png", save_as: "b.mp4" })).status).toBe(201);
    expect(t.posts().map((post) => post.body)).toEqual([
      expect.objectContaining({ model: "grok-imagine-video-1.5-lite", image: { url: DATA_URL }, reference_images: [{ url: DATA_URL }] }),
      expect.objectContaining({ model: "grok-imagine-video-1.5-lite", image: { url: DATA_URL } }),
    ]);
  });

  it("refuses before anything is sent: a size references cannot have, a model xAI does not list, a shape it does not make", async () => {
    const t = setup(XAI);
    writeFileSync(join(t.folder, "owl.png"), PNG);
    expect(text(await t.make({ references: ["owl.png"], resolution: "1080p" }))).toContain("nothing was charged: with reference images or a last frame, xAI makes clips up to 720p");
    expect(text(await t.make({ model: "grok-imagine-video-9" }))).toContain("xAI has no video model grok-imagine-video-9.");
    expect(text(await t.make({ model: "grok-imagine-video", resolution: "1080p", quote: true }))).toBe("This clip would cost about $0.25 (grok-imagine-video, 5 s, 720p, 16:9, with audio). Nothing was made.");
    expect(t.fake.requests).toEqual([]);
    expect(t.spentToday()).toBe(0);
  });

  it("never sends a clip again after a 5xx, and frees the dollars after a refusal", async () => {
    const t = setup(XAI);
    t.fake.script.submitStatus = 500;
    expect(await t.make()).toEqual({ status: 504, body: { error: "xAI answered HTTP 500 when the clip was sent (model grok-imagine-video-1.5), so a job may have started" } });
    expect(t.posts()).toHaveLength(1);
    expect(t.spentToday()).toBeCloseTo(0.4);
    t.fake.script.submitStatus = 401;
    expect(await t.make()).toEqual({ status: 401, body: { error: "No clip was made and nothing was charged: xAI refused the key (HTTP 401, model grok-imagine-video-1.5)." } });
    expect(t.spentToday()).toBeCloseTo(0.4);
  });

  it("reports a failed job with its trimmed error and not the key", async () => {
    const t = setup(XAI);
    t.fake.script.steps = [{ status: "failed", error: `moderation\n blocked ${KEY}` }];
    expect(text(await t.make())).toBe("The clip failed: moderation blocked [key]. xAI usually does not charge for a clip that was not made.");
    expect(t.posts()).toHaveLength(1);
  });

  it("never fetches a clip from an address off x.ai, and never sends the key anywhere but api.x.ai", async () => {
    const t = setup(XAI);
    for (const off of ["https://vidgen.x.ai.evil.example/video.mp4", "http://vidgen.x.ai/video.mp4", "https://evilx.ai/video.mp4"]) {
      t.fake.script.xaiClipUrl = off;
      expect(text(await t.make({ save_as: "a.mp4" }))).toContain("xAI made the clip and charged for it, but xAI gave a download address that is not on x.ai");
    }
    expect(new Set(t.fake.requests.map((request) => request.host))).toEqual(new Set(["api.x.ai"]));
    expect(t.keyedHosts()).toEqual(new Set(["api.x.ai"]));
    expect(readdirSync(t.folder)).toEqual([]);
  });
});
