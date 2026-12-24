import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_LIMITS } from "../shared/app.ts";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

describe("video-studio skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const skill = skills.find((each) => each.manifest.id === "video-studio");
  const folder = join(process.cwd(), "skills", "video-studio");
  const guide = skill?.instructions ?? "";
  const assembly = readFileSync(join(folder, "assembly.md"), "utf8");
  const template = readFileSync(join(folder, "storyboard.html"), "utf8");
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((each) => each.manifest.id);

  it("mounts when a bot is asked to make or edit a video, and stays out of calls and talk about videos", () => {
    for (const text of ["Make me a 30 second UGC ad for MausBot", "make a video for our launch", "I need a video ad for Instagram",
      "can you create a video about our new feature?", "a promo video for the bake sale", "Turn this into a video", "animate this image",
      "edit my video so it's shorter", "stitch these clips together", "show me the storyboard first", "Render the storyboard in videos/tally/project.json"]) {
      expect(ids(text), text).toContain("video-studio");
    }
    for (const text of ["join the video call at 3", "make a video call to mom", "create a video call link for Friday", "summarize this YouTube video",
      "the video won't play on my phone", "watch this video and tell me what you think", "transcribe the video", "book a call for Friday"]) {
      expect(ids(text), text).not.toContain("video-studio");
    }
  });

  it("keeps the guide short and in plain words, and every file it names ships beside it", () => {
    expect(guide.split("\n").length).toBeLessThanOrEqual(190);
    expect(guide).not.toMatch(/\b(engines?|servers?)\b/i);
    for (const tool of ["generate_image", "generate_video", "generate_speech", "show_widget", "show_html", "attach_file", "quote: true"]) expect(guide).toContain(tool);
    for (const file of ["storyboard.html", "assembly.md"]) {
      expect(guide).toContain(file);
      expect(existsSync(join(folder, file)), file).toBe(true);
    }
  });

  it("pins every HyperFrames command to one exact version", () => {
    const runs = [...`${guide}\n${assembly}`.matchAll(/npx hyperframes(@\S+)?/g)];
    expect(runs.length).toBeGreaterThan(0);
    expect(new Set(runs.map((run) => run[1]))).toEqual(new Set([runs[0]?.[1]]));
    expect(runs[0]?.[1]).toMatch(/^@\d+\.\d+\.\d+$/);
  });

  it("ships a storyboard whose data block parses and that loads nothing from the network", () => {
    const block = template.match(/<script id="storyboard-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1] ?? "";
    const data = JSON.parse(block) as { shots: Array<Record<string, unknown>> };
    expect(data.shots.length).toBeGreaterThan(0);
    for (const field of ["id", "beat", "seconds", "line", "still", "state", "takes", "usd"]) expect(data.shots[0], field).toHaveProperty(field);
    expect(template).not.toMatch(/https?:\/\//);
    expect(Buffer.byteLength(template)).toBeLessThan(APP_LIMITS.htmlBytes / 16);
  });
});
