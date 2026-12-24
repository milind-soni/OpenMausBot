import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { recordMediaCards } from "../testing/media-card-recorder.ts";
import { FAKE_CLIP, startFakeOpenRouterVideo, type FakeOpenRouterVideo } from "../testing/fake-openrouter-video.ts";
import { createVideoDailyCap, VIDEO_DAY_FILE } from "../video-daily-cap.ts";
import { createVideoProviders, VIDEO_DEADLINE_MS, type VideoCredentials } from "../video-generation.ts";
import { createVideoToolRoutes, generateVideoForTurn, VIDEO_MESSAGES, type VideoToolDeps } from "./video-tools.ts";
import { PASS } from "./table.ts";

const KEY = "sk-or-v1-secret";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "omb-video-tools-")));

let fakes: FakeOpenRouterVideo[] = [];
afterEach(async () => {
  await Promise.all(fakes.map((fake) => fake.stop()));
  fakes = [];
});

async function setup(options: { cfg?: VideoCredentials; personTurn?: boolean } = {}) {
  const fake = await startFakeOpenRouterVideo();
  fakes.push(fake);
  const folder = scratch(), dataDir = scratch();
  const slept: number[] = [];
  let time = 0;
  const stop = new AbortController();
  const media = recordMediaCards();
  const deps: VideoToolDeps = {
    cfg: options.cfg ?? { openrouter: { key: KEY } },
    providers: createVideoProviders(fake.fetch),
    personTurn: options.personTurn ?? true,
    turn: "turn-1",
    card: (ask) => media.open({ threadId: "thread", turnId: "turn-1" }, ask),
    show: async (saved) => ({ kind: "file" as const, path: `/store/${saved}`, mime: "video/mp4", name: saved.split("/").at(-1)!, source: join(folder, saved) }),
    clips: new Map(),
    threadId: "thread",
    daily: createVideoDailyCap(dataDir),
    folders: async () => ({ roots: [folder], vmWorkspace: null }),
    tempDir: join(dataDir, "video-tmp"),
    signal: stop.signal,
    clock: { now: () => time, sleep: async (ms) => { slept.push(ms); time += ms; } },
    now: () => new Date(2026, 11, 1, 19, 30, 5),
  };
  const make = (args: Record<string, unknown> = {}) => generateVideoForTurn({ prompt: "an owl lands on a brass compass", ...args }, deps);
  const sent = (method: string, path: RegExp) => fake.requests.filter((request) => request.method === method && path.test(request.path));
  const submits = () => sent("POST", /\/videos$/);
  const spentToday = () => existsSync(join(dataDir, VIDEO_DAY_FILE)) ? (JSON.parse(readFileSync(join(dataDir, VIDEO_DAY_FILE), "utf8")) as { usd: number }).usd : 0;
  return { fake, folder, dataDir, deps, make, cards: media.cards, files: media.files, submits, sent, slept, stop, spentToday };
}

const text = (outcome: { body: { text: string } | { error: string } }) => "text" in outcome.body ? outcome.body.text : outcome.body.error;

