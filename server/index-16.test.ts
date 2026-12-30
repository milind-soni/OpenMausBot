// Part 16 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { closeSync, openSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { openSse } from "./testing/sse.ts";
import { BASE, api, home, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("message pages", () => {
  /** A mentions-only room posted to without a mention: nothing answers, so no bot turn races the assertions. */
  const seedRoom = async (count: number) => {
    const { body } = await api("GET", "/api/bots");
    const created = await api("POST", "/api/groups", { name: "Paging", memberIds: [body.bots[0].id] });
    expect(created.status).toBe(201);
    const groupId = created.body.group.id;
    const quiet = await api("PATCH", `/api/groups/${groupId}/setup`, {
      action: "complete",
      defaultResponder: { kind: "mentions" },
      bulletin: "",
    });
    expect(quiet.status).toBe(200);

    for (let i = 0; i < count; i++) {
      const posted = await api("POST", `/api/groups/${groupId}/messages`, { text: `page probe ${i}` });
      expect(posted.status).toBe(202);
    }
    const after = await api("GET", "/api/bots");
    return after.body.groups.find((g: { id: string }) => g.id === groupId);
  };

  it("returns the whole transcript when nothing is asked for", async () => {
    const room = await seedRoom(6);
    expect(room.messages).toHaveLength(6);
    expect(room).not.toHaveProperty("hasMore");
  });

  it("returns only the newest n when asked", async () => {
    const full = await seedRoom(6);
    const { status, body } = await api("GET", "/api/bots?messages=2");
    expect(status).toBe(200);
    const slim = body.groups.find((g: { id: string }) => g.id === full.id);
    expect(slim.messages).toHaveLength(2);
    expect(slim.hasMore).toBe(true);
    expect(slim.messages.map((msg: { id: string }) => msg.id)).toEqual(
      full.messages.slice(-2).map((msg: { id: string }) => msg.id),
    );
    expect(body.bots.every((b: { messages: unknown[] }) => b.messages.length <= 2)).toBe(true);
  });

  it("pages backwards from a message the client already holds", async () => {
    const full = await seedRoom(6);
    const fourth = full.messages[3];

    const { status, body } = await api("GET", `/api/threads/${full.threadId}/messages?before=${fourth.id}&limit=2`);
    expect(status).toBe(200);
    expect(body.messages.map((msg: { id: string }) => msg.id)).toEqual(
      full.messages.slice(1, 3).map((msg: { id: string }) => msg.id),
    );
    expect(body.hasMore).toBe(true);

    const top = await api("GET", `/api/threads/${full.threadId}/messages?limit=200`);
    expect(top.body.hasMore).toBe(false);
    expect(top.body.messages).toHaveLength(6);
  });

  it("returns a bounded transcript window around a search result", async () => {
    const full = await seedRoom(9);
    const target = full.messages[4];
    const result = await api("GET", `/api/threads/${full.threadId}/messages?around=${target.id}&limit=5`);
    expect(result.status).toBe(200);
    expect(result.body.messages.map((message: { id: string }) => message.id)).toEqual(
      full.messages.slice(2, 7).map((message: { id: string }) => message.id),
    );
    expect(result.body.hasMore).toBe(true);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?around=nope`)).status).toBe(404);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?around=${target.id}&before=${target.id}`)).status).toBe(400);
  });

  it("refuses a cursor or size it cannot page from", async () => {
    const full = await seedRoom(1);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?before=nope`)).status).toBe(404);
    expect((await api("GET", "/api/threads/not-a-thread/messages")).status).toBe(404);
    expect((await api("GET", "/api/bots?messages=-1")).status).toBe(400);
    expect((await api("GET", "/api/bots?messages=lots")).status).toBe(400);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?limit=1.5`)).status).toBe(400);
  });

  it("bounds a channel task switch the same way as a snapshot", async () => {
    const full = await seedRoom(6);
    const created = await api("POST", `/api/groups/${full.id}/tasks`, { title: "Second" });
    expect(created.status).toBe(201);

    const paged = await api("POST", `/api/groups/${full.id}/tasks/${full.threadId}?messages=2`);
    expect(paged.status).toBe(200);
    expect(paged.body.group.threadId).toBe(full.threadId);
    expect(paged.body.group.messages).toHaveLength(2);
    expect(paged.body.group.hasMore).toBe(true);
    expect(paged.body.group.tasks).toHaveLength(2);

    await api("POST", `/api/groups/${full.id}/tasks/${created.body.task.threadId}`);
    const settings = await api("POST", `/api/groups/${full.id}/tasks/${full.threadId}?messages=0`);
    expect(settings.status).toBe(200);
    expect(settings.body.group).not.toHaveProperty("messages");

    await api("POST", `/api/groups/${full.id}/tasks/${created.body.task.threadId}`);
    const whole = await api("POST", `/api/groups/${full.id}/tasks/${full.threadId}`);
    expect(whole.body.group.messages).toHaveLength(6);
    expect(whole.body.group).not.toHaveProperty("hasMore");

    // A rejected parameter must not move the channel first: park it on the other thread, then ask with a refused value.
    await api("POST", `/api/groups/${full.id}/tasks/${created.body.task.threadId}`);
    const parked = (await api("GET", "/api/bots?messages=0")).body.groups.find((g: { id: string }) => g.id === full.id).threadId;
    expect(parked).toBe(created.body.task.threadId);
    expect((await api("POST", `/api/groups/${full.id}/tasks/${full.threadId}?messages=lots`)).status).toBe(400);
    expect((await api("GET", "/api/bots?messages=0")).body.groups.find((g: { id: string }) => g.id === full.id).threadId).toBe(parked);
    await api("DELETE", `/api/groups/${full.id}`);
  });

  it("bounds a bot thread switch the same way as a snapshot", async () => {
    const { body } = await api("GET", "/api/bots?messages=0");
    const bot = body.bots[0];
    const created = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second" });
    expect(created.status).toBe(201);

    const paged = await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}?messages=1`);
    expect(paged.status).toBe(200);
    expect(paged.body.bot.threadId).toBe(bot.threadId);
    expect(paged.body.bot.messages.length).toBeLessThanOrEqual(1);
    expect(paged.body.bot).toHaveProperty("hasMore");

    await api("POST", `/api/bots/${bot.id}/tasks/${created.body.task.threadId}`);
    const settings = await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}?messages=0`);
    expect(settings.body.bot).not.toHaveProperty("messages");

    await api("DELETE", `/api/bots/${bot.id}/tasks/${created.body.task.threadId}`);
  });

  it("keeps the switch frame bounded, so a paged switch never emits the whole thread", async () => {
    // Longer than one default page: a frame carrying all of it is the payload the bounded page exists to avoid.
    const full = await seedRoom(60);
    const created = await api("POST", `/api/groups/${full.id}/tasks`, { title: "Second" });
    await api("POST", `/api/groups/${full.id}/tasks/${created.body.task.threadId}`);

    const stream = await openSse(`${BASE}/api/events`);
    try {
      const paged = await api("POST", `/api/groups/${full.id}/tasks/${full.threadId}?messages=5`);
      expect(paged.status).toBe(200);
      expect(paged.body.group.messages).toHaveLength(5);

      // The switch also emits a settings-only frame; this one carries a transcript and must stay bounded.
      const frame = await stream.until((f) => f.kind === "group"
        && f.group?.id === full.id
        && f.group?.threadId === full.threadId
        && Array.isArray(f.group?.messages));
      expect(frame.group.messages.length).toBeLessThanOrEqual(50);
      expect(frame.group.messages.length).toBeLessThan(full.messages.length);
      expect(frame.group.hasMore).toBe(true);
      expect(frame.group.messages.at(-1).id).toBe(full.messages.at(-1).id);
      expect(stream.frames.every((f: any) => (f.group?.messages?.length ?? 0) < full.messages.length)).toBe(true);
    } finally {
      stream.close();
      await api("DELETE", `/api/groups/${full.id}`);
    }
  });

  it("404s an image on a message that has none", async () => {
    const full = await seedRoom(1);
    const res = await fetch(`${BASE}/api/threads/${full.threadId}/messages/${full.messages[0].id}/image`);
    expect(res.status).toBe(404);
  });

  it("downloads only a file linked by the exact stored bot message", async () => {
    const threadId = "test-linked-file-room-thread";
    const linkedFile = join(home, ".openmausbot", "workspaces", "test-bot-a", "phone report.md");
    const response = await fetch(
      `${BASE}/api/threads/${threadId}/messages/linked-file-message/file`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Native URL handling decodes the `%20` carried by the stored href.
        body: JSON.stringify({ path: linkedFile }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("# Phone-ready report\n");
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("content-disposition")).toContain("phone%20report.md");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    expect((await api(
      "POST",
      `/api/threads/${threadId}/messages/prose-file-message/file`,
      { path: linkedFile },
    )).status).toBe(403);
    expect((await api(
      "POST",
      `/api/threads/${threadId}/messages/linked-file-message/file`,
      { path: join(home, ".openmausbot", "workspaces", "test-bot-a", "other.md") },
    )).status).toBe(403);
    expect((await fetch(`${BASE}/api/threads/${threadId}/messages/no-such-message/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: linkedFile }),
    })).status).toBe(404);
  });

  it("downloads a linked file over the 25 MB preview limit, but not an inline image that big or a file over 500 MB", async () => {
    const threadId = "test-linked-file-room-thread";
    const linkedFile = join(home, ".openmausbot", "workspaces", "test-bot-a", "phone report.md");
    const linkedImage = join(home, ".openmausbot", "workspaces", "test-bot-a", "preview.png");
    const [fileBytes, imageBytes] = [readFileSync(linkedFile), readFileSync(linkedImage)];
    const reel = 26 * 1024 * 1024;
    try {
      truncateSync(linkedFile, reel);
      const download = await fetch(`${BASE}/api/threads/${threadId}/messages/linked-file-message/file`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: linkedFile }),
      });
      expect(download.status).toBe(200);
      expect(download.headers.get("content-length")).toBe(String(reel));
      await download.body?.cancel();

      truncateSync(linkedImage, reel);
      expect((await fetch(`${BASE}/api/threads/${threadId}/messages/linked-image-message/file?preview=1&ref=0`)).status).toBe(413);

      truncateSync(linkedFile, 500 * 1024 * 1024 + 1);
      expect((await api("POST", `/api/threads/${threadId}/messages/linked-file-message/file`, { path: linkedFile })).status).toBe(413);
    } finally {
      writeFileSync(linkedFile, fileBytes);
      writeFileSync(linkedImage, imageBytes);
    }
  });

  it("downloads a structured generated image from an image-only reply", async () => {
    const image = join(home, ".openmausbot", "attachments", "generated.png");
    const response = await fetch(`${BASE}/api/threads/test-linked-file-room-thread/messages/generated-image-message/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: image }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(await response.text()).toBe("generated image bytes");
  });

  it("confines structured generated images to their message and private image files", async () => {
    const image = join(home, ".openmausbot", "attachments", "generated.png");
    const route = (id: string) => `/api/threads/test-linked-file-room-thread/messages/${id}/file`;
    expect((await api("POST", route("prose-file-message"), { path: image })).status).toBe(403);
    expect((await api("POST", route("generated-image-message"), { path: join(home, ".openmausbot", "attachments", "other.png") })).status).toBe(403);
    expect((await api("POST", route("outside-generated-image-message"), { path: join(home, ".openmausbot", "workspaces", "test-bot-a", "preview.png") })).status).toBe(403);
    expect((await api("POST", route("not-image-attachment-message"), { path: join(home, ".openmausbot", "attachments", "shared-notes.pdf") })).status).toBe(415);
  });

  it("downloads an image rendered by the exact stored bot message", async () => {
    const threadId = "test-linked-file-room-thread";
    const linkedImage = join(home, ".openmausbot", "workspaces", "test-bot-a", "preview.png");
    const response = await fetch(`${BASE}/api/threads/${threadId}/messages/linked-image-message/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: linkedImage }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("png preview bytes");
    expect(response.headers.get("content-type")).toBe("image/png");
  });

  it("streams an authorized message image directly into the preview", async () => {
    const threadId = "test-linked-file-room-thread";
    const response = await fetch(
      `${BASE}/api/threads/${threadId}/messages/linked-image-message/file?preview=1&ref=0`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe("inline");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toBe("png preview bytes");

    expect((await fetch(
      `${BASE}/api/threads/${threadId}/messages/linked-file-message/file?preview=1&ref=0`,
    )).status).toBe(400);
    expect((await fetch(
      `${BASE}/api/threads/${threadId}/messages/prose-file-message/file?preview=1&ref=0`,
    )).status).toBe(400);

    const window = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const paired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: window.body.code }),
    });
    const asChatOnly = { authorization: `Bearer ${((await paired.json()) as any).token as string}` };
    const preview = await fetch(`${BASE}/api/threads/${threadId}/messages/linked-image-message/file?preview=1&ref=0`, { headers: asChatOnly });
    expect(preview.status).toBe(200);
    expect(await preview.text()).toBe("png preview bytes");
    expect((await fetch(`${BASE}/api/threads/${threadId}/messages/linked-file-message/file?preview=1&ref=0`, { headers: asChatOnly })).status).toBe(400);
    expect((await fetch(`${BASE}/api/threads/${threadId}/messages/linked-image-message/file?preview=1`, { headers: asChatOnly })).status).toBe(400);
    expect((await fetch(`${BASE}/api/threads/${threadId}/messages/no-such-message/file?preview=1&ref=0`, { headers: asChatOnly })).status).toBe(404);
    expect((await fetch(`${BASE}/api/threads/${threadId}/messages/linked-image-message/file`, { headers: asChatOnly })).status).toBe(404);
  });

  it("issues a message-bound image copy and denies outside files even with an owner override", async () => {
    const route = "/api/threads/test-linked-file-room-thread/messages/linked-image-message/file";
    const path = join(home, ".openmausbot", "workspaces", "test-bot-a", "preview.png");
    const denied = await api("POST", route.replace("linked-image", "outside-image"), {
      path: pathToFileURL(join(home, "Downloads", "sideboard.png")).href, media: true, allowOutsideWorkspace: true,
    });
    expect(denied.status).toBe(403);
    const issued = await api("POST", route, { path, media: true });
    expect(issued.status).toBe(200);
    expect(issued.body.mime).toBe("image/png");
    const url = BASE + issued.body.url;
    expect(await (await fetch(url)).text()).toBe("png preview bytes");
    expect((await fetch(url.replace("linked-image", "linked-file"))).status).toBe(404);
    const original = readFileSync(path);
    rmSync(path);
    try {
      expect((await fetch(url)).status).toBe(404);
      if (process.platform !== "win32") {
        symlinkSync(join(home, "Downloads", "sideboard.png"), path);
        expect((await fetch(url)).status).toBe(403);
        rmSync(path);
        symlinkSync(join(path, "..", "clip.mp4"), path);
        expect((await fetch(url)).status).toBe(415);
      }
    } finally {
      rmSync(path, { force: true });
      writeFileSync(path, original);
    }
  });

  it("streams a linked video through a viewer-bound media link with byte ranges", async () => {
    const threadId = "test-linked-file-room-thread";
    const route = `/api/threads/${threadId}/messages/linked-video-message/file`;
    const video = join(home, ".openmausbot", "workspaces", "test-bot-a", "clip.mp4");
    const bytes = "0123456789".repeat(100);
    const issued = await fetch(`${BASE}${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: pathToFileURL(video).href, media: true }),
    });
    expect(issued.status).toBe(200);
    expect(issued.headers.get("x-openmausbot-media")).toBe("1");
    expect(issued.headers.get("cache-control")).toBe("private, no-store");
    const link = (await issued.json()) as { url: string; mime: string; bytes: number };
    expect(link.mime).toBe("video/mp4");
    expect(link.bytes).toBe(1000);
    expect(link.url).toMatch(new RegExp(`^${route}\\?media=[\\w-]{43}$`));
    // The host path never enters the URL.
    expect(link.url).not.toContain("clip");

    const whole = await fetch(`${BASE}${link.url}`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("content-disposition")).toBe(`inline; filename="clip.mp4"; filename*=UTF-8''clip.mp4`);
    expect(whole.headers.get("cache-control")).toBe("private, no-store");
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    expect(whole.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await whole.text()).toBe(bytes);

    const part = await fetch(`${BASE}${link.url}`, { headers: { range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect(part.headers.get("content-length")).toBe("10");
    expect(await part.text()).toBe("0123456789");
    const tail = await fetch(`${BASE}${link.url}`, { headers: { range: "bytes=995-" } });
    expect(tail.status).toBe(206);
    expect(await tail.text()).toBe("56789");
    const past = await fetch(`${BASE}${link.url}`, { headers: { range: "bytes=1000-" } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */1000");

    // Bound to this message and this viewer; a made-up id is refused like a missing one.
    const token = new URL(link.url, BASE).searchParams.get("media")!;
    expect((await fetch(`${BASE}/api/threads/${threadId}/messages/linked-file-message/file?media=${token}`)).status).toBe(404);
    expect((await fetch(`${BASE}${route}?media=${"A".repeat(43)}`)).status).toBe(404);
    const window = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const paired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: window.body.code }),
    });
    const otherViewer = { authorization: `Bearer ${((await paired.json()) as any).token as string}` };
    expect((await fetch(`${BASE}${link.url}`, { headers: otherViewer })).status).toBe(404);

    // Only supported media get a link, and only for files this message shares.
    expect((await api("POST", route, { path: pathToFileURL(join(home, ".openmausbot", "workspaces", "test-bot-a", "phone report.md")).href, media: true })).status).toBe(415);
    expect((await api("POST", route, { path: pathToFileURL(join(home, ".openmausbot", "workspaces", "test-bot-a", "preview.png")).href, media: true })).status).toBe(403);

    // The file is opened and checked again on every request.
    try {
      rmSync(video);
      expect((await fetch(`${BASE}${link.url}`)).status).toBe(404);
    } finally {
      writeFileSync(video, bytes);
    }
  });

  it("streams a video over the 25 MB preview cap to a remote browser's cookie session in capped chunks, never to anyone else", async () => {
    const threadId = "test-linked-file-room-thread";
    const route = `/api/threads/${threadId}/messages/linked-video-message/file`;
    const video = join(home, ".openmausbot", "workspaces", "test-bot-a", "clip.mp4");
    const original = readFileSync(video);
    const size = 30 * 1024 * 1024;
    const chunk = 8 * 1024 * 1024;
    // What a Cloud's edge proxy hands the server: the browser is remote and signed in by its cookie alone.
    const viaEdge = { "x-forwarded-for": "198.51.100.30", "x-forwarded-proto": "https" };
    const pairing = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const paired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST", headers: { ...viaEdge, "content-type": "application/json" }, body: JSON.stringify({ code: pairing.body.code, label: "Cloud browser", cookie: true }),
    });
    expect(paired.status).toBe(200);
    const browser = { ...viaEdge, cookie: paired.headers.get("set-cookie")!.split(";", 1)[0]! };
    try {
      truncateSync(video, size);
      const marks = openSync(video, "r+");
      writeSync(marks, "HEAD", 0);
      writeSync(marks, "TAIL", size - 4);
      closeSync(marks);

      expect((await fetch(`${BASE}${route}`, {
        method: "POST", headers: { ...viaEdge, "content-type": "application/json" }, body: JSON.stringify({ path: pathToFileURL(video).href, media: true }),
      })).status).toBe(403);
      const issued = await fetch(`${BASE}${route}`, {
        method: "POST", headers: { ...browser, "content-type": "application/json" }, body: JSON.stringify({ path: pathToFileURL(video).href, media: true }),
      });
      expect(issued.status).toBe(200);
      const link = (await issued.json()) as { url: string; bytes: number };
      expect(link.bytes).toBe(size);

      const first = await fetch(`${BASE}${link.url}`, { headers: { ...browser, range: "bytes=0-" } });
      expect(first.status).toBe(206);
      expect(first.headers.get("content-range")).toBe(`bytes 0-${chunk - 1}/${size}`);
      expect(first.headers.get("content-length")).toBe(String(chunk));
      const firstBytes = Buffer.from(await first.arrayBuffer());
      expect(firstBytes.byteLength).toBe(chunk);
      expect(firstBytes.subarray(0, 4).toString()).toBe("HEAD");

      const small = await fetch(`${BASE}${link.url}`, { headers: { ...browser, range: "bytes=2-3" } });
      expect(small.status).toBe(206);
      expect(await small.text()).toBe("AD");
      const last = await fetch(`${BASE}${link.url}`, { headers: { ...browser, range: "bytes=-4" } });
      expect(last.headers.get("content-range")).toBe(`bytes ${size - 4}-${size - 1}/${size}`);
      expect(await last.text()).toBe("TAIL");
      const middle = await fetch(`${BASE}${link.url}`, { headers: { ...browser, range: `bytes=${chunk}-${size - 1}` } });
      expect(middle.headers.get("content-range")).toBe(`bytes ${chunk}-${2 * chunk - 1}/${size}`);
      await middle.body?.cancel();
      const past = await fetch(`${BASE}${link.url}`, { headers: { ...browser, range: `bytes=${size}-` } });
      expect(past.status).toBe(416);
      expect(past.headers.get("content-range")).toBe(`bytes */${size}`);

      // Save As sends no Range: the whole file streams, named for the download.
      const whole = await fetch(`${BASE}${link.url}`, { headers: browser });
      expect(whole.status).toBe(200);
      expect(whole.headers.get("content-length")).toBe(String(size));
      expect(whole.headers.get("content-disposition")).toBe(`inline; filename="clip.mp4"; filename*=UTF-8''clip.mp4`);
      await whole.body?.cancel();

      // The link is this browser's: the edge without its cookie, and this machine's own callers, get nothing.
      expect((await fetch(`${BASE}${link.url}`, { headers: { ...viaEdge, range: "bytes=0-" } })).status).toBe(403);
      expect((await fetch(`${BASE}${link.url}`, { headers: { range: "bytes=0-" } })).status).toBe(404);
    } finally {
      writeFileSync(video, original);
      await fetch(`${BASE}/api/auth/logout`, { method: "POST", headers: browser }).catch(() => undefined);
    }
  });

  it("shows the copy a bot delivered of an outside picture, and says why one it never delivered is refused", async () => {
    const threadId = "test-linked-file-room-thread";
    const ref = "Heidi, 51 – Sideboard\n\n".length;
    const refused = await fetch(`${BASE}/api/threads/${threadId}/messages/outside-image-message/file?preview=1&ref=${ref}`);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBe("outside_workspace");

    const delivered = await fetch(`${BASE}/api/threads/${threadId}/messages/delivered-image-reply-message/file?preview=1&ref=${ref}`);
    expect(delivered.status).toBe(200);
    expect(delivered.headers.get("content-type")).toBe("image/png");
    expect(await delivered.text()).toBe("delivered photo bytes");

    const saved = await fetch(`${BASE}/api/threads/${threadId}/messages/delivered-image-reply-message/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: pathToFileURL(join(home, "Downloads", "sideboard.png")).href }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.text()).toBe("delivered photo bytes");
  });

  it("saves a file attached to a hand-off result card, and only that file", async () => {
    const threadId = "test-linked-file-room-thread";
    const save = (id: string, path: string) => api("POST", `/api/threads/${threadId}/messages/${id}/file`, { path });
    const attached = await fetch(`${BASE}/api/threads/${threadId}/messages/handoff-result-card/file`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: join(home, ".openmausbot", "attachments", "5e1dbd0a-7c3a-4f1e-9b2d-6a0c4f8e2b71.png") }),
    });
    expect(attached.status).toBe(200);
    expect(await attached.text()).toBe("delivered photo bytes");
    expect((await save("handoff-result-card", join(home, "Downloads", "sideboard.png"))).status).toBe(403);
    expect((await save("plain-activity-card", join(home, ".openmausbot", "attachments", "5e1dbd0a-7c3a-4f1e-9b2d-6a0c4f8e2b71.png"))).status).toBe(403);
  });

  it("downloads an exact user attachment only from the private attachment store", async () => {
    const threadId = "test-linked-file-room-thread";
    const shared = join(home, ".openmausbot", "attachments", "shared-notes.pdf");
    const response = await fetch(
      `${BASE}/api/threads/${threadId}/messages/user-attached-file-message/file`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: shared }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("%PDF shared from the phone\n");
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("Trip%20notes.pdf");
    expect(response.headers.get("content-disposition")).not.toContain(".exe");
    expect(response.headers.get("content-disposition")).not.toContain("shared-notes.pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    expect((await api(
      "POST",
      `/api/threads/${threadId}/messages/prose-file-message/file`,
      { path: shared },
    )).status).toBe(403);
    expect((await api(
      "POST",
      `/api/threads/${threadId}/messages/user-attached-file-message/file`,
      { path: join(home, ".openmausbot", "attachments", "different.pdf") },
    )).status).toBe(403);
    expect((await api(
      "POST",
      `/api/threads/${threadId}/messages/user-outside-file-message/file`,
      { path: join(home, ".openmausbot", "workspaces", "test-bot-a", "phone report.md") },
    )).status).toBe(403);
  });

  it("404s an image on a conversation that does not exist, without inventing one", async () => {
    // messagesFor caches a ThreadState for any id, so an unguarded route would let a client grow that map.
    const before = (await api("GET", "/api/bots")).body.bots.length;
    const res = await fetch(`${BASE}/api/threads/not-a-thread/messages/not-a-message/image`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("no such conversation");
    expect((await api("GET", "/api/threads/not-a-thread/messages")).status).toBe(404);
    expect((await api("GET", "/api/bots")).body.bots.length).toBe(before);
  });
});

describe("resumable event stream", () => {
  // A bot-level field: one numbered frame per change. A conversation's change (an unread mark is one) also sends the
  // thread's own frame, which would number two.
  const nudge = async (botId: string, description = "Changed") => {
    const res = await api("PATCH", `/api/bots/${botId}`, { description });
    expect(res.status).toBe(200);
  };
  /** The frame of the nudge with this description. */
  const nudged = (description: string) => (frame: any) => frame.kind === "bot" && frame.bot.description === description;

  const numbered = (stream: { frames: any[] }) => stream.frames.filter((frame) => frame.seq !== undefined);
  /** Every number after `cursor` arrived: once, in order, none used up on the way. The server may send frames of its own
   * at any time (`bot` and `config`, once a test message to an AI is answered), so a change is not always the very next
   * number, nor the only `bot` frame. */
  const expectUnbroken = (frames: any[], cursor: number) =>
    expect(frames.map((frame) => frame.seq)).toEqual(frames.map((_, at) => cursor + 1 + at));

  it("hands out a cursor and numbers every frame", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const stream = await openSse(`${BASE}/api/events`);
    try {
      const hello = await stream.until((f) => f.kind === "hello");
      expect(hello.cursor).toMatch(/^[0-9a-f]{8}:\d+$/);
      expect(hello.resumed).toBe(false);

      await nudge(botId);
      await nudge(botId);
      // The PATCH response and the SSE frame travel on different sockets: wait for the frames.
      await stream.until(() => stream.frames.filter((f) => f.kind === "bot").length >= 2);
      const bots = stream.frames.filter((f) => f.kind === "bot");
      expect(bots[1].seq).toBeGreaterThan(bots[0].seq);
    } finally {
      stream.close();
    }
  });

  it("sends browser-visible heartbeats without moving the replay cursor", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;
    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((frame) => frame.kind === "hello");
    const [streamId, start] = hello.cursor.split(":");
    let next: any;
    try {
      expect(await first.until((frame) => frame.kind === "ping")).toEqual({ kind: "ping" });
      await nudge(botId, "After a heartbeat");
      next = await first.until(nudged("After a heartbeat"));
      expectUnbroken(numbered(first), Number(start));
    } finally {
      first.close();
    }

    const cursor = `${streamId}:${next.seq}`;
    const resumed = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
    try {
      expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
    } finally {
      resumed.close();
    }
  });

  it("replays exactly what a disconnected client missed", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((f) => f.kind === "hello");
    await nudge(botId, "Seen");
    const seen = await first.until(nudged("Seen"));
    // A real client advances its cursor as frames arrive: resume from the last frame it saw.
    const cursor = `${hello.cursor.split(":")[0]}:${seen.seq}`;
    let resumed: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      for (const description of ["One", "Two", "Three"]) await nudge(botId, description);
      resumed = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
      const back = await resumed.until((f) => f.kind === "hello");
      expect(back.resumed).toBe(true);
      // The first client stayed connected, so it holds what the other one missed.
      const last = (await first.until(nudged("Three"))).seq;
      await resumed.until((f) => f.seq === last);
      const replayed = numbered(resumed).filter((f) => f.seq <= last);
      expectUnbroken(replayed, seen.seq);
      expect(replayed).toEqual(numbered(first).filter((f) => f.seq > seen.seq && f.seq <= last));
      const changes = replayed.filter((f) => f.kind === "bot").map((f) => f.bot.description);
      expect([...new Set(changes)].filter((description) => description !== "Seen")).toEqual(["One", "Two", "Three"]);
    } finally {
      first.close();
      resumed?.close();
    }
  });

  it("resumes a browser EventSource through Last-Event-ID alone", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((f) => f.kind === "hello");
    first.close();
    await nudge(botId);

    // the id: field is what a browser echoes back on its own reconnect
    const resumed = await openSse(`${BASE}/api/events`, { "last-event-id": hello.cursor });
    try {
      expect((await resumed.until((f) => f.kind === "hello")).resumed).toBe(true);
      await resumed.until((f) => f.kind === "bot");
    } finally {
      resumed.close();
    }
  });

  it("prefers a newer Last-Event-ID over the EventSource URL's stale cursor", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((frame) => frame.kind === "hello");
    await nudge(botId, "Before the drop");
    const seen = await first.until(nudged("Before the drop"));
    first.close();
    await nudge(botId, "After the drop");

    // Native EventSource reconnects reuse their original URL and add Last-Event-ID for the newest numbered frame.
    const resumed = await openSse(
      `${BASE}/api/events?since=${encodeURIComponent(hello.cursor)}`,
      { "last-event-id": `${hello.cursor.split(":")[0]}:${seen.seq}` },
    );
    try {
      expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
      await resumed.until(nudged("After the drop"));
      expectUnbroken(numbered(resumed), seen.seq);
    } finally {
      resumed.close();
    }
  });

  it("keeps delivering everything else when a client declines screen frames", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const stream = await openSse(`${BASE}/api/events?screens=off`);
    try {
      expect((await stream.until((f) => f.kind === "hello")).resumed).toBe(false);
      await nudge(botId);
      await stream.until((f) => f.kind === "bot");
      expect(stream.frames.some((f) => f.kind === "screen")).toBe(false);
    } finally {
      stream.close();
    }
  });

  it("refuses a cursor it cannot honour instead of replaying the wrong run", async () => {
    for (const cursor of ["deadbeef:1", "not-a-cursor", "12345678:999999"]) {
      const stream = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
      try {
        const hello = await stream.until((f) => f.kind === "hello");
        expect(hello.resumed).toBe(false);
      } finally {
        stream.close();
      }
    }
  });
});

describe("instance CLI override API", () => {
  it("round-trips bounded per-instance icons without changing the driver", async () => {
    const before = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    const preset = await api("PATCH", "/api/instances/ghost/icon", { icon: { kind: "preset", preset: "deepseek" } });
    expect(preset.status).toBe(200);
    expect(preset.body.instances.find((i: any) => i.instanceId === "ghost")).toMatchObject({
      driverKind: "not-a-real-driver", icon: { kind: "preset", preset: "deepseek" },
    });
    const savedPreset = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(savedPreset.instances.ghost.icon).toEqual({ kind: "preset", preset: "deepseek" });
    expect(savedPreset.instances.claude).toEqual(before.instances.claude);

    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const custom = await api("PATCH", "/api/instances/ghost/icon", { icon: { kind: "custom", dataUrl: png } });
    expect(custom.status).toBe(200);
    expect(custom.body.instances.find((i: any) => i.instanceId === "ghost").icon).toEqual({ kind: "custom", dataUrl: png });
    expect((await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "ghost").icon).toEqual({ kind: "custom", dataUrl: png });

    expect((await api("PATCH", "/api/instances/ghost/icon", { icon: { kind: "custom", dataUrl: "https://example.test/icon.png" } })).status).toBe(400);
    expect((await api("PATCH", "/api/instances/ghost/icon", { icon: { kind: "preset", preset: "unknown" } })).status).toBe(400);
    expect((await api("PATCH", "/api/instances/nope/icon", { icon: null })).status).toBe(404);

    const reset = await api("PATCH", "/api/instances/ghost/icon", { icon: null });
    expect(reset.status).toBe(200);
    expect(reset.body.instances.find((i: any) => i.instanceId === "ghost").icon).toBeUndefined();
    expect(JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8")).instances.ghost.icon).toBeUndefined();
  });

  it("round-trips a set, clear, and rejects bad input", async () => {
    // ghost is the fixture's one shadow instance (unknown driver)
    const set = await api("PATCH", "/api/instances/ghost", { cli: "/opt/ghost/wrapper sub" });
    expect(set.status).toBe(200);
    const setRow = set.body.instances.find((i: any) => i.instanceId === "ghost");
    expect(setRow.cli).toBe("/opt/ghost/wrapper sub");

    const cleared = await api("PATCH", "/api/instances/ghost", { cli: "" });
    expect(cleared.status).toBe(200);
    const clearedRow = cleared.body.instances.find((i: any) => i.instanceId === "ghost");
    expect(clearedRow.cli).toBeUndefined();

    expect((await api("PATCH", "/api/instances/nope", { cli: "/x" })).status).toBe(404);
    expect((await api("PATCH", "/api/instances/ghost", { cli: 42 })).status).toBe(400);
    expect((await api("PATCH", "/api/instances/ghost", { cli: "/x\ny" })).status).toBe(400);
  });

  it("echoes a path-ish name back as the only cli candidate", async () => {
    const res = await api("GET", "/api/cli-candidates?name=/opt/definitely/not/here");
    expect(res.status).toBe(200);
    expect(res.body.candidates).toEqual(["/opt/definitely/not/here"]);
    expect((await api("GET", "/api/cli-candidates?name=")).body.candidates).toEqual([]);
  });

  it("reports a missing binary as a failed probe with install info", async () => {
    const res = await api("POST", "/api/cli-test", { cli: "/no/such/binary-anywhere", driver: "claudeAgent" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.message).toContain("isn't installed");
    expect(res.body.install?.docsUrl).toBe("https://claude.com/claude-code");
  });

  it("probes the complete wrapper with fixed arguments and no inherited credentials", async () => {
    const script = join(home, "cli-wrapper-probe.mjs");
    writeFileSync(
      script,
      `if (process.argv.slice(2).join(" ") !== "fixed --version") process.exit(9);\nif (process.env.COMPOSIO_API_KEY) process.exit(8);\nconsole.log("wrapper-ok");\n`,
    );
    const cli = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} fixed`;
    const res = await api("POST", "/api/cli-test", { cli });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, version: "wrapper-ok" });
  });

  it("reports excessive probe output without presenting install guidance", async () => {
    const script = join(home, "cli-noisy-probe.mjs");
    writeFileSync(script, `process.stdout.write("x".repeat(70 * 1024));\n`);
    const cli = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const res = await api("POST", "/api/cli-test", { cli, driver: "claudeAgent" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.message).toContain("more than 64 KiB");
    expect(res.body.install).toBeUndefined();
  });

  it("updates only the configured Claude instance and verifies its version", async () => {
    const res = await api("POST", "/api/instances/claude/claude-update", {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, version: "2.1.232 (Claude Code)" });

    expect((await api("POST", "/api/instances/ghost/claude-update", {})).status).toBe(400);
    expect((await api("POST", "/api/instances/missing/claude-update", {})).status).toBe(404);
  });

  it("requires JSON before launching the Claude updater", async () => {
    const res = await fetch(`${BASE}/api/instances/claude/claude-update`, { method: "POST" });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: "content-type must be application/json" });
  });

  it("rejects overlapping provider configuration writes", async () => {
    const slowConfigWrite = api("PUT", "/api/config", { box: { token: "box_slow" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const overlapping = await api("PATCH", "/api/instances/ghost", { cli: "/tmp/ghost-overlap" });
    expect(overlapping.status).toBe(409);
    expect((await slowConfigWrite).status).toBe(200);
  });
});

describe("computer control API (who is driving)", () => {
  let botId = "";

  beforeAll(async () => {
    const created = await api("POST", "/api/bots", {});
    botId = created.body.bot.id;
  });

  it("starts disengaged", async () => {
    const res = await api("GET", `/api/bots/${botId}/computer/control`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ held: false, helpReason: null, heldSinceMs: null });
  });

  it("take → held, broadcast on the wire, release → disengaged", async () => {
    const sse = await openSse(`${BASE}/api/events`);
    try {
      const took = await api("POST", `/api/bots/${botId}/computer/control`, { action: "take" });
      expect(took.status).toBe(200);
      expect(took.body.held).toBe(true);
      const frame = await sse.until(
        (f) => f.kind === "computer-control" && f.botId === botId && f.held === true,
      );
      expect(frame.helpReason).toBeNull();
      const hydrated = await api("GET", "/api/bots");
      expect(hydrated.body.computerControl[botId]).toEqual({ held: true, helpReason: null });
      const released = await api("POST", `/api/bots/${botId}/computer/control`, { action: "release" });
      expect(released.body.held).toBe(false);
    } finally {
      sse.close();
    }
  });

  it("atomically owns and conditionally releases a workspace lease without returning its id", async () => {
    const owner = "lease_5b6bbbd2-b88b-4c50-a748-ec87f332662f";
    const other = "lease_ed602995-306f-480a-8817-e8d8c8fe7d90";
    const took = await api("POST", `/api/bots/${botId}/computer/control`, {
      action: "take",
      controlLeaseId: owner,
    });
    expect(took.body).toMatchObject({ held: true, owned: true, acquired: true });
    expect(JSON.stringify(took.body)).not.toContain(owner);

    const blocked = await api("POST", `/api/bots/${botId}/computer/control`, {
      action: "take",
      controlLeaseId: other,
    });
    expect(blocked.body).toMatchObject({ held: true, owned: false, acquired: false });

    const wrongRelease = await api("POST", `/api/bots/${botId}/computer/control`, {
      action: "release",
      controlLeaseId: other,
    });
    expect(wrongRelease.body).toMatchObject({ held: true, released: false });

    const released = await api("POST", `/api/bots/${botId}/computer/control`, {
      action: "release",
      controlLeaseId: owner,
    });
    expect(released.body).toMatchObject({ held: false, released: true });
    expect(JSON.stringify(released.body)).not.toContain(owner);
  });

  it("rejects malformed workspace leases without echoing them", async () => {
    const invalid = "bad lease value";
    const res = await api("POST", `/api/bots/${botId}/computer/control`, {
      action: "take",
      controlLeaseId: invalid,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(invalid);
  });

  it("refuses an unknown action and an unknown bot", async () => {
    const bad = await api("POST", `/api/bots/${botId}/computer/control`, { action: "hijack" });
    expect(bad.status).toBe(400);
    const ghost = await api("GET", "/api/bots/nope/computer/control");
    expect(ghost.status).toBe(404);
  });

  it("refuses a form-shaped POST — control mutations are JSON-only", async () => {
    const res = await fetch(`${BASE}/api/bots/${botId}/computer/control`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "action=take",
    });
    expect(res.status).toBe(415);
  });

  it("keeps the internal who-is-driving endpoint behind the boot token", async () => {
    const res = await fetch(`${BASE}/api/internal/computer-control?botId=${botId}`);
    expect(res.status).toBe(401);
  });
});
