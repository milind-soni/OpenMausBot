/** The longest recording the page makes, and the longest compressed one the server takes. */
export const RECORDING_MAX_MS = 5 * 60_000;

/** Ogg Opus counts time in 48 kHz samples, whatever rate was recorded (RFC 7845, section 4). */
export const OPUS_CLOCK = 48_000;

const HEADER_BYTES = 27;
const MAX_SEGMENTS = 255;
const CHECKSUM_AT = 22;
const FIRST_PAGE = 2;
const LAST_PAGE = 4;
const MAX_PACKET_SAMPLES = 0.12 * OPUS_CLOCK;

const CRC = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit += 1) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
  return value;
});

function checksum(page: Uint8Array): number {
  let crc = 0;
  for (let at = 0; at < page.length; at += 1) {
    const byte = at >= CHECKSUM_AT && at < CHECKSUM_AT + 4 ? 0 : page[at]!;
    crc = (crc << 8) ^ CRC[(crc >>> 24) ^ byte]!;
  }
  return crc >>> 0;
}

/** How long an Opus packet plays, in 48 kHz samples, from its first two bytes (RFC 6716, section 3); 0 if it is not one. */
export function opusPacketSamples(packet: Uint8Array): number {
  if (!packet.length) return 0;
  const config = packet[0]! >> 3;
  const frameMs = config < 12 ? [10, 20, 40, 60][config & 3]! : config < 16 ? [10, 20][config & 1]! : [2.5, 5, 10, 20][config & 3]!;
  const frames = [1, 2, 2, (packet[1] ?? 0) & 63][packet[0]! & 3]!;
  const samples = (frames * frameMs * OPUS_CLOCK) / 1000;
  return samples <= MAX_PACKET_SAMPLES ? samples : 0;
}

function joined(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const startsWith = (bytes: Uint8Array, text: string) => ascii(text).every((byte, at) => bytes[at] === byte);

function page(packets: Uint8Array[], position: number, sequence: number, flags: number): Uint8Array {
  const lacing = packets.flatMap((packet) => [...Array<number>(Math.floor(packet.length / 255)).fill(255), packet.length % 255]);
  if (lacing.length > MAX_SEGMENTS) throw new RangeError("Too much audio for one Ogg page");
  let at = HEADER_BYTES + lacing.length;
  const out = new Uint8Array(packets.reduce((size, packet) => size + packet.length, at));
  const view = new DataView(out.buffer);
  out.set(ascii("OggS"));
  out[5] = flags;
  view.setBigUint64(6, BigInt(position), true);
  view.setUint32(14, 1, true);
  view.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, HEADER_BYTES);
  for (const packet of packets) {
    out.set(packet, at);
    at += packet.length;
  }
  view.setUint32(CHECKSUM_AT, checksum(out), true);
  return out;
}

function opening(preSkip: number, inputRate: number): Uint8Array[] {
  const head = new Uint8Array(19);
  head.set(ascii("OpusHead"));
  head[8] = 1;
  head[9] = 1;
  new DataView(head.buffer).setUint16(10, preSkip, true);
  new DataView(head.buffer).setUint32(12, inputRate, true);
  const vendor = ascii("OpenMausBot");
  const tags = new Uint8Array(16 + vendor.length);
  tags.set(ascii("OpusTags"));
  tags[8] = vendor.length;
  tags.set(vendor, 12);
  return [page([head], 0, 0, FIRST_PAGE), page([tags], 0, 1, 0)];
}

/** One mono Ogg Opus file that plays exactly `samples` (48 kHz) after `preSkip`, or null when the packets fall short of it. */
export function writeOggOpus(packets: Uint8Array[], { preSkip, samples, inputRate }: { preSkip: number; samples: number; inputRate: number }): Uint8Array<ArrayBuffer> | null {
  const end = preSkip + samples;
  const pages = opening(preSkip, inputRate);
  let position = 0;
  let pageStart = 0;
  let segments = 0;
  let waiting: Uint8Array[] = [];
  const close = (flags: number) => {
    pages.push(page(waiting, Math.min(position, end), pages.length, flags));
    waiting = [];
    segments = 0;
    pageStart = position;
  };
  for (const packet of packets) {
    if (position >= end) break;
    const duration = opusPacketSamples(packet);
    if (!duration) return null;
    const needed = Math.floor(packet.length / 255) + 1;
    if (waiting.length && (segments + needed > MAX_SEGMENTS || position - pageStart >= OPUS_CLOCK)) close(0);
    waiting.push(packet);
    segments += needed;
    position += duration;
  }
  if (!samples || position < end) return null;
  close(LAST_PAGE);
  return joined(pages);
}

