import type { Resvg as ResvgClass } from "@resvg/resvg-js";
import { encode } from "jpeg-js";

import type { SmallPictureSide } from "../../shared/small-picture.ts";
import { pictureFacts, type PictureFacts } from "./picture-facts.ts";

const QUALITY = 82;
/** Decoding takes four bytes of memory a pixel. */
const MAX_PIXELS = 25_000_000;
const JPEG_MAX_SIDE = 65_535;
const PROFILE_PART_BYTES = 65_519;
const HREF = "https://picture.invalid/";

/** Row-major [a b c d e f], in units of the stored picture's own width and height. */
const UPRIGHT: Record<number, (w: number, h: number) => string> = {
  1: () => "1 0 0 1 0 0",
  2: (w) => `-1 0 0 1 ${w} 0`,
  3: (w, h) => `-1 0 0 -1 ${w} ${h}`,
  4: (_w, h) => `1 0 0 -1 0 ${h}`,
  5: () => "0 1 1 0 0 0",
  6: (_w, h) => `0 1 -1 0 ${h} 0`,
  7: (w, h) => `0 -1 -1 0 ${h} ${w}`,
  8: (w) => `0 -1 1 0 0 ${w}`,
};

/** The picture upright at width x height, opaque, or null when any of it is see-through. */
function draw(Resvg: typeof ResvgClass, bytes: Buffer, facts: PictureFacts, width: number, height: number): Buffer | null {
  const turned = facts.orientation > 4;
  const shownWidth = turned ? facts.height : facts.width;
  // resvg reads at most a few source pixels for each it draws, so it shrinks no more than twofold here and the rest is averaged.
  const step = Math.max(1, Math.ceil(shownWidth / width / 2));
  const [w, h] = [width * step, height * step];
  const [ownW, ownH] = turned ? [h, w] : [w, h];
  const svg = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><image transform="matrix(${UPRIGHT[facts.orientation]!(ownW, ownH)})" width="${ownW}" height="${ownH}" preserveAspectRatio="none" href="${HREF}"/></svg>`,
    { font: { loadSystemFonts: false } },
  );
  svg.resolveImage(HREF, bytes);
  const source = svg.render().pixels;
  const out = Buffer.allocUnsafe(width * height * 4);
  const count = step * step;
  for (let y = 0, to = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, to += 4) {
      let r = 0, g = 0, b = 0;
      for (let row = 0; row < step; row += 1) {
        let from = ((y * step + row) * w + x * step) * 4;
        for (let column = 0; column < step; column += 1, from += 4) {
          if (source[from + 3]! !== 255) return null;
          r += source[from]!; g += source[from + 1]!; b += source[from + 2]!;
        }
      }
      out[to] = r / count + 0.5; out[to + 1] = g / count + 0.5; out[to + 2] = b / count + 0.5; out[to + 3] = 255;
    }
  }
  return out;
}

function withProfile(jpeg: Buffer, profile: Buffer | null): Buffer {
  if (!profile) return jpeg;
  const count = Math.ceil(profile.length / PROFILE_PART_BYTES);
  const parts = Array.from({ length: count }, (_, index) => {
    const part = profile.subarray(index * PROFILE_PART_BYTES, (index + 1) * PROFILE_PART_BYTES);
    const head = Buffer.alloc(18);
    head.writeUInt16BE(0xffe2, 0);
    head.writeUInt16BE(part.length + 16, 2);
    head.write("ICC_PROFILE\0", 4, "latin1");
    head[16] = index + 1;
    head[17] = count;
    return Buffer.concat([head, part]);
  });
  return Buffer.concat([jpeg.subarray(0, 2), ...parts, jpeg.subarray(2)]);
}

/** The picture as a JPEG whose short side is `side`, upright and in its own colours; null when the picture itself
 * should be sent: already small, see-through, or nothing a small JPEG can show the same way. */
export function makeSmallPicture(Resvg: typeof ResvgClass, bytes: Buffer, side: SmallPictureSide): Buffer | null {
  const facts = pictureFacts(bytes);
  if (!facts || facts.width * facts.height > MAX_PIXELS) return null;
  const scale = side / Math.min(facts.width, facts.height);
  if (scale >= 1) return null;
  const [shownWidth, shownHeight] = facts.orientation > 4 ? [facts.height, facts.width] : [facts.width, facts.height];
  const width = Math.round(shownWidth * scale), height = Math.round(shownHeight * scale);
  if (Math.max(width, height) > JPEG_MAX_SIDE) return null;
  const pixels = draw(Resvg, bytes, facts, width, height);
  if (!pixels) return null;
  const small = withProfile(encode({ data: pixels, width, height }, QUALITY).data, facts.profile);
  return small.length < bytes.length * 0.7 ? small : null;
}
