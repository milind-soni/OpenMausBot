import { OPUS_CLOCK, writeOggOpus } from "../../shared/ogg-opus.ts";

/** One 20 ms Opus packet of silence. */
export const SILENCE = Uint8Array.of(0xf8, 0xff, 0xfe);
/** Two bytes that play 120 ms: 48 frames of 2.5 ms, all empty. */
export const LONG_PACKET = Uint8Array.of(0x83, 48);

/** A valid Ogg Opus recording of silence, as long as asked. */
export const oggSilence = (seconds: number): Buffer => {
  const samples = Math.round(seconds * OPUS_CLOCK);
  const packets = Array.from({ length: Math.ceil((samples + 312) / 960) }, () => SILENCE);
  return Buffer.from(writeOggOpus(packets, { preSkip: 312, samples, inputRate: 16_000 })!);
};

function bitwiseChecksum(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

export interface OggPage { flags: number; position: number; serial: number; sequence: number; lacing: number[]; body: Uint8Array; checksum: number }

export function writePage({ flags = 0, position = 0, serial = 1, sequence = 0, lacing, body }: Partial<OggPage> & Pick<OggPage, "lacing" | "body">): Buffer {
  const head = Buffer.alloc(27);
  head.write("OggS");
  head[5] = flags;
  head.writeBigUInt64LE(BigInt(position), 6);
  head.writeUInt32LE(serial, 14);
  head.writeUInt32LE(sequence, 18);
  head[26] = lacing.length;
  const page = Buffer.concat([head, Buffer.from(lacing), body]);
  page.writeUInt32LE(bitwiseChecksum(page), 22);
  return page;
}

export function readPages(file: Uint8Array): OggPage[] {
  const bytes = Buffer.from(file);
  const pages: OggPage[] = [];
  for (let at = 0; at < bytes.length;) {
    const lacing = [...bytes.subarray(at + 27, at + 27 + bytes[at + 26]!)];
    const from = at + 27 + lacing.length;
    const next = from + lacing.reduce((size, segment) => size + segment, 0);
    pages.push({
      flags: bytes[at + 5]!, position: Number(bytes.readBigUInt64LE(at + 6)), serial: bytes.readUInt32LE(at + 14),
      sequence: bytes.readUInt32LE(at + 18), lacing, body: bytes.subarray(from, next), checksum: bytes.readUInt32LE(at + 22),
    });
    at = next;
  }
  return pages;
}

/** The packets of pages that never split one, which is how writeOggOpus writes them. */
export const pagePackets = ({ lacing, body }: OggPage): Uint8Array[] => {
  const packets: Uint8Array[] = [];
  let start = 0;
  let end = 0;
  for (const segment of lacing) {
    end += segment;
    if (segment === 255) continue;
    packets.push(body.subarray(start, end));
    start = end;
  }
  return packets;
};
