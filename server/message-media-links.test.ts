import { describe, expect, it } from "vitest";

import { parseAudioRange } from "./attachments.ts";
import { cappedMediaRange, MESSAGE_MEDIA_IDLE_MS, MESSAGE_MEDIA_MAX_AGE_MS, MESSAGE_MEDIA_RANGE_MAX_BYTES, MessageMediaLinks, STREAMABLE_MEDIA_MIMES } from "./message-media-links.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";

const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const session = (id: string): RequestAuth => ({ kind: "session", session: { id } as SessionRecord, via: "cookie", scopes: ["client"] });
const grant = { threadId: "t1", messageId: "m1", path: "/work/clip.mp4", canonicalPath: "/work/clip.mp4", mime: "video/mp4" };

describe("MessageMediaLinks", () => {
  it("gives the grant back only to the viewer who asked, on the same message", () => {
    const links = new MessageMediaLinks();
    const id = links.issue(grant, session("a"));
    expect(id).toMatch(/^[\w-]{43}$/);
    expect(links.use(id, "t1", "m1", session("a"))).toEqual(grant);
    expect(links.use(id, "t1", "m1", session("b"))).toBeNull();
    expect(links.use(id, "t1", "m1", owner)).toBeNull();
    expect(links.use(id, "t1", "m2", session("a"))).toBeNull();
    expect(links.use(id, "t2", "m1", session("a"))).toBeNull();
    expect(links.use("forged", "t1", "m1", session("a"))).toBeNull();
    expect(links.issue(grant, session("a"))).not.toBe(id);
  });

  it("keeps a folder entry with its grant", () => {
    const links = new MessageMediaLinks();
    const id = links.issue({ ...grant, entry: "clip.mp4" }, owner);
    expect(links.use(id, "t1", "m1", owner)).toEqual({ ...grant, entry: "clip.mp4" });
  });

  it("expires when idle, renews on use, and ends at the hard limit", () => {
    let now = 1_000;
    const links = new MessageMediaLinks(() => now);
    const idle = links.issue(grant, owner);
    now += MESSAGE_MEDIA_IDLE_MS;
    expect(links.use(idle, "t1", "m1", owner)).toBeNull();

    const busy = links.issue(grant, owner);
    const issuedAt = now;
    while (now + MESSAGE_MEDIA_IDLE_MS / 2 < issuedAt + MESSAGE_MEDIA_MAX_AGE_MS) {
      now += MESSAGE_MEDIA_IDLE_MS / 2;
      expect(links.use(busy, "t1", "m1", owner)).toEqual(grant);
    }
    now = issuedAt + MESSAGE_MEDIA_MAX_AGE_MS;
    expect(links.use(busy, "t1", "m1", owner)).toBeNull();
  });

  it("keeps at most a bounded number of links, dropping the oldest", () => {
    const links = new MessageMediaLinks();
    const first = links.issue(grant, owner);
    for (let i = 0; i < 600; i++) links.issue(grant, owner);
    expect(links.use(first, "t1", "m1", owner)).toBeNull();
  });

  it("caps a player's range at one chunk and leaves small, suffix and missing ranges alone", () => {
    const size = 500 * 1024 * 1024;
    const capped = (header?: string) => cappedMediaRange(parseAudioRange(header, size));
    expect(capped("bytes=0-")).toEqual({ kind: "range", start: 0, end: MESSAGE_MEDIA_RANGE_MAX_BYTES - 1 });
    expect(capped(`bytes=100-${size - 1}`)).toEqual({ kind: "range", start: 100, end: 100 + MESSAGE_MEDIA_RANGE_MAX_BYTES - 1 });
    expect(capped("bytes=10-19")).toEqual({ kind: "range", start: 10, end: 19 });
    expect(capped("bytes=-4")).toEqual({ kind: "range", start: size - 4, end: size - 1 });
    expect(capped(`bytes=${size}-`)).toEqual({ kind: "unsatisfiable" });
    expect(capped(undefined)).toEqual({ kind: "none" });
  });

  it("links audio, video and supported raster images only", () => {
    for (const mime of ["video/mp4", "video/quicktime", "audio/mpeg", "audio/mp4", "audio/flac", "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"]) expect(STREAMABLE_MEDIA_MIMES.has(mime), mime).toBe(true);
    for (const mime of ["text/html", "image/svg+xml", "image/tiff", "application/pdf"]) expect(STREAMABLE_MEDIA_MIMES.has(mime), mime).toBe(false);
  });
});
