import { describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { fakePhone, videoFrame, videoSession } from "../testing/fake-phone.ts";
import { SCRCPY_VIDEO, SCRCPY_VIDEO_PACKETS } from "../testing/scrcpy-video.ts";
import { VideoReader, type VideoPacket } from "./scrcpy-wire.ts";
import { openPhoneSession, type PhoneSession } from "./session.ts";

const PREAMBLE = Buffer.from("0068323634", "hex");

describe("fragmented phone video", () => {
  it("copies a fragmented frame only a bounded multiple of its size", () => {
    const payload = Buffer.alloc(256 * 1024, 0x65);
    const stream = Buffer.concat([PREAMBLE, videoFrame("key", payload)]);
    const reader = new VideoReader();
    const packets: VideoPacket[] = [];
    let copiedBytes = 0;
    const concat = Buffer.concat;
    const copy = Buffer.prototype.copy;
    const concatSpy = vi.spyOn(Buffer, "concat").mockImplementation((...args) => {
      const result = concat(...args);
      copiedBytes += result.length;
      return result;
    });
    const copySpy = vi.spyOn(Buffer.prototype, "copy").mockImplementation(function (this: Buffer, ...args) {
      const copied = copy.apply(this, args);
      copiedBytes += copied;
      return copied;
    });
    try {
      for (let offset = 0; offset < stream.length; offset += 512) {
        packets.push(...reader.push(stream.subarray(offset, offset + 512)));
      }
    } finally {
      copySpy.mockRestore();
      concatSpy.mockRestore();
    }

    expect(packets).toEqual([{ kind: "key", data: payload }]);
    expect(copiedBytes).toBeLessThanOrEqual(stream.length * 4);
  });

  it("keeps completed packets intact through byte-sized chunks and following empty frames", () => {
    const reader = new VideoReader();
    const packets: VideoPacket[] = [];
    for (const byte of SCRCPY_VIDEO) packets.push(...reader.push(Buffer.from([byte])));
    expect(packets).toEqual(SCRCPY_VIDEO_PACKETS);
    expect(reader.push(videoFrame("delta", Buffer.alloc(0)))).toEqual([{ kind: "delta", data: Buffer.alloc(0) }]);
    expect(reader.push(SCRCPY_VIDEO.subarray(PREAMBLE.length))).toEqual(SCRCPY_VIDEO_PACKETS);
    expect(packets).toEqual(SCRCPY_VIDEO_PACKETS);
  });

  it("delivers large frames through the production phone session's real TCP sockets", async () => {
    const key = Buffer.alloc(256 * 1024, 0x65);
    const delta = Buffer.alloc(128 * 1024, 0x61);
    const expected: VideoPacket[] = [
      { kind: "session", width: 720, height: 1280 },
      { kind: "key", data: key },
      { kind: "delta", data: delta },
    ];
    const phone = fakePhone({ video: Buffer.concat([PREAMBLE, videoSession(720, 1280), videoFrame("key", key), videoFrame("delta", delta)]) });
    let session: PhoneSession | undefined;
    try {
      session = await openPhoneSession(phone, "PHONE1");
      const opened = session;
      const received = await new Promise<VideoPacket[]>((resolve) => {
        const packets: VideoPacket[] = [];
        opened.onPacket((packet) => {
          packets.push(packet);
          if (packets.length === expected.length) resolve(packets);
        });
      });
      expect(received).toEqual(expected);
      await session.close();
      await expect(session.closed).resolves.toBe("closed");
      expect(received).toEqual(expected);
    } finally {
      await session?.close();
      await removeTempDir(phone.dir);
    }
  });
});