/**
 * How many seconds the packets of an Ogg Opus file play, undecoded; undefined unless the bytes are one whole mono or
 * stereo stream and nothing else. Security invariant: this counts packets because a file can state any length, and it
 * refuses what decoders read differently, so a small file cannot hold more sound than it is measured at.
 */
export function oggOpusSeconds(bytes: Uint8Array): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packetStart = new Uint8Array(19);
  let packetSize = 0;
  let packets = 0;
  let samples = 0;
  let serial = 0;
  let last = false;
  let at = 0;
  while (at < bytes.length) {
    if (last || bytes.length - at < HEADER_BYTES || !startsWith(bytes.subarray(at, at + 4), "OggS") || bytes[at + 4] !== 0) return undefined;
    const flags = bytes[at + 5]!;
    if (flags > 7 || Boolean(flags & FIRST_PAGE) !== (at === 0)) return undefined;
    if (Boolean(flags & 1) !== packetSize > 0) return undefined;
    if (at === 0) serial = view.getUint32(14, true);
    if (view.getUint32(at + 14, true) !== serial) return undefined;
    const lacing = bytes.subarray(at + HEADER_BYTES, at + HEADER_BYTES + bytes[at + 26]!);
    let from = at + HEADER_BYTES + bytes[at + 26]!;
    const next = lacing.reduce((size, segment) => size + segment, from);
    if (next > bytes.length || checksum(bytes.subarray(at, next)) !== view.getUint32(at + CHECKSUM_AT, true)) return undefined;
    for (const segment of lacing) {
      if (packetSize < packetStart.length) {
        packetStart.set(bytes.subarray(from, from + Math.min(segment, packetStart.length - packetSize)), packetSize);
      }
      packetSize += segment;
      from += segment;
      if (segment === 255) continue;
      const packet = packetStart.subarray(0, packetSize);
      if (packets === 0) {
        const plain = packetSize === packetStart.length && startsWith(packet, "OpusHead") && packet[8]! < 16 && [1, 2].includes(packet[9]!) && packet[18] === 0;
        if (!plain) return undefined;
      } else if (packets === 1) {
        if (!startsWith(packet, "OpusTags")) return undefined;
      } else {
        const duration = opusPacketSamples(packet);
        if (!duration) return undefined;
        samples += duration;
      }
      packets += 1;
      packetSize = 0;
    }
    last = Boolean(flags & LAST_PAGE);
    at = next;
  }
  return packetSize || !samples ? undefined : samples / OPUS_CLOCK;
}

/** The most sound one page can hold, so the most a file's last page can trim away. */
const PAGE_MAX_SECONDS = (MAX_SEGMENTS * MAX_PACKET_SAMPLES) / OPUS_CLOCK;
const STEREO_PACKET = 4;

/**
 * The same sound in a file of our own, without the tags or anything else its maker wrote beside the sound. Undefined
 * when that would not play exactly the same: stereo, a volume change in the header, or page times that do not add up.
 */
export function plainOggOpus(bytes: Uint8Array, maxSeconds: number): Uint8Array<ArrayBuffer> | undefined {
  const seconds = oggOpusSeconds(bytes);
  if (seconds === undefined || seconds > maxSeconds + PAGE_MAX_SECONDS) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packets: Uint8Array[] = [];
  let packet: Uint8Array[] = [];
  let samples = 0;
  let end = 0;
  for (let at = 0; at < bytes.length;) {
    const lacing = bytes.subarray(at + HEADER_BYTES, at + HEADER_BYTES + bytes[at + 26]!);
    let from = at + HEADER_BYTES + lacing.length;
    const before = samples;
    for (const segment of lacing) {
      packet.push(bytes.subarray(from, from + segment));
      from += segment;
      if (segment === 255) continue;
      const whole = joined(packet);
      packet = [];
      if (packets.push(whole) > 2) {
        if (whole[0]! & STEREO_PACKET) return undefined;
        samples += opusPacketSamples(whole);
      }
    }
    if (samples > before) {
      end = Number(view.getBigUint64(at + 6, true));
      const trimmed = Boolean(bytes[at + 5]! & LAST_PAGE) && end > before && end < samples;
      if (end !== samples && !trimmed) return undefined;
    }
    at = from;
  }
  const head = new DataView(packets[0]!.buffer);
  const preSkip = head.getUint16(10, true);
  const mono = head.getUint8(9) === 1;
  const gain = head.getInt16(16, true);
  if (!mono || gain !== 0 || end <= preSkip) return undefined;
  return writeOggOpus(packets.slice(2), { preSkip, samples: end - preSkip, inputRate: OPUS_CLOCK }) ?? undefined;
}