describe("generate_video for a turn", () => {
  it("saves the clip in the working folder, says what it cost, and sends the key to openrouter.ai only", async () => {
    const t = await setup();
    const outcome = await t.make();
    expect(outcome).toEqual({ status: 201, body: { text: "Saved videos/clip-20261201-193005.mp4 (5 s, 720p, 16:9, with audio), made by google/gemini-omni-1.2-flash on OpenRouter for $0.33. The person sees the clip in the chat now, so do not attach it again." } });
    expect(t.cards()).toEqual([{
      tool: "generate_video", prompt: "an owl lands on a brass compass", aspect: "16:9", status: "done", model: "google/gemini-omni-1.2-flash", seconds: 5, resolution: "720p", usd: 0.33,
    }]);
    expect(t.files()).toEqual([{ kind: "file", path: "/store/videos/clip-20261201-193005.mp4", mime: "video/mp4", name: "clip-20261201-193005.mp4", source: join(t.folder, "videos/clip-20261201-193005.mp4") }]);
    expect(readFileSync(join(t.folder, "videos/clip-20261201-193005.mp4"))).toEqual(FAKE_CLIP);
    expect(t.submits().map((request) => request.body)).toEqual([{ model: "google/gemini-omni-1.2-flash", prompt: "an owl lands on a brass compass", duration: 5, resolution: "720p", aspect_ratio: "16:9" }]);
    expect(t.fake.requests.filter((request) => request.keyed).map((request) => request.host)).toEqual(["openrouter.ai", "openrouter.ai", "openrouter.ai"]);
    expect(t.fake.requests.find((request) => request.path.endsWith("/videos/models"))?.keyed).toBe(false);
    expect(readdirSync(t.deps.tempDir)).toEqual([]);
    expect(t.spentToday()).toBe(0.33);
  });

  it("makes nothing in a turn no person started, and asks no provider", async () => {
    const t = await setup({ personTurn: false });
    expect(await t.make()).toEqual({ status: 403, body: { error: VIDEO_MESSAGES.notPerson } });
    expect(t.fake.requests).toEqual([]);
    expect(t.cards()).toEqual([]);
  });

  it("points the person to Settings when no key is saved, and when the thread has no live turn says so", async () => {
    const t = await setup({ cfg: {} });
    expect(await t.make()).toEqual({ status: 409, body: { error: VIDEO_MESSAGES.notSetUp } });
    expect(t.fake.requests).toEqual([]);
    const live = await setup();
    live.deps.turn = null;
    expect(await live.make()).toEqual({ status: 409, body: { error: VIDEO_MESSAGES.noTurn } });
  });

  it("stops at the clips allowed per reply, counting clips still being made, and starts again on the next turn", async () => {
    const t = await setup({ cfg: { openrouter: { key: KEY }, videoGen: { maxPerTurn: 1 } } });
    const [first, second] = await Promise.all([t.make({ save_as: "a.mp4" }), t.make({ save_as: "b.mp4" })]);
    expect([first.status, second.status]).toEqual([201, 429]);
    expect(text(second)).toContain("already has 1 clips");
    expect(t.submits()).toHaveLength(1);
    t.deps.turn = "turn-2";
    expect((await t.make({ save_as: "c.mp4" })).status).toBe(201);
  });

  it("frees the reply's place and the day's dollars when OpenRouter turns the request down, and never shows its body", async () => {
    const t = await setup({ cfg: { openrouter: { key: KEY }, videoGen: { maxPerTurn: 1, dailyUsd: 1 } } });
    t.fake.script.submitStatus = 402;
    const refused = await t.make();
    expect(refused).toEqual({ status: 502, body: { error: "No clip was made and nothing was charged: the OpenRouter balance or key limit does not cover this clip (HTTP 402, model google/gemini-omni-1.2-flash)." } });
    expect(t.spentToday()).toBe(0);
    t.fake.script.submitStatus = 202;
    expect((await t.make()).status).toBe(201);
  });

  it("stops at the day's dollar cap before sending anything, across a restart", async () => {
    const t = await setup({ cfg: { openrouter: { key: KEY }, videoGen: { dailyUsd: 1 } } });
    t.fake.script.polls = [{ status: "completed", cost: 0.7 }];
    expect((await t.make({ save_as: "a.mp4" })).status).toBe(201);
    const restarted = { ...t.deps, daily: createVideoDailyCap(t.dataDir) };
    const capped = await generateVideoForTurn({ prompt: "another", save_as: "b.mp4" }, restarted);
    expect(capped).toEqual({ status: 429, body: { error: VIDEO_MESSAGES.dailyCap(0.7, 1, 0.34752) } });
    expect(text(capped)).toContain("spent $0.70 on clips today and the person allows $1.00 a day, so this $0.35 clip was not made");
    expect(t.submits()).toHaveLength(1);
    expect(existsSync(join(t.folder, "b.mp4"))).toBe(false);
  });

  it("quotes the price and settings without spending, counting or saving anything", async () => {
    const t = await setup({ cfg: { openrouter: { key: KEY }, videoGen: { maxPerTurn: 1, dailyUsd: 1 } } });
    const quote = await t.make({ quote: true, aspect: "9:16", seconds: 8 });
    expect(quote).toEqual({ status: 200, body: { text: "This clip would cost about $0.56 (google/gemini-omni-1.2-flash, 8 s, 720p, 9:16, with audio). Nothing was made." } });
    expect(t.fake.requests.map((request) => [request.path, request.keyed])).toEqual([["/api/v1/videos/models", false]]);
    expect(t.spentToday()).toBe(0);
    expect(readdirSync(t.folder)).toEqual([]);
    expect((await t.make()).status).toBe(201);
  });

  it("says before each clip it sends which provider bills it and the day's cap, and nothing for a quote", async () => {
    const t = await setup({ cfg: { openrouter: { key: KEY }, videoGen: { dailyUsd: 5 } } });
    const told: Array<[string, number]> = [];
    t.deps.firstClip = (provider, cap) => { told.push([provider, cap]); };
    await t.make({ quote: true });
    expect(told).toEqual([]);
    expect((await t.make()).status).toBe(201);
    expect(told).toEqual([["OpenRouter", 5]]);
  });

  it("snaps the length up to one the model makes, or to its longest, and the size to its nearest", async () => {
    const t = await setup();
    expect(text(await t.make({ quote: true, model: "google/veo-3.1", seconds: 5 }))).toContain("(google/veo-3.1, 6 s, 720p, 16:9, with audio)");
    expect(text(await t.make({ quote: true, model: "google/veo-3.1", seconds: 30, audio: false }))).toContain("about $1.60 (google/veo-3.1, 8 s, 720p, 16:9, without audio)");
    expect(text(await t.make({ quote: true, model: "minimax/hailuo-3", resolution: "480p" }))).toContain("(minimax/hailuo-3, 5 s, 2K, 16:9, with audio)");
    expect(text(await t.make({ quote: true, resolution: "480p" }))).toContain("5 s, 360p, 16:9");
  });

  it("refuses a shape the model does not make, naming the ones it does", async () => {
    const t = await setup();
    expect(await t.make({ model: "google/veo-3.1", aspect: "1:1" })).toEqual({ status: 400, body: { error: "google/veo-3.1 does not make 1:1 clips. It makes: 16:9, 9:16." } });
    expect(t.submits()).toEqual([]);
  });

  it("refuses a model whose price cannot be worked out, or that is not in the catalog, and a catalog that cannot be loaded", async () => {
    const t = await setup();
    expect(text(await t.make({ model: "fixture/unpriced-1" }))).toBe("The price of a 720p clip from fixture/unpriced-1 cannot be worked out from its catalog entry, so nothing was made. Use another model.");
    expect(text(await t.make({ model: "runway/aleph-2" }))).toContain("its price cannot be worked out");
    expect(await t.make({ model: "acme/missing" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("OpenRouter has no video model acme/missing") } });
    const down = await setup();
    down.fake.script.catalogStatus = 503;
    expect(await down.make()).toEqual({ status: 502, body: { error: VIDEO_MESSAGES.noCatalog("OpenRouter") } });
    expect([...t.submits(), ...down.submits()]).toEqual([]);
  });

  it("sends frame and reference images from the working folder as data URLs, and prices each image a model charges for", async () => {
    const t = await setup();
    writeFileSync(join(t.folder, "start.png"), PNG);
    writeFileSync(join(t.folder, "look.png"), PNG);
    const outcome = await t.make({ model: "x-ai/grok-imagine-video-1.5-lite", first_frame: "start.png", references: ["look.png"], audio: false });
    expect(outcome.status).toBe(201);
    const url = `data:image/png;base64,${PNG.toString("base64")}`;
    expect(t.submits()[0]?.body).toMatchObject({
      generate_audio: false,
      frame_images: [{ type: "image_url", image_url: { url }, frame_type: "first_frame" }],
      input_references: [{ type: "image_url", image_url: { url } }],
    });
    expect(text(await t.make({ quote: true, model: "x-ai/grok-imagine-video-1.5-lite", first_frame: "start.png", references: ["look.png"] }))).toContain("about $0.17");
  });

  it("refuses a frame image outside the working folder, and a frame the model does not take", async () => {
    const t = await setup();
    const outside = join(scratch(), "secret.png");
    writeFileSync(outside, PNG);
    writeFileSync(join(t.folder, "end.png"), PNG);
    expect(await t.make({ first_frame: outside })).toEqual({ status: 400, body: { error: "Only files in your working folder can be read. Save it there first." } });
    expect(await t.make({ references: ["../secret.png"] })).toMatchObject({ status: 400 });
    expect(await t.make({ model: "x-ai/grok-imagine-video-1.5-lite", last_frame: "end.png" })).toEqual({ status: 400, body: { error: "x-ai/grok-imagine-video-1.5-lite does not take a last frame. It takes: first frame." } });
    expect(t.submits()).toEqual([]);
  });

  it("animates an image attached in this conversation, though it sits outside the working folder", async () => {
    const t = await setup();
    const upload = join(scratch(), "orb.png");
    writeFileSync(upload, PNG);
    t.deps.attached = (file) => (file === upload ? upload : null);
    expect(await t.make({ first_frame: upload, quote: true })).toMatchObject({ status: 200 });
    expect(await t.make({ first_frame: join(scratch(), "other.png") })).toMatchObject({ status: 400 });
  });

  it("refuses a save path that leaves the working folder or names a file that is there, before spending", async () => {
    const t = await setup();
    writeFileSync(join(t.folder, "taken.mp4"), "old");
    expect(await t.make({ save_as: "../escape.mp4" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("only be saved in your working folder") } });
    expect(await t.make({ save_as: "taken.mp4" })).toEqual({ status: 400, body: { error: "taken.mp4 already exists, choose another name." } });
    expect(await t.make({ save_as: "clip.mov" })).toMatchObject({ status: 400 });
    expect(t.submits()).toEqual([]);
    expect(readFileSync(join(t.folder, "taken.mp4"), "utf8")).toBe("old");
    expect(t.spentToday()).toBe(0);
  });

  it("never sends the key to an address off openrouter.ai, whatever OpenRouter's answer names", async () => {
    const t = await setup();
    t.fake.script.pollingUrl = "https://openrouter.ai.evil.example/api/v1/videos/job-1";
    const lost = await t.make({ save_as: "a.mp4" });
    expect(lost).toMatchObject({ status: 504, body: { error: expect.stringContaining("not on openrouter.ai, so the job was not followed. It may still finish and be charged") } });
    t.fake.script.pollingUrl = "https://eu.openrouter.ai/api/v1/videos/job-1";
    t.fake.script.polls = [{ status: "completed", cost: 0.2, urls: ["http://openrouter.ai/api/v1/videos/job-1/content"] }];
    const unfetched = await t.make({ save_as: "b.mp4" });
    expect(unfetched).toMatchObject({ status: 502, body: { error: expect.stringContaining("made the clip and charged for it, but OpenRouter gave a download address that is not on openrouter.ai") } });
    expect(new Set(t.fake.requests.filter((request) => request.keyed).map((request) => request.host))).toEqual(new Set(["openrouter.ai", "eu.openrouter.ai"]));
    expect(readdirSync(t.folder)).toEqual([]);
    expect(t.spentToday()).toBeCloseTo(0.34752 + 0.2);
  });

  it("never sends a clip again after a 5xx: a paid job may exist, so the estimate stays counted", async () => {
    const t = await setup();
    t.fake.script.submitStatus = 503;
    const outcome = await t.make();
    expect(outcome).toEqual({ status: 504, body: { error: "OpenRouter answered HTTP 503 when the clip was sent (model google/gemini-omni-1.2-flash), so a job may have started" } });
    expect(t.submits()).toHaveLength(1);
    expect(t.spentToday()).toBeCloseTo(0.34752);
  });

  it("reports a failed job with its trimmed error and not the key, once", async () => {
    const t = await setup();
    t.fake.script.polls = [{ status: "pending" }, { status: "failed", error: `moderation\n blocked ${KEY} ${"x".repeat(500)}` }];
    const outcome = await t.make({ save_as: "a.mp4" });
    expect(outcome.status).toBe(502);
    expect(text(outcome)).toMatch(/^The clip failed: moderation blocked \[key\] x+\. OpenRouter usually does not charge for a clip that was not made\.$/);
    expect(text(outcome).length).toBeLessThan(420);
    expect(t.submits()).toHaveLength(1);
    expect(readdirSync(t.folder)).toEqual([]);
    expect(t.cards()).toEqual([expect.objectContaining({ status: "failed", savedAs: "a.mp4", reason: expect.stringMatching(/^The clip failed: moderation blocked \[key\] x+/) })]);
  });

  it("polls every 10 s for the first minute and every 20 s after, waits as a 429 asks, and rides out a 5xx", async () => {
    const t = await setup();
    t.fake.script.polls = [...Array.from({ length: 6 }, () => ({ status: "in_progress" as const })), { http: 429, retryAfter: 45 }, { http: 502 }, { status: "completed", cost: 0.4 }];
    expect((await t.make()).status).toBe(201);
    expect(t.slept).toEqual([10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 45_000, 20_000]);
    expect(t.submits()).toHaveLength(1);
  });

  it("gives up after 14 minutes saying the job may still be charged, without sending it again", async () => {
    const t = await setup();
    t.fake.script.polls = [{ status: "in_progress" }];
    const outcome = await t.make();
    expect(outcome).toEqual({ status: 504, body: { error: "OpenRouter had not finished the clip after 14 minutes. It may still finish and be charged. Do not make it again without asking the person." } });
    expect(t.slept.reduce((sum, ms) => sum + ms, 0)).toBe(VIDEO_DEADLINE_MS);
    expect(t.submits()).toHaveLength(1);
    expect(t.spentToday()).toBeCloseTo(0.34752);
  });

  it("stops polling when the tool call is stopped, and says the job may still be charged", async () => {
    const t = await setup();
    t.fake.script.polls = [{ status: "in_progress" }];
    t.deps.clock = { now: () => 0, sleep: async () => { t.stop.abort(); } };
    const outcome = await t.make();
    expect(outcome).toEqual({ status: 504, body: { error: "The call was stopped while OpenRouter was making the clip. It may still finish and be charged. Do not make it again without asking the person." } });
    expect(t.sent("GET", /\/videos\/job-1$/)).toHaveLength(1);
    expect(t.spentToday()).toBeCloseTo(0.34752);
  });

  it("fetches a finished clip again when it is not served yet, and keeps a WebM as .webm", async () => {
    const t = await setup();
    t.fake.script.contentStatus = 409;
    t.deps.clock = { now: () => 0, sleep: async () => { t.fake.script.contentStatus = 200; } };
    t.fake.script.contentType = "video/webm";
    expect(text(await t.make({ save_as: "shots/hook.mp4" }))).toContain("Saved shots/hook.webm (");
    expect(readFileSync(join(t.folder, "shots/hook.webm"))).toEqual(FAKE_CLIP);
    expect(t.submits()).toHaveLength(1);
  });
});

