const LEAD_IN_MS = 400;
const SILENT_PEAK = 256;

/**
 * Chromium and Electron open the audio device when a clip starts, and some outputs (Bluetooth, sleeping
 * DACs) drop the first moments, which loses the first word. Silence ahead of the speech absorbs it.
 * Only 16-bit PCM WAV is padded; other formats come back untouched. A server that streams WAV leaves the
 * data size 0 or 0xFFFFFFFF, so the data runs to the end of the file; its sizes are rewritten even when no
 * padding is needed, because decodeAudioData reads them.
 */
export async function withLeadIn(blob: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return blob;

  let pcm16 = false;
  let rate = 0;
  let channels = 0;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      pcm16 = view.getUint16(body, true) === 1 && view.getUint16(body + 14, true) === 16;
      channels = view.getUint16(body + 2, true);
      rate = view.getUint32(body + 4, true);
    } else if (id === "data") {
      if (!pcm16 || !rate || !channels) return blob;
      const end = size === 0 || size === 0xffffffff || body + size > bytes.length ? bytes.length : body + size;
      const frame = 2 * channels;
      const wanted = Math.round((rate * LEAD_IN_MS) / 1000) * frame;
      let silent = 0;
      while (silent < wanted && body + silent + 2 <= end && Math.abs(view.getInt16(body + silent, true)) < SILENT_PEAK) {
        silent += 2;
      }
      const pad = Math.max(0, wanted - silent - ((wanted - silent) % frame));
      const sized = view.getUint32(4, true) === bytes.length - 8 && size === end - body;
      if (pad === 0 && sized) return blob;

      const out = new Uint8Array(body + pad + (end - body));
      out.set(bytes.subarray(0, body));
      out.set(bytes.subarray(body, end), body + pad);
      const outView = new DataView(out.buffer);
      outView.setUint32(4, out.length - 8, true);
      outView.setUint32(at + 4, out.length - body, true);
      return new Blob([out], { type: blob.type });
    }
    at = body + size + (size % 2);
  }
  return blob;
}
