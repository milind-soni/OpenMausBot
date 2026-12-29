import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";
import type { Resvg as ResvgClass } from "@resvg/resvg-js";
import { decode } from "jpeg-js";
import { describe, expect, it } from "vitest";

import type { SmallPictureSide } from "../../shared/small-picture.ts";
import { exif, noise, pngChunk, rgbProfile, testJpeg, testPng, type Pixel } from "../testing/test-pictures.ts";
import { makeSmallPicture } from "./make-small.ts";
import { pictureFacts } from "./picture-facts.ts";

const { Resvg } = createRequire(import.meta.url)("@resvg/resvg-js") as { Resvg: typeof ResvgClass };
const small = (bytes: Buffer, side: SmallPictureSide = 288) => makeSmallPicture(Resvg, bytes, side);
const EXIF = Buffer.from("Exif\0\0", "latin1");
const ICC = Buffer.from("ICC_PROFILE\0\x01\x01", "latin1");

const ICCP = pngChunk("iCCP", Buffer.concat([Buffer.from("P3\0\0", "latin1"), deflateSync(rgbProfile())]));

const W = 900, H = 600;
/** Red, green, blue, yellow: top left, top right, bottom left, bottom right, as stored. */
const quarters = (x: number, y: number): Pixel => {
  const n = noise(x, y);
  if (y < H / 2) return x < W / 2 ? [190 + n, n, n] : [n, 190 + n, n];
  return x < W / 2 ? [n, n, 190 + n] : [190 + n, 190 + n, n];
};
const named = ([r, g, b]: number[]) => (r! > 140 ? (g! > 140 ? "yellow" : "red") : g! > 140 ? "green" : b! > 140 ? "blue" : "?");
const corners = (jpeg: Buffer) => {
  const { width, height, data } = decode(jpeg);
  const at = (x: number, y: number) => named([...data.subarray((Math.floor(y * height) * width + Math.floor(x * width)) * 4)].slice(0, 3));
  return { size: [width, height], corners: [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)] };
};

describe("a small copy looks like its picture", () => {
  it.each([
    [1, "red", "green", "blue", "yellow"],
    [2, "green", "red", "yellow", "blue"],
    [3, "yellow", "blue", "green", "red"],
    [4, "blue", "yellow", "red", "green"],
    [5, "red", "blue", "green", "yellow"],
    [6, "blue", "red", "yellow", "green"],
    [7, "yellow", "green", "blue", "red"],
    [8, "green", "yellow", "red", "blue"],
  ])("a photo stored with EXIF orientation %i is upright", (orientation, ...shown) => {
    const copy = small(testJpeg(W, H, quarters, [[0xe1, Buffer.concat([EXIF, exif(orientation)])]]))!;
    expect(corners(copy)).toEqual({ size: orientation > 4 ? [288, 432] : [432, 288], corners: shown });
    expect(pictureFacts(copy)!.orientation).toBe(1);
  });

  it("a PNG becomes a small JPEG, upright when it says which way is up", () => {
    expect(corners(small(testPng(W, H, quarters))!)).toEqual({ size: [432, 288], corners: ["red", "green", "blue", "yellow"] });
    expect(corners(small(testPng(W, H, quarters, [pngChunk("eXIf", exif(3))]))!).corners).toEqual(["yellow", "blue", "green", "red"]);
  });

  it("the colour profile comes along, however long", () => {
    const profile = rgbProfile(70_000);
    const copy = small(testPng(W, H, quarters, [pngChunk("iCCP", Buffer.concat([Buffer.from("P3\0\0", "latin1"), deflateSync(profile)]))]))!;
    expect(pictureFacts(copy)!.profile!.equals(profile)).toBe(true);
    expect(corners(copy).corners).toEqual(["red", "green", "blue", "yellow"]);
    const photo = small(testJpeg(W, H, quarters, [[0xe2, Buffer.concat([ICC, rgbProfile()])]]))!;
    expect(pictureFacts(photo)!.profile!.equals(rgbProfile())).toBe(true);
  });

  it("averages what it leaves out, so fine lines turn grey instead of flickering", () => {
    const lines = small(testPng(2880, 2880, (x) => (x % 2 ? [255, 255, 255] : [0, 0, 0])))!;
    const { data } = decode(lines);
    const seen = Array.from({ length: 288 }, (_, x) => data[(144 * 288 + x) * 4]!);
    expect(Math.min(...seen)).toBeGreaterThan(110);
    expect(Math.max(...seen)).toBeLessThan(145);
  });
});

describe("the picture itself is sent", () => {
  const opaque = (x: number, y: number): Pixel => quarters(x, y);
  it.each<[string, Buffer, SmallPictureSide?]>([
    ["when it is small already", testPng(280, 500, opaque)],
    ["when any of it is see-through", testPng(W, H, (x, y) => (x === 700 && y === 500 ? [0, 0, 0, 0] : opaque(x, y)))],
    ["for an animated PNG", testPng(W, H, opaque, [pngChunk("acTL", Buffer.alloc(8))])],
    ["for an HDR PNG", testPng(W, H, opaque, [pngChunk("cICP", Buffer.alloc(4))])],
    ["for a PNG with a gamma of its own", testPng(W, H, opaque, [pngChunk("gAMA", Buffer.from([0, 1, 134, 160]))])],
    ["for an RGB-coded JPEG", testJpeg(W, H, opaque, [[0xee, Buffer.from("Adobe\0\x64\0\0\0\0\0", "latin1")]])],
    ["for a JPEG with a CMYK profile", testJpeg(W, H, opaque, [[0xe2, Buffer.concat([ICC, Buffer.alloc(300, 1)])]])],
    ["for a PNG with more than one profile", testPng(W, H, opaque, [ICCP, ICCP])],
    ["when the copy would be longer than a JPEG can be", testPng(300, 70_000, (x, y) => [noise(x, y), noise(y, x), 90])],
    ["for a GIF", Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(500_000)])],
    ["for a WebP", Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 "), Buffer.alloc(500_000)])],
    ["for a file cut short", testJpeg(W, H, opaque).subarray(0, 300)],
    ["when the copy would save little", testJpeg(300, 450, () => [200, 200, 200])],
  ])("%s", (_why, bytes, side = 288) => {
    expect(small(bytes, side)).toBeNull();
  });

  it("when its header claims more pixels than are safe to decode, without decoding it", () => {
    const bomb = testPng(W, H, opaque);
    bomb.writeUInt32BE(60_000, 16);
    bomb.writeUInt32BE(60_000, 20);
    expect(makeSmallPicture(class { constructor() { throw new Error("decoded"); } } as never, bomb, 288)).toBeNull();
  });
});
