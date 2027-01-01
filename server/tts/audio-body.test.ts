import { describe, expect, it } from "vitest";

import { AudioTooLargeError, MAX_AUDIO_BYTES, readAudioBody } from "./audio-body.ts";

const ofSize = (size: number, chunk = 64 * 1024) => {
  let sent = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent >= size) { controller.close(); return; }
      const take = Math.min(chunk, size - sent);
      sent += take;
      controller.enqueue(new Uint8Array(take).fill(7));
    },
  }));
};

describe("reading an audio body", () => {
  it("returns every byte of a body under the cap", async () => {
    const bytes = await readAudioBody(ofSize(300_000));
    expect(bytes.byteLength).toBe(300_000);
    expect(bytes[0]).toBe(7);
  });

  it("stops at the cap instead of holding a runaway body", async () => {
    await expect(readAudioBody(ofSize(MAX_AUDIO_BYTES + 1))).rejects.toBeInstanceOf(AudioTooLargeError);
    await expect(readAudioBody(ofSize(MAX_AUDIO_BYTES + 1), "speech", undefined, 2 * MAX_AUDIO_BYTES)).resolves.toHaveLength(MAX_AUDIO_BYTES + 1);
    await expect(readAudioBody(ofSize(MAX_AUDIO_BYTES + 1), "speech", undefined, 1024 * 1024)).rejects.toThrow("larger than 1 MB");
  });

  it("cancels the stream it gave up on", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(MAX_AUDIO_BYTES)); },
      cancel() { cancelled = true; },
    });
    await expect(readAudioBody(new Response(stream))).rejects.toBeInstanceOf(AudioTooLargeError);
    expect(cancelled).toBe(true);
  });
});
