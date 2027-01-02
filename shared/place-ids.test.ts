// The boundary between My Cloud's ids and this page's: only ids and file references move, never what anyone wrote.
import { describe, expect, it } from "vitest";
import { idsNamed, intoPlace, isPlaceId, isPlaceKey, outOfPlace, ownId, placeEventsPath, placeId, placeKeyOf, placeKeyOfFile, placeOfEventsPath, placeOfUploadPath, placeUploadPath } from "./place-ids.ts";

describe("ids and files cross the boundary, words never do", () => {
  it("leaves a message whose text is exactly a file address as written, both ways", () => {
    const message = { id: "m1", threadId: "t1", text: "/api/attachments/aa11.png", kind: "text" };
    expect(intoPlace(message)).toEqual({ ...message, threadId: "cloud:t1" });
    expect(outOfPlace({ text: "/api/attachments/cloud--aa11.png", threadId: "cloud:t1" }, () => "/api/attachments/aa11.png")).toEqual({ text: "/api/attachments/cloud--aa11.png", threadId: "t1" });
    expect(outOfPlace({ text: "cloud:t1 is the thread" })).toEqual({ text: "cloud:t1 is the thread" });
  });

  it("leaves what a bot wrote alone, ids and all: a widget, an app, a tool call", () => {
    const written = { kind: "widget", threadId: "t1", widget: { botId: "scout", threadId: "t1", html: "<b>/api/attachments/x.png</b>" }, app: { botId: "scout" }, tool: { input: { threadId: "t1" } } };
    const placed = intoPlace(written) as typeof written;
    expect(placed.threadId).toBe("cloud:t1");
    expect(placed.widget).toEqual(written.widget);
    expect(placed.app).toEqual(written.app);
    expect(placed.tool).toEqual(written.tool);
    const sent = outOfPlace({ threadId: "cloud:t1", widget: { botId: "cloud:keep" } }) as { threadId: string; widget: { botId: string } };
    expect(sent).toEqual({ threadId: "t1", widget: { botId: "cloud:keep" } });
  });

  it("names the working file a media card keeps under the page's names too, without where it came from", () => {
    const line = { messages: [{ id: "m1", media: { status: "done", savedAs: "board/1.png", attachments: [{ kind: "image", path: "/data/attachments/one.png", mime: "image/png", source: "/Users/someone/board/1.png" }] } }] };
    const placed = intoPlace(line) as { messages: Array<{ media: { savedAs: string; attachments: unknown[] } }> };
    expect(placed.messages[0]!.media.attachments).toEqual([{ kind: "image", path: "cloud--one.png", mime: "image/png" }]);
    expect(placed.messages[0]!.media.savedAs).toBe("board/1.png");
  });

  it("names a message's files and a bot's avatar under the page's names, and never shows where a file came from on My Cloud", () => {
    const kept = new Map<string, string>();
    const bot = { bot: { id: "scout", avatarUrl: "/api/attachments/face.png", messages: [{ id: "m1", attachments: [{ kind: "file", path: "/data/out/report.pdf", name: "report.pdf", source: "/Users/someone/report.pdf" }] }] } };
    const placed = intoPlace(bot, (name, path) => kept.set(name, path)) as { bot: { id: string; avatarUrl: string; messages: Array<{ attachments: Array<Record<string, unknown>> }> } };
    expect(placed.bot.id).toBe("cloud:scout");
    expect(placed.bot.avatarUrl).toBe("/api/attachments/cloud--face.png");
    expect(placed.bot.messages[0]!.attachments[0]).toEqual({ kind: "file", path: "cloud--report.pdf", name: "report.pdf" });
    // A file named back goes back as My Cloud gave it, wherever the request puts it.
    expect(outOfPlace({ path: "cloud--report.pdf" }, (name) => kept.get(name))).toEqual({ path: "/data/out/report.pdf" });
    expect(outOfPlace({ attachments: [{ path: "cloud--report.pdf" }] }, (name) => kept.get(name))).toEqual({ attachments: [{ path: "/data/out/report.pdf" }] });
  });

  it("puts a media link on the conversation's place route, and nothing else that looks like one", () => {
    expect(intoPlace({ url: "/api/threads/t1/messages/m1/file?media=abc" })).toEqual({ url: "/api/threads/cloud%3At1/messages/m1/file?media=abc" });
    expect(intoPlace({ message: { url: "/api/threads/t1/messages/m1/file?media=abc" } })).toEqual({ message: { url: "/api/threads/t1/messages/m1/file?media=abc" } });
  });

  it("leaves a card's own data alone: a routine run's, a data result's and a burst's", () => {
    const message = { threadId: "t1", routineRun: { data: { botId: "x", threadId: "y" } }, dataResult: { botId: "x", cardId: "c" }, burst: { extra: { fromThreadId: "z" } } };
    const placed = intoPlace(message) as typeof message;
    expect(placed.threadId).toBe("cloud:t1");
    expect(placed.routineRun).toEqual(message.routineRun);
    expect(placed.dataResult).toEqual(message.dataResult);
    expect(placed.burst).toEqual(message.burst);
    expect(outOfPlace({ dataResult: { botId: "cloud:x" } })).toEqual({ dataResult: { botId: "cloud:x" } });
  });
});

