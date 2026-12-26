import { crc32, deflateSync } from "node:zlib";
import { encode } from "jpeg-js";

export type Pixel = readonly [number, number, number, number?];

const pixelsOf = (width: number, height: number, at: (x: number, y: number) => Pixel): Buffer => {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data.set([...at(x, y)] as number[], (y * width + x) * 4);
  return data;
};

/** Repeats exactly, and does not compress to nothing. */
export const noise = (x: number, y: number): number => (Math.imul(x * 73_856_093 ^ y * 19_349_663, 2_654_435_761) >>> 24) & 63;

export function testJpeg(width: number, height: number, at: (x: number, y: number) => Pixel, segments: readonly [marker: number, body: Buffer][] = []): Buffer {
  const jpeg = encode({ data: pixelsOf(width, height, at), width, height }, 95).data;
  return Buffer.concat([jpeg.subarray(0, 2), ...segments.map(([marker, body]) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body])), jpeg.subarray(2)]);
}

export const pngChunk = (name: string, body: Buffer): Buffer => {
  const named = Buffer.concat([Buffer.from(name, "latin1"), body]);
  const out = Buffer.alloc(named.length + 8);
  out.writeUInt32BE(body.length, 0);
  named.copy(out, 4);
  out.writeUInt32BE(crc32(named), named.length + 4);
  return out;
};

export function testPng(width: number, height: number, at: (x: number, y: number) => Pixel, chunks: readonly Buffer[] = []): Buffer {
  const pixels = pixelsOf(width, height, at);
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), pixels.subarray(y * width * 4, (y + 1) * width * 4)])));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header), ...chunks, pngChunk("IDAT", deflateSync(rows, { level: 1 })), pngChunk("IEND", Buffer.alloc(0))]);
}

export const exif = (orientation: number): Buffer => {
  const tiff = Buffer.alloc(26);
  tiff.write("II*\0", 0, "latin1");
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  return tiff;
};

export const rgbProfile = (length = 600): Buffer => {
  const profile = Buffer.alloc(length, 7);
  profile.write("RGB ", 16, "latin1");
  return profile;
};
