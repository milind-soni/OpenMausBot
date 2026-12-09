import { describe, expect, it } from "vitest";
import type { MediaCard } from "../../shared/media-card";
import { isWorkingFile, mediaFile, mediaFileName, mediaMeta, mediaPhase, mediaTileRatio, workingFileStrips } from "./media-card";

const making: MediaCard = { tool: "generate_image", prompt: "A quiet harbour at sunrise, seen from a hill", aspect: "16:9", status: "making" };
const done: Extract<MediaCard, { status: "done" }> = { ...making, status: "done", model: "gpt-image-2", width: 1536, height: 1024 };
const picture = { kind: "image" as const, path: "/a.png", mime: "image/png" };

describe("a media card's phase", () => {
  it("is making only while the bot is still working", () => {
    expect(mediaPhase(making, true)).toBe("making");
    expect(mediaPhase(making, false)).toBe("stalled");
  });
  it("is what the card says once it ended, working or not", () => {
    expect(mediaPhase(done, false)).toBe("done");
    expect(mediaPhase({ ...making, status: "failed", reason: "Refused." }, true)).toBe("failed");
  });
});

describe("a media card's tile", () => {
  it("has the shape asked for until the file is made, then the file's own", () => {
    expect(mediaTileRatio(making)).toBeCloseTo(16 / 9);
    expect(mediaTileRatio(done)).toBeCloseTo(1.5);
  });
  it("is square for an image and wide for a clip when no shape was asked for", () => {
    expect(mediaTileRatio({ tool: "edit_image", prompt: "x", status: "making" })).toBe(1);
    expect(mediaTileRatio({ tool: "generate_video", prompt: "x", status: "making" })).toBeCloseTo(16 / 9);
  });
  it("never grows taller than twice its width or wider than a banner", () => {
    expect(mediaTileRatio({ ...done, width: 100, height: 900 })).toBe(0.5);
    expect(mediaTileRatio({ ...done, width: 900, height: 100 })).toBe(2.4);
  });
});

describe("a made file's caption", () => {
  it("names an image's model as Settings does, with its size", () => {
    expect(mediaMeta(done)).toBe("GPT Image 2 · 1536 × 1024");
  });
  it("keeps a model it does not know by its id", () => {
    expect(mediaMeta({ ...done, model: "fixture-image", width: undefined, height: undefined })).toBe("fixture-image");
  });
  it("gives a clip's size, length and cost, and says when the cost is the price list's", () => {
    const clip: Extract<MediaCard, { status: "done" }> = { tool: "generate_video", prompt: "an owl", status: "done", model: "google/veo", resolution: "720p", seconds: 8, usd: 0.4 };
    expect(mediaMeta(clip)).toBe("google/veo · 720p · 8 s · $0.40");
    expect(mediaMeta({ ...clip, usdEstimated: true })).toBe("google/veo · 720p · 8 s · about $0.40");
  });
});

it("names a download from the prompt's first words", () => {
  expect(mediaFileName(making)).toBe("a-quiet-harbour-at-sunrise-seen");
  expect(mediaFileName({ ...making, prompt: "!!!" })).toBe("image");
  expect(mediaFileName({ tool: "generate_video", prompt: "…", status: "making" })).toBe("clip");
});

describe("the stored copy a card draws", () => {
  it("is the message's own attachment for a file the person asked for", () => {
    expect(mediaFile({ id: "a", kind: "text", media: done, attachments: [picture] })).toEqual(picture);
  });
  it("is the card's own copy for a working file, which the message does not attach", () => {
    expect(mediaFile({ id: "a", kind: "text", media: { ...done, savedAs: "board/1.png", attachments: [picture] } })).toEqual(picture);
    expect(mediaFile({ id: "a", kind: "text", media: { ...done, savedAs: "board/1.png" } })).toBeNull();
  });
  it("is nothing until the file is made", () => {
    expect(mediaFile({ id: "a", kind: "text", media: making, attachments: [picture] })).toBeNull();
  });
});

describe("working files in the transcript", () => {
  const file = (id: string) => ({ id, kind: "text", media: { ...done, savedAs: `board/${id}.png` } });
  const full = (id: string) => ({ id, kind: "text", media: done });
  const activity = (id: string) => ({ id, kind: "activity" });
  const reply = (id: string) => ({ id, kind: "text" });

  it("are the cards made with save_as", () => {
    expect(isWorkingFile(done)).toBe(false);
    expect(isWorkingFile({ ...making, savedAs: "board/1.png" })).toBe(true);
  });

  it("draw one strip for a run, with the bot's activity lines between them", () => {
    const strips = workingFileStrips([file("a"), activity("x"), file("b"), activity("y"), file("c")]);
    expect(strips.get("a")?.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(strips.get("b")).toBeNull();
    expect(strips.get("c")).toBeNull();
  });

  it("start a new strip after a reply or a full card, and leave full cards alone", () => {
    const strips = workingFileStrips([file("a"), reply("r"), file("b"), full("f"), file("c")]);
    expect([...strips.keys()]).toEqual(["a", "b", "c"]);
    expect(strips.get("a")?.map((row) => row.id)).toEqual(["a"]);
    expect(strips.get("b")?.map((row) => row.id)).toEqual(["b"]);
    expect(strips.get("c")?.map((row) => row.id)).toEqual(["c"]);
  });
});