describe("a place's key", () => {
  it("is My Cloud's or an own server's, and an id carries it in front", () => {
    for (const key of ["cloud", "s0123abcd"]) expect(isPlaceKey(key), key).toBe(true);
    for (const key of ["", "Cloud", "s0123abc", "s0123abcde", "s0123ABCD", "x0123abcd", undefined]) expect(isPlaceKey(key), String(key)).toBe(false);
    expect(placeKeyOf("cloud:scout")).toBe("cloud");
    expect(placeKeyOf("s0123abcd:scout")).toBe("s0123abcd");
    for (const id of ["scout", "cloud:", "s0123abcd:", "s0123abc:scout", "link-0123abcd-scout"]) {
      expect(isPlaceId(id), id).toBe(false);
      expect(placeKeyOf(id), id).toBeNull();
      expect(ownId(id), id).toBe(id);
    }
    expect(ownId("s0123abcd:t1")).toBe("t1");
    expect(placeId("t1")).toBe("cloud:t1");
    expect(placeId("t1", "s0123abcd")).toBe("s0123abcd:t1");
    expect(placeId("s0123abcd:t1")).toBe("s0123abcd:t1");
  });

  it("names a place's files and its live stream", () => {
    expect(placeKeyOfFile("s0123abcd--a1.png")).toBe("s0123abcd");
    expect(placeKeyOfFile("cloud--a1.png")).toBe("cloud");
    expect(placeKeyOfFile("a1.png")).toBeNull();
    expect(placeEventsPath("cloud")).toBe("/api/places/cloud/events");
    expect(placeOfEventsPath("/api/places/s0123abcd/events")).toBe("s0123abcd");
    expect(placeOfEventsPath("/api/places/elsewhere")).toBeNull();
    expect(placeOfEventsPath("/api/places/elsewhere/events")).toBeNull();
  });

  it("rewrites only its own place's ids and files on the way back", () => {
    expect(intoPlace({ threadId: "t1", path: "/data/a.png" }, () => {}, "s0123abcd")).toEqual({ threadId: "s0123abcd:t1", path: "s0123abcd--a.png" });
    expect(outOfPlace({ threadId: "s0123abcd:t1", botId: "cloud:scout" }, () => undefined, "s0123abcd")).toEqual({ threadId: "t1", botId: "cloud:scout" });
    expect(outOfPlace({ threadId: "s0123abcd:t1", botId: "cloud:scout" })).toEqual({ threadId: "s0123abcd:t1", botId: "scout" });
  });

  it("leaves a bot's own text named path or url alone when told its answer holds no file", () => {
    expect(intoPlace({ path: "MEMORY.md", url: "/api/attachments/a.png" }, () => {}, "cloud", false)).toEqual({ path: "MEMORY.md", url: "/api/attachments/a.png" });
    expect(outOfPlace({ path: "cloud--MEMORY.md" }, () => "topics/x.md", "cloud", false)).toEqual({ path: "cloud--MEMORY.md" });
    expect(intoPlace({ routine: { resultsThreadId: "t1", sourceThreadId: "t2" } })).toEqual({ routine: { resultsThreadId: "cloud:t1", sourceThreadId: "cloud:t2" } });
  });

  it("names an upload for a bot of a place by that place, and takes nothing else for one", () => {
    expect(placeUploadPath("cloud", "attachments")).toBe("/api/places/cloud/attachments");
    expect(placeOfUploadPath("/api/places/s0a1b2c3d/files")).toEqual({ place: "s0a1b2c3d", kind: "files" });
    for (const path of ["/api/places/cloud/files/x", "/api/places/nowhere/files", "/api/places/cloud/events", "/api/files"]) expect(placeOfUploadPath(path), path).toBeNull();
  });

  it("carries the attachment tag of a person's message across as a file's path goes, both ways, and touches no other words", () => {
    const kept: Array<[string, string]> = [];
    const tag = (kind: string, path: string) => `<attached-${kind} path="${path}" name="Lease.pdf" />`;
    // In: a person's message names its file by the page's name, which is remembered for where the place keeps it.
    expect(intoPlace({ role: "user", threadId: "t1", text: `See this.\n\n${tag("file", "/data/attachments/aa11.pdf")}` }, (...pair) => kept.push(pair)))
      .toEqual({ role: "user", threadId: "cloud:t1", text: `See this.\n\n${tag("file", "cloud--aa11.pdf")}` });
    expect(kept).toEqual([["cloud--aa11.pdf", "/data/attachments/aa11.pdf"]]);
    // What a bot wrote is never touched, tag or not; nor is a message's other words, a thread id in them included.
    expect(intoPlace({ role: "bot", text: tag("file", "/data/attachments/aa11.pdf") })).toEqual({ role: "bot", text: tag("file", "/data/attachments/aa11.pdf") });
    expect(intoPlace({ role: "user", text: "cloud:t1 is the thread" })).toEqual({ role: "user", text: "cloud:t1 is the thread" });
    // Out: the page's name goes back as the place's own path, escaped as an attribute is; a name the place never gave stays.
    expect(outOfPlace({ threadId: "cloud:t1", text: tag("image", "cloud--bb22.png") }, (name) => (name === "cloud--bb22.png" ? "/data/attachments/b&b \"22\".png" : undefined)))
      .toEqual({ threadId: "t1", text: tag("image", "/data/attachments/b&amp;b &quot;22&quot;.png") });
    expect(outOfPlace({ text: tag("file", "cloud--zz99.pdf") })).toEqual({ text: tag("file", "cloud--zz99.pdf") });
  });

  it("names every bot and conversation a body is about, and none inside what anyone wrote", () => {
    expect(idsNamed({ botId: "cloud:a", bots: [{ id: "cloud:b", threadId: "cloud:t1" }], threadIds: ["cloud:t2"], fallbackBotId: "c", text: "botId: cloud:x", card: { botId: "cloud:y" } }))
      .toEqual([["botId", "cloud:a"], ["botId", "cloud:b"], ["threadId", "cloud:t1"], ["threadIds", "cloud:t2"], ["fallbackBotId", "c"]]);
  });
});
