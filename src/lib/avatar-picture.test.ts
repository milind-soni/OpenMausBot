import { afterEach, beforeEach, expect, it, vi } from "vitest";

const stored: File[] = [];
vi.mock("./composer-attachments", () => ({
  IMAGE_MAX_BYTES: 10 * 1024 * 1024,
  imageAttachmentFromFile: vi.fn(async (file: File) => { stored.push(file); return { path: "/data/attachments/abc-1.webp" }; }),
}));
const { AVATAR_STORED_SIDE, avatarPicture, avatarTools, isAnimated, uploadAvatarPicture } = await import("./avatar-picture");

const MB = 1024 * 1024;
const text = (value: string) => new TextEncoder().encode(value);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const chunk = (name: string, data: number) => new Uint8Array([0, 0, 0, data, ...text(name), ...new Uint8Array(data + 4)]);
const png = (...chunks: Uint8Array[]) => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", 13), ...chunks.flatMap((one) => [...one])]);
const webp = (kind: string, flags: number) => new Uint8Array([...text(`RIFF\0\0\0\0WEBP${kind}`), 10, 0, 0, 0, flags, ...new Uint8Array(12)]);
const file = (head: Uint8Array, size = 3 * MB, type = "image/jpeg") =>
  new File([new Uint8Array(head), new Uint8Array(Math.max(0, size - head.length))], "ada.jpg", { type });

function tools({ width = 4032, height = 3024, bytes = 110_000, writesWebp = true, unreadable = false } = {}) {
  const drawn: Array<[number, number, string]> = [];
  const read = vi.fn(async () => { if (unreadable) throw new Error("bad"); return { width, height, close: vi.fn() } as never; });
  return {
    drawn, read,
    canvas: (w: number, h: number) => ({
      context: { drawImage() {}, imageSmoothingQuality: "low" } as unknown as CanvasRenderingContext2D,
      encode: async (asked: string) => {
        const type = asked === "image/webp" && !writesWebp ? "image/png" : asked;
        drawn.push([w, h, type]);
        return new Blob([new Uint8Array(bytes)], { type });
      },
    }),
  };
}

beforeEach(() => { stored.length = 0; vi.restoreAllMocks(); });
afterEach(() => vi.unstubAllGlobals());

it("a phone photo is stored at the avatar's size, keeping its shape so the focus can still move", async () => {
  const fake = tools();
  const small = await avatarPicture(file(JPEG), fake);
  expect([small.size, small.type]).toEqual([110_000, "image/webp"]);
  expect(fake.drawn).toEqual([[1365, AVATAR_STORED_SIDE, "image/webp"]]);
});

it("a heavy picture that is already small in pixels is written afresh, never enlarged", async () => {
  const fake = tools({ width: 600, height: 800 });
  await avatarPicture(file(png(chunk("IDAT", 1)), MB, "image/png"), fake);
  expect(fake.drawn).toEqual([[600, 800, "image/webp"]]);
});

it("a browser that can't write WebP sends a photo as JPEG and a picture that may be see-through as PNG", async () => {
  expect((await avatarPicture(file(JPEG), tools({ writesWebp: false }))).type).toBe("image/jpeg");
  expect((await avatarPicture(file(png(chunk("IDAT", 1))), tools({ writesWebp: false }))).type).toBe("image/png");
});

it.each([
  ["already light", file(JPEG, 1000)],
  ["over the upload limit, which still refuses it", file(JPEG, 10 * MB + 1)],
  ["a GIF", file(text("GIF89a"), MB, "image/gif")],
  ["an animated PNG", file(png(chunk("acTL", 8), chunk("IDAT", 1)), MB, "image/png")],
  ["an animated WebP", file(webp("VP8X", 0x02), MB, "image/webp")],
])("left alone without being read: %s", async (_why, original) => {
  const fake = tools();
  expect(await avatarPicture(original, fake)).toBe(original);
  expect(fake.read).not.toHaveBeenCalled();
});

it("the original is kept when this browser can't read it, or when writing it afresh saves nothing", async () => {
  const original = file(JPEG);
  expect(await avatarPicture(original, tools({ unreadable: true }))).toBe(original);
  expect(await avatarPicture(original, tools({ bytes: 3 * MB }))).toBe(original);
});

it("still pictures are not taken for animations, even cut short", () => {
  for (const still of [JPEG, png(), png(chunk("IDAT", 1), chunk("acTL", 8)), png(chunk("IDAT", 1)).subarray(0, 20), webp("VP8X", 0x10), webp("VP8 ", 0x02)]) expect(isAnimated(still)).toBe(false);
});

it("what is uploaded for a bot is the small picture", async () => {
  const fake = tools();
  vi.spyOn(avatarTools, "read").mockImplementation(fake.read);
  vi.spyOn(avatarTools, "canvas").mockImplementation(fake.canvas);
  expect(await uploadAvatarPicture(file(JPEG))).toBe("/api/attachments/abc-1.webp");
  expect(stored.map((one) => [one.size, one.type])).toEqual([[110_000, "image/webp"]]);
});

it("a photo's own orientation is asked for, and a browser that refuses to apply it uploads the original", async () => {
  const refuses = vi.fn(async (_file: Blob, _options?: ImageBitmapOptions) => { throw new TypeError("from-image is not a valid value"); });
  vi.stubGlobal("createImageBitmap", refuses);
  const original = file(JPEG);
  expect(await avatarPicture(original)).toBe(original);
  expect(refuses).toHaveBeenCalledWith(original, { imageOrientation: "from-image" });
});