describe("the generate_video route", () => {
  async function served() {
    const t = await setup();
    const live = new Map([["thread", "turn-1"]]);
    const routes = createVideoToolRoutes({ config: () => t.deps.cfg, providers: t.deps.providers, dataDir: t.dataDir, conversationImage: () => null, liveTurn: (threadId) => live.get(threadId), card: (_turn, ask) => t.deps.card(ask), clock: t.deps.clock });
    const passed: unknown[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        void routes.internal({
          method: req.method ?? "", path: req.url ?? "", res,
          json: (out, status, sent) => { out.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(sent)); },
          readBody: async () => JSON.parse(body) as unknown, folders: t.deps.folders, threadId: "thread", requireActive: () => {}, personTurn: true, show: t.deps.show,
        }).then((out) => { if (out === PASS) { passed.push(req.url); res.writeHead(404).end(); } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    fakes.push({ ...t.fake, stop: () => new Promise((resolve) => server.close(() => resolve())) });
    return { ...t, base, passed, server };
  }

  it("makes a clip over HTTP for the bot's tool call and leaves other paths to the next route", async () => {
    const r = await served();
    const response = await fetch(`${r.base}/api/internal/videos/generate`, { method: "POST", body: JSON.stringify({ fromBotId: "bot", fromThreadId: "thread", prompt: "an owl", save_as: "owl.mp4" }) });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ text: expect.stringContaining("Saved owl.mp4 (5 s, 720p, 16:9, with audio)") });
    expect(readFileSync(join(r.folder, "owl.mp4"))).toEqual(FAKE_CLIP);
    expect(r.cards()).toEqual([expect.objectContaining({ status: "done", savedAs: "owl.mp4", seconds: 5 })]);
    expect(r.files()).toEqual([undefined]);
    expect((await fetch(`${r.base}/api/internal/images/generate`, { method: "POST", body: "{}" })).status).toBe(404);
    expect(r.passed).toEqual(["/api/internal/images/generate"]);
  });

  it("stops following the job when the bot's tool call goes away", async () => {
    const r = await served();
    r.fake.script.polls = [{ status: "in_progress" }];
    const gone = new AbortController();
    let wake!: () => void;
    r.deps.clock!.sleep = (_ms, signal) => new Promise((resolve) => {
      wake = resolve;
      signal.addEventListener("abort", () => resolve());
      gone.abort();
    });
    await expect(fetch(`${r.base}/api/internal/videos/generate`, { method: "POST", body: JSON.stringify({ prompt: "an owl" }), signal: gone.signal })).rejects.toThrow();
    await expect.poll(() => r.spentToday()).toBeCloseTo(0.34752);
    wake();
    expect(r.sent("GET", /\/videos\/job-1$/)).toHaveLength(1);
  });
});
