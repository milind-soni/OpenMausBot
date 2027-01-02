import { describe, expect, it, vi } from "vitest";
import { createXClient, createXRelayClient, errorFor, readIncludedXUsage, tregErrorFor, X_CLIENT_TIMEOUT_MS, normalizeHandle, parsePostRef, toPost, X_MESSAGES, XResearchError } from "./x-research.ts";

/** 2026-10-08T00:12:34Z */
const CREATED = 1791418354;

/** A row as anyapi's search answers it (treg's published example). */
const searchRow = (id: string, extra: Record<string, unknown> = {}) => ({
  authorName: "Maus",
  authorUsername: "maus",
  authorVerified: true,
  bookmarkCount: 0,
  conversationId: id,
  createdUtc: CREATED,
  id,
  isReply: false,
  lang: "en",
  likeCount: 18,
  media: [],
  quoteCount: 0,
  replyCount: 5,
  retweetCount: 2,
  text: `post ${id}`,
  url: `https://x.com/i/web/status/${id}`,
  viewCount: 3800,
  ...extra,
});

/** anyapi's account timeline row: shorter names and no author. */
const timelineRow = (id: string, extra: Record<string, unknown> = {}) => ({
  bookmarks: 0,
  createdUtc: CREATED,
  id,
  isPinned: null,
  isReply: false,
  lang: "en",
  likes: 2,
  media: [],
  quotes: 0,
  replies: 0,
  retweets: 0,
  text: `post ${id}`,
  url: `https://x.com/i/web/status/${id}`,
  views: 1597,
  ...extra,
});

/** X's own GraphQL row, as a fallback scraper passes it on. */
const graphqlRow = {
  rest_id: "77",
  core: { user_results: { result: { legacy: { screen_name: "grok", name: "Grok" } } } },
  legacy: { full_text: "hello from grok", favorite_count: 3, retweet_count: 1, reply_count: 0, quote_count: 0, created_at: "Thu Oct 08 00:12:34 +0000 2026" },
  views: { count: "99" },
};

/** A catalog call's verbatim body: the provider's own envelope. */
const anyapi = (data: Record<string, unknown>) => ({ output: { data }, provider: "AnyAPI", costUsd: 0.00075 });

type Reply = { status?: number; body: unknown } | Error;

function fakeFetch(...responses: Reply[]) {
  const calls: Array<{ url: URL; method: string; headers: Headers; body: unknown }> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    const body = typeof next.body === "string" ? next.body : JSON.stringify(next.body);
    return new Response(body, { status: next.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls };
}

/** The Admin's X relay (a Cloud home's OMB_CLOUD_X_URL, or a desktop's from its Cloud sign-in). */
const RELAY = "https://cloud.example.test/api/cloud/services/x";
const clientWith = (fetcher: typeof fetch) => createXRelayClient({ url: RELAY, token: "omb_xd_test", fetcher });

async function failure(promise: Promise<unknown>): Promise<XResearchError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(XResearchError);
    return error as XResearchError;
  }
  throw new Error("expected the call to fail");
}

describe("parsePostRef", () => {
  it("reads a bare id, and an x.com or twitter.com link with its handle", () => {
    expect(parsePostRef("2107987482155561188")).toEqual({ id: "2107987482155561188" });
    expect(parsePostRef("https://x.com/pbteja1998/status/2107987482155561188/photo/1")).toEqual({ id: "2107987482155561188", handle: "pbteja1998" });
    expect(parsePostRef("https://twitter.com/maus/status/42")).toEqual({ id: "42", handle: "maus" });
    expect(parsePostRef("https://mobile.twitter.com/i/web/status/43")).toEqual({ id: "43" });
  });

  it("accepts a status link typed without https://", () => {
    expect(parsePostRef("x.com/maus/status/123")).toEqual({ id: "123", handle: "maus" });
    expect(parsePostRef("mobile.twitter.com/maus/status/124")).toEqual({ id: "124", handle: "maus" });
  });

  it("refuses anything that is not an X post", () => {
    expect(parsePostRef("https://example.com/maus/status/42")).toBeNull();
    expect(parsePostRef("https://x.com/maus")).toBeNull();
    expect(parsePostRef("forty two")).toBeNull();
  });
});

describe("normalizeHandle", () => {
  it("accepts @name, name and an x.com profile link", () => {
    expect(normalizeHandle("@maus")).toBe("maus");
    expect(normalizeHandle("  maus ")).toBe("maus");
    expect(normalizeHandle("https://x.com/maus")).toBe("maus");
    expect(normalizeHandle("https://twitter.com/maus/status/1")).toBe("maus");
  });

  it("accepts links typed without https://", () => {
    expect(normalizeHandle("x.com/maus")).toBe("maus");
    expect(normalizeHandle("www.x.com/maus")).toBe("maus");
    expect(normalizeHandle("twitter.com/maus/status/1")).toBe("maus");
  });

  it("refuses X's own pages, which are not accounts", () => {
    for (const raw of ["https://x.com/home", "https://x.com/i/lists/1", "https://x.com/search?q=maus", "x.com/explore", "https://x.com/settings", "i", "home"]) {
      expect(normalizeHandle(raw), raw).toBeNull();
    }
  });

  it("refuses non-X links and names X does not allow", () => {
    expect(normalizeHandle("https://example.com/maus")).toBeNull();
    expect(normalizeHandle("not a handle!")).toBeNull();
    expect(normalizeHandle("a".repeat(16))).toBeNull();
    expect(normalizeHandle("")).toBeNull();
  });
});

describe("toPost", () => {
  it("reads anyapi's search row", () => {
    expect(toPost(searchRow("7"))).toEqual({
      id: "7",
      url: "https://x.com/maus/status/7",
      author: "@maus",
      authorName: "Maus",
      createdAt: "2026-10-08T00:12:34.000Z",
      text: "post 7",
      likes: 18,
      reposts: 2,
      replies: 5,
      quotes: 0,
      views: 3800,
      isReply: false,
    });
  });

  it("reads anyapi's shorter timeline names, taking the author from the caller", () => {
    expect(toPost(timelineRow("8"), "maus")).toMatchObject({ id: "8", author: "@maus", likes: 2, reposts: 0, replies: 0, quotes: 0, views: 1597 });
  });

  it("reads anyapi's reply row", () => {
    const reply = { authorHandle: "demi", authorName: "Demi", createdUtc: CREATED, id: "9", likeCount: 52, repostCount: 1, replyCount: 0, quoteCount: 0, text: "@jack hi", viewCount: 9460 };
    expect(toPost(reply)).toMatchObject({ id: "9", author: "@demi", authorName: "Demi", likes: 52, reposts: 1, views: 9460 });
  });

  it("reads X's own GraphQL shape from a fallback scraper", () => {
    expect(toPost(graphqlRow)).toEqual({
      id: "77",
      url: "https://x.com/grok/status/77",
      author: "@grok",
      authorName: "Grok",
      createdAt: "2026-10-08T00:12:34.000Z",
      text: "hello from grok",
      likes: 3,
      reposts: 1,
      replies: 0,
      quotes: 0,
      views: 99,
    });
  });

  it("drops a row with no usable id, including one JSON already rounded", () => {
    expect(toPost({ text: "no id" })).toBeNull();
    expect(toPost({ id: "not-a-number", text: "x" })).toBeNull();
    // An id above 2^53 arrives already rounded when a scraper sends a number.
    expect(toPost({ id: Number("2107987482155561188"), text: "x" })).toBeNull();
    expect(toPost({ id: 42, text: "x" })?.id).toBe("42");
    expect(toPost("junk")).toBeNull();
  });

  it("links to the author's own post page whenever the author is known, so a bot never needs its browser to find it", () => {
    expect(toPost({ id: "21", authorUsername: "maus", url: "https://x.com/i/web/status/21", text: "t" })?.url).toBe("https://x.com/maus/status/21");
    expect(toPost(timelineRow("22"), "maus")?.url).toBe("https://x.com/maus/status/22");
    expect(toPost({ id: "23", url: "https://x.com/i/web/status/23", text: "t" })?.url).toBe("https://x.com/i/web/status/23");
  });

  it("builds a link and a placeholder author when the scraper leaves them out", () => {
    const post = toPost({ id: "8", text: "hi" });
    expect(JSON.parse(JSON.stringify(post))).toEqual({ id: "8", url: "https://x.com/i/status/8", author: "@unknown", text: "hi" });
  });

  it("cuts long text at a whole character, emoji included", () => {
    const post = toPost(searchRow("10", { text: `${"a".repeat(1_499)}😀😀` }));
    expect(post?.text).toBe(`${"a".repeat(1_499)}😀…`);
  });

  it("summarizes a quoted post in at most 300 characters", () => {
    const post = toPost(searchRow("11", { quotedTweet: searchRow("12", { authorUsername: "grok", text: "q".repeat(400) }) }));
    expect(post?.quoted).toEqual({ url: "https://x.com/grok/status/12", author: "@grok", text: `${"q".repeat(300)}…` });
  });

  it("extracts X Article title and Draft.js Markdown blocks, including array entityMap MARKDOWN blocks", () => {
    const articlePost = toPost({
      ...graphqlRow,
      rest_id: "88",
      legacy: { ...graphqlRow.legacy, full_text: "https://t.co/article88" },
      article: {
        article_results: {
          result: {
            title: "How We Built It",
            content_state: {
              blocks: [
                { type: "header-one", text: "Overview" },
                { type: "unstyled", text: "Intro paragraph." },
                { type: "header-two", text: "Checklist" },
                { type: "unordered-list-item", text: "First bullet" },
                { type: "unordered-list-item", text: "Second bullet" },
                { type: "ordered-list-item", text: "Step one" },
                { type: "ordered-list-item", text: "Step two" },
                { type: "blockquote", text: "Measure twice." },
                { type: "code-block", text: "const x = 1;" },
                { type: "code-block", text: "console.log(x);" },
                { type: "atomic", text: " ", entityRanges: [{ key: 0, offset: 0, length: 1 }] },
                { type: "atomic", text: " ", entityRanges: [{ key: 1, offset: 0, length: 1 }] },
              ],
              entityMap: [
                { key: "0", value: { type: "MARKDOWN", data: { markdown: "```ts\nexport const ok = true;\n```" } } },
                { key: "1", value: { type: "TWEET", data: { tweetId: "999" } } },
              ],
            },
          },
        },
      },
    });
    expect(articlePost?.articleTitle).toBe("How We Built It");
    expect(articlePost?.articleMarkdown).toBe([
      "# Overview",
      "Intro paragraph.",
      "## Checklist",
      "- First bullet\n- Second bullet",
      "1. Step one\n2. Step two",
      "> Measure twice.",
      "```\nconst x = 1;\nconsole.log(x);\n```",
      "```ts\nexport const ok = true;\n```",
      "https://x.com/i/status/999",
    ].join("\n\n"));
  });

  it("keeps the first line of indented code in article Markdown and quoted articles", () => {
    const code = "    if ready:\n        ship()";
    const markdown = " \r\n\n" + code + "\n";
    const post = toPost({
      id: "88",
      article: { content: {
        blocks: [{ type: "atomic", text: " ", entityRanges: [{ key: 0 }] }],
        entityMap: { 0: { type: "MARKDOWN", data: { markdown } } },
      } },
      quoted_tweet: { id: "87", article: { markdown } },
    });
    expect(post?.articleMarkdown).toBe(code);
    expect(post?.quoted?.articleMarkdown).toBe(code);
  });

  it("extracts X Article from object entityMap, plain_text fallback, and quoted articles", () => {
    const objectMap = toPost({
      id: "89",
      authorUsername: "maus",
      text: "https://t.co/article89",
      article: {
        title: "Field Notes",
        content: {
          blocks: [
            { type: "unstyled", text: "Body line." },
            { type: "atomic", text: " ", entityRanges: [{ key: 0, offset: 0, length: 1 }] },
          ],
          entityMap: {
            "0": { type: "CODE_BLOCK", data: { language: "sh", code: "echo ```hi```" } },
          },
        },
      },
    });
    expect(objectMap?.articleTitle).toBe("Field Notes");
    expect(objectMap?.articleMarkdown).toBe("Body line.\n\n````sh\necho ```hi```\n````");

    const plainFallback = toPost({
      id: "90",
      authorUsername: "maus",
      text: "https://t.co/article90",
      article: { title: "Short Essay", plain_text: "Plain article body." },
      quotedTweet: {
        id: "91",
        authorUsername: "grok",
        text: "https://t.co/article91",
        article_results: { result: { title: "Quoted Guide", preview_text: "p".repeat(350) } },
      },
    });
    expect(plainFallback?.articleTitle).toBe("Short Essay");
    expect(plainFallback?.articleMarkdown).toBe("Plain article body.");
    expect(plainFallback?.quoted).toEqual({
      url: "https://x.com/grok/status/91",
      author: "@grok",
      text: "https://t.co/article91",
      articleTitle: "Quoted Guide",
      articleMarkdown: `${"p".repeat(300)}…`,
    });
  });

  it("renders inline LINK ranges in text blocks, skips invalid entity keys, and bounds repeated entity expansion", () => {
    const linked = toPost({
      id: "92",
      authorUsername: "maus",
      text: "https://t.co/article92",
      article: {
        title: "Links",
        content_state: {
          blocks: [
            {
              type: "unstyled",
              text: "  Read [the docs] and visit guide (v2) today.  ",
              entityRanges: [
                { key: 0, offset: 7, length: 10 },
                { key: 1, offset: 28, length: 10 },
                { key: { toString: null }, offset: 0, length: 2 },
              ],
            },
            {
              type: "header-two",
              text: "See spec",
              entityRanges: [{ key: "0", offset: 4, length: 4 }],
            },
            {
              type: "atomic",
              text: " ",
              entityRanges: [{ key: { toString: null }, offset: 0, length: 1 }],
            },
          ],
          entityMap: [
            { key: { toString: null }, value: { type: "MARKDOWN", data: { markdown: "ignored" } } },
            { key: "0", value: { type: "LINK", data: { url: "https://example.com/docs" } } },
            { key: "1", value: { type: "LINK", data: { url: "https://example.com/a (b)" } } },
          ],
        },
      },
    });
    expect(linked?.articleMarkdown).toBe(
      "Read [\\[the docs\\]](https://example.com/docs) and visit [guide (v2)](https://example.com/a%20%28b%29) today.\n\n## See [spec](https://example.com/docs)",
    );

    const repeated = toPost({
      id: "93",
      authorUsername: "maus",
      text: "https://t.co/article93",
      article: {
        title: "Repeated",
        content_state: {
          blocks: Array.from({ length: 5_000 }, () => ({
            type: "atomic",
            text: " ",
            entityRanges: [{ key: 0, offset: 0, length: 1 }],
          })),
          entityMap: [
            { key: "0", value: { type: "MARKDOWN", data: { markdown: "x".repeat(200_000) } } },
          ],
        },
      },
    });
    expect(repeated?.articleMarkdown).toBe(`${"x".repeat(1_500)}…`);

    let reads = 0;
    const empty = toPost({
      id: "94", authorUsername: "maus", text: "Empty block",
      article: { title: "Empty", content_state: {
        blocks: Array.from({ length: 100 }, () => ({ type: "atomic", text: " ", entityRanges: [{ key: 0 }] })),
        entityMap: [{ key: "0", value: { type: "CODE_BLOCK", data: { get code() { reads++; return "   "; } } } }],
      } },
    });
    expect(empty?.articleMarkdown).toBeUndefined();
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(2);

    // 5,000 one-character inline LINK ranges sharing a ~2,000-character URL must stay fast and bounded.
    const longUrl = `https://example.com/${"p".repeat(1_980)}`;
    const started = performance.now();
    const linkHeavy = toPost({
      id: "94",
      authorUsername: "maus",
      text: "https://t.co/article94",
      article: {
        title: "Link Heavy",
        content_state: {
          blocks: [{
            type: "unstyled",
            text: `   ${"a".repeat(5_000)}`,
            entityRanges: Array.from({ length: 5_000 }, (_, i) => ({ key: 0, offset: i + 3, length: 1 })),
          }],
          entityMap: [{ key: "0", value: { type: "LINK", data: { url: longUrl } } }],
        },
      },
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(linkHeavy?.articleMarkdown).toBe(`${`[a](${longUrl})`.slice(0, 1_500)}…`);

    // Trailing whitespace on a linked paragraph must be discarded before counting against the output budget.
    const trailingLinked = toPost({
      id: "97",
      authorUsername: "maus",
      text: "https://t.co/article97",
      article: {
        title: "Trailing Spaces",
        content_state: {
          blocks: [
            { type: "unstyled", text: `a${" ".repeat(3_003)}`, entityRanges: [{ key: 0, offset: 0, length: 1 }] },
            { type: "unstyled", text: "NEXT" },
          ],
          entityMap: [{ key: "0", value: { type: "LINK", data: { url: "https://example.com" } } }],
        },
      },
    });
    expect(trailingLinked?.articleMarkdown).toBe("[a](https://example.com)\n\nNEXT");

    // A LINK range with heavy leading whitespace must avoid quadratic regex backtracking.
    const paddedLinkStart = performance.now();
    const paddedLink = toPost({
      id: "99",
      authorUsername: "maus",
      text: "https://t.co/article99",
      article: {
        title: "Padded Link",
        content_state: {
          blocks: [{
            type: "unstyled",
            text: `${" ".repeat(40_000)}a`,
            entityRanges: [{ key: 0, offset: 0, length: 40_001 }],
          }],
          entityMap: [{ key: "0", value: { type: "LINK", data: { url: "https://example.com" } } }],
        },
      },
    });
    expect(performance.now() - paddedLinkStart).toBeLessThan(200);
    expect(paddedLink?.articleMarkdown).toBe("[a](https://example.com)");

    // Trailing whitespace on a code-block must be discarded without closing off subsequent blocks.
    const trailingCode = toPost({
      id: "98",
      authorUsername: "maus",
      text: "https://t.co/article98",
      article: {
        title: "Trailing Code Spaces",
        content_state: {
          blocks: [
            { type: "code-block", text: `hello${" ".repeat(3_003)}` },
            { type: "unstyled", text: "NEXT" },
          ],
        },
      },
    });
    expect(trailingCode?.articleMarkdown).toBe("```\nhello\n```\n\nNEXT");

    // A code-block run whose leading whitespace crosses the bound still emits a fenced prefix when later code is non-empty,
    // while genuinely whitespace-only runs emit nothing.
    const paddedCode = toPost({
      id: "95",
      authorUsername: "maus",
      text: "https://t.co/article95",
      article: {
        title: "Padded Code",
        content_state: {
          blocks: [
            { type: "code-block", text: " ".repeat(3_003) },
            { type: "code-block", text: "hello" },
          ],
        },
      },
    });
    expect(paddedCode?.articleMarkdown).toBe(`\`\`\`\n${" ".repeat(1_496)}…`);

    const blankCode = toPost({
      id: "96",
      authorUsername: "maus",
      text: "https://t.co/article96",
      article: {
        title: "Blank Code",
        content_state: {
          blocks: [
            { type: "code-block", text: " ".repeat(3_003) },
            { type: "code-block", text: "   " },
          ],
        },
      },
    });
    expect(blankCode?.articleMarkdown).toBeUndefined();
  });
});

describe("search", () => {
  it("calls anyapi's search with the token, a cost ceiling and Latest, and returns compact posts", async () => {
    const { fetcher, calls } = fakeFetch({ body: anyapi({ items: [searchRow("12"), searchRow("11")], nextCursor: "" }) });
    const result = await clientWith(fetcher).search({ query: "mausbot", sort: "latest", limit: 20 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.href).toBe(`${RELAY}/call/anyapi.x.search.posts`);
    expect(calls[0]!.body).toEqual({ query: "mausbot", queryType: "Latest", limit: 20 });
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer omb_xd_test");
    // Our treg key, the customer tag and the cost ceiling are the relay's to add; nothing of treg's is sent from here.
    expect(calls[0]!.headers.get("x-treg-token")).toBeNull();
    expect(calls[0]!.headers.get("x-treg-route-max-cost")).toBeNull();
    expect(result.posts.map((post) => post.id)).toEqual(["12", "11"]);
    expect(result.newestId).toBe("12");
    expect(result.more).toBe(false);
  });

  it("pages until the limit and reports that more exist", async () => {
    const page = (start: number) => anyapi({
      items: Array.from({ length: 20 }, (_, i) => searchRow(String(start - i))),
      nextCursor: `after-${start}`,
    });
    const { fetcher, calls } = fakeFetch({ body: page(1000) }, { body: page(980) }, { body: page(960) });
    const result = await clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 50 });
    expect(calls.map((call) => (call.body as { cursor?: string }).cursor)).toEqual([undefined, "after-1000", "after-980"]);
    expect(result.posts).toHaveLength(50);
    expect(result.newestId).toBe("1000");
    expect(result.more).toBe(true);
  });

  it("asks whether it may go on before every page, and fetches nothing more once refused", async () => {
    const page = (start: number) => anyapi({ items: Array.from({ length: 20 }, (_, i) => searchRow(String(start - i))), nextCursor: `after-${start}` });
    const { fetcher, calls } = fakeFetch({ body: page(1000) }, { body: page(980) }, { body: page(960) });
    let asked = 0;
    const assertAllowed = () => { asked += 1; if (asked > 1) throw new Error("research was switched off"); };
    const client = createXRelayClient({ url: RELAY, token: "omb_xd_test", fetcher, assertAllowed });
    await expect(client.search({ query: "maus", sort: "latest", limit: 50 })).rejects.toThrow("research was switched off");
    expect(calls).toHaveLength(1);
  });

  it("with sinceId, asks X for newer posts and stops at the first one already seen", async () => {
    const { fetcher, calls } = fakeFetch({ body: anyapi({ items: ["103", "102", "101", "100", "99"].map((id) => searchRow(id)), nextCursor: "c2" }) });
    const result = await clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 20, sinceId: "100" });
    expect((calls[0]!.body as { query: string }).query).toBe("maus since_id:100");
    expect(result.posts.map((post) => post.id)).toEqual(["103", "102", "101"]);
    expect(result.more).toBe(false);
  });

  it("with top sort, asks for Top, and sinceId drops old posts but keeps reading past them", async () => {
    const { fetcher, calls } = fakeFetch({ body: anyapi({ items: ["105", "90", "104"].map((id) => searchRow(id)) }) });
    const result = await clientWith(fetcher).search({ query: "maus", sort: "top", limit: 20, sinceId: "100" });
    expect((calls[0]!.body as { queryType: string }).queryType).toBe("Top");
    expect(result.posts.map((post) => post.id)).toEqual(["105", "104"]);
    expect(result.newestId).toBe("105");
  });

  it("falls back once to treg's routed search when anyapi is down", async () => {
    const { fetcher, calls } = fakeFetch(
      { status: 503, body: { error: "provider_capacity_unavailable" } },
      { body: { output: { posts: [graphqlRow, searchRow("5")], next_cursor: "n2" }, raw: {}, _treg: { served_by: "tikhub.x.twitter-web-fetch-search-timeline" } } },
    );
    const result = await clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 20 });
    expect(calls[1]!.url.href).toBe(`${RELAY}/call/treg.x.search.posts`);
    expect(calls[1]!.body).toEqual({ q: "maus" });
    expect(result.posts.map((post) => post.id)).toEqual(["77", "5"]);
    expect(result.more).toBe(true);
  });

  it("does not fall back on a rejected token or an empty balance", async () => {
    for (const status of [401, 402]) {
      const { fetcher, calls } = fakeFetch({ status, body: { detail: "no" } });
      await failure(clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 20 }));
      expect(calls).toHaveLength(1);
    }
  });
});

describe("result size", () => {
  it("keeps a big answer under the agents result cap, newest id and more first", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => searchRow(String(1000 - i), { text: "x".repeat(900) }));
    const { fetcher } = fakeFetch({ body: anyapi({ items: rows, nextCursor: "" }) });
    const result = await clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 50 });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(22_000);
    expect(Object.keys(result).slice(0, 2)).toEqual(["newestId", "more"]);
    expect(result.posts.length).toBeLessThan(50);
    expect(result.posts[0]!.id).toBe("1000");
    expect(result.newestId).toBe("1000");
    expect(result.more).toBe(true);
  });

  it("trims a post's replies the same way", async () => {
    const replies = Array.from({ length: 20 }, (_, i) => ({ authorHandle: "r", id: String(500 + i), text: "y".repeat(1_400) }));
    const { fetcher } = fakeFetch(
      { body: { output: { found: true, data: { id: "42", text: "hello" } } } },
      { body: anyapi({ items: replies, nextCursor: "" }) },
    );
    const result = await clientWith(fetcher).post({ id: "42", replies: true });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(22_000);
    expect(result.replies!.length).toBeLessThan(20);
    expect(result.moreReplies).toBe(true);
  });
});

describe("userPosts", () => {
  it("reads an account's posts, naming the author, without its replies by default", async () => {
    const { fetcher, calls } = fakeFetch({ body: anyapi({ tweets: [timelineRow("3"), timelineRow("2", { isReply: true })], nextCursor: "" }) });
    const result = await clientWith(fetcher).userPosts({ handle: "maus", limit: 20, includeReplies: false });
    expect(calls[0]!.url.href).toBe(`${RELAY}/call/anyapi.x.user.posts`);
    expect(calls[0]!.body).toEqual({ handle: "maus", limit: 20 });
    expect(result.posts.map((post) => [post.id, post.author])).toEqual([["3", "@maus"]]);
  });

  it("keeps replies when asked", async () => {
    const { fetcher } = fakeFetch({ body: anyapi({ tweets: [timelineRow("3"), timelineRow("2", { isReply: true })] }) });
    const result = await clientWith(fetcher).userPosts({ handle: "maus", limit: 20, includeReplies: true });
    expect(result.posts.map((post) => post.id)).toEqual(["3", "2"]);
  });

  it("skips an old pinned post instead of stopping at it", async () => {
    const rows = [timelineRow("50", { isPinned: true }), timelineRow("120"), timelineRow("110"), timelineRow("100"), timelineRow("90")];
    const { fetcher } = fakeFetch({ body: anyapi({ tweets: rows, nextCursor: "more" }) });
    const result = await clientWith(fetcher).userPosts({ handle: "maus", limit: 20, sinceId: "100", includeReplies: false });
    expect(result.posts.map((post) => post.id)).toEqual(["120", "110"]);
    expect(result.more).toBe(false);
  });

  it("keeps reading past one old post a scraper lists out of order, such as a retweet under its original id", async () => {
    const rows = [timelineRow("120"), timelineRow("60"), timelineRow("110"), timelineRow("100"), timelineRow("90")];
    const { fetcher } = fakeFetch({ body: anyapi({ tweets: rows, nextCursor: "more" }) });
    const result = await clientWith(fetcher).userPosts({ handle: "maus", limit: 20, sinceId: "100", includeReplies: false });
    expect(result.posts.map((post) => post.id)).toEqual(["120", "110"]);
    expect(result.more).toBe(false);
  });

  it("falls back to treg's routed account posts", async () => {
    const { fetcher, calls } = fakeFetch(
      { status: 502, body: { error: "upstream" } },
      { body: { output: { posts: [timelineRow("4")] }, raw: {}, _treg: { served_by: "tikhub.x.user.posts" } } },
    );
    const result = await clientWith(fetcher).userPosts({ handle: "maus", limit: 20, includeReplies: false });
    expect(calls[1]!.url.href).toBe(`${RELAY}/call/treg.x.user.posts`);
    expect(calls[1]!.body).toEqual({ username: "maus" });
    expect(result.posts.map((post) => [post.id, post.author])).toEqual([["4", "@maus"]]);
  });
});

describe("post", () => {
  const tweet = { authorId: "34743251", bookmarks: 1, createdUtc: CREATED, id: "42", likes: 9, media: [], quotes: 1, replies: 2, retweets: 3, text: "hello", views: 500 };

  it("returns one post, and its first page of replies when asked", async () => {
    const { fetcher, calls } = fakeFetch(
      { body: { output: { found: true, data: tweet }, provider: "AnyAPI" } },
      { body: { output: { found: true, data: { items: [{ authorHandle: "a", id: "43", text: "r1" }, { authorHandle: "b", id: "44", text: "r2" }], nextCursor: "r2" } } } },
    );
    const result = await clientWith(fetcher).post({ id: "42", handle: "maus", replies: true });
    expect(calls[0]!.url.href).toBe(`${RELAY}/call/anyapi.twitter.tweet`);
    expect(calls[0]!.body).toEqual({ url: "https://x.com/maus/status/42" });
    expect(calls[1]!.url.href).toBe(`${RELAY}/call/anyapi.x.post.comments`);
    expect(calls[1]!.body).toEqual({ url: "https://x.com/maus/status/42", limit: 20 });
    expect(result.post).toMatchObject({ id: "42", author: "@maus", likes: 9, reposts: 3, replies: 2, quotes: 1, views: 500 });
    expect(result.replies?.map((post) => post.author)).toEqual(["@a", "@b"]);
    expect(result.moreReplies).toBe(true);
  });

  it("makes one request when replies are not asked for, by a canonical link when the handle is unknown", async () => {
    const { fetcher, calls } = fakeFetch({ body: { output: { found: true, data: tweet } } });
    const result = await clientWith(fetcher).post({ id: "42", replies: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ url: "https://x.com/i/web/status/42" });
    expect(result).toEqual({ post: toPost(tweet) });
  });

  it("says plainly when the post is gone", async () => {
    const { fetcher } = fakeFetch({ body: { output: { found: false } } });
    const error = await failure(clientWith(fetcher).post({ id: "42", replies: false }));
    expect(error.code).toBe("not_found");
    expect(error.message).toBe(X_MESSAGES.postNotFound);
  });

  it("keeps a full X Article body on single-post fetches while clipping list rows and respecting RESULT_BUDGET", async () => {
    const longBody = "A".repeat(4_000);
    const articleTweet = {
      ...tweet,
      text: "https://t.co/art42",
      article: { title: "Deep Dive", plain_text: longBody },
    };

    const listFetch = fakeFetch({ body: anyapi({ items: [searchRow("42", { text: "https://t.co/art42", article: { title: "Deep Dive", plain_text: longBody } })], nextCursor: "" }) });
    const listed = await clientWith(listFetch.fetcher).search({ query: "deep dive", sort: "latest", limit: 10 });
    expect(listed.posts[0]?.articleTitle).toBe("Deep Dive");
    expect(listed.posts[0]?.articleMarkdown).toBe(`${"A".repeat(1_500)}…`);

    const singleFetch = fakeFetch({ body: { output: { found: true, data: articleTweet } } });
    const single = await clientWith(singleFetch.fetcher).post({ id: "42", handle: "maus", replies: false });
    expect(single.post.articleTitle).toBe("Deep Dive");
    expect(single.post.articleMarkdown).toBe(longBody);

    // Pathological JSON escaping (every char doubles in JSON) plus replies must still fit inside 22,000 chars
    // while reserving space so requested replies are returned instead of dropped.
    const denseQuotes = '"'.repeat(18_000);
    const replies = Array.from({ length: 5 }, (_, i) => ({ authorHandle: "r", id: String(600 + i), text: `reply ${i}` }));
    const denseFetch = fakeFetch(
      { body: { output: { found: true, data: { ...tweet, text: "https://t.co/art42", article: { title: "Quoted", plain_text: denseQuotes } } } } },
      { body: anyapi({ items: replies, nextCursor: "" }) },
    );
    const dense = await clientWith(denseFetch.fetcher).post({ id: "42", handle: "maus", replies: true });
    expect(JSON.stringify(dense).length).toBeLessThanOrEqual(22_000);
    expect(dense.post.articleMarkdown?.endsWith("…")).toBe(true);
    expect(dense.replies?.map((reply) => reply.id)).toEqual(["600", "601", "602", "603", "604"]);
    expect(dense.moreReplies).toBe(false);
    // Unused reply reserve is returned to the article (well above 22,000 - 6,000 in JSON bytes).
    expect(JSON.stringify(dense.post).length).toBeGreaterThan(19_000);

    // When replies exceed the reserve, replies fill up to the reserve and unused budget stays with the article.
    const bigReplies = Array.from({ length: 12 }, (_, i) => ({ authorHandle: "r", id: String(700 + i), text: "r".repeat(1_000) }));
    const crowdedFetch = fakeFetch(
      { body: { output: { found: true, data: { ...tweet, text: "https://t.co/art42", article: { title: "Quoted", plain_text: denseQuotes } } } } },
      { body: anyapi({ items: bigReplies, nextCursor: "" }) },
    );
    const crowded = await clientWith(crowdedFetch.fetcher).post({ id: "42", handle: "maus", replies: true });
    expect(JSON.stringify(crowded).length).toBeLessThanOrEqual(22_000);
    expect(crowded.replies!.length).toBeGreaterThan(0);
    expect(crowded.replies!.length).toBeLessThan(12);
    expect(crowded.moreReplies).toBe(true);
    expect(crowded.post.articleMarkdown?.endsWith("…")).toBe(true);
  });
});

describe("profile", () => {
  it("maps treg's normalized profile", async () => {
    const { fetcher, calls } = fakeFetch({ body: { output: {
      username: "maus", user_id: "1", name: "Maus", followers: 1200, following: 80, posts_count: 340, is_verified: true, description: "Open source Grok Bot",
    }, raw: {}, _treg: { served_by: "anyapi.x.user.profile" } } });
    expect(await clientWith(fetcher).profile("maus")).toEqual({
      handle: "@maus", name: "Maus", bio: "Open source Grok Bot", followers: 1200, following: 80, posts: 340, verified: true, url: "https://x.com/maus",
    });
    expect(calls[0]!.url.href).toBe(`${RELAY}/call/treg.x.user.profile`);
    expect(calls[0]!.body).toEqual({ username: "maus" });
  });

  it("names the missing account when every scraper misses", async () => {
    const { fetcher } = fakeFetch({ body: { output: { username: null }, raw: {}, _treg: { served_by: null } } });
    const error = await failure(clientWith(fetcher).profile("ghost"));
    expect(error.code).toBe("not_found");
    expect(error.message).toBe(X_MESSAGES.accountNotFound("ghost"));
  });
});

describe("errors", () => {
  it("maps HTTP statuses to plain sentences", () => {
    // What the Admin's relay answers (openmaus-cloud server/cloud-services.ts).
    expect(errorFor(401, { error: "invalid_api_key" })).toMatchObject({ code: "bad_key", message: X_MESSAGES.badKey });
    expect(errorFor(402, { error: "subscription_inactive" })).toMatchObject({ code: "no_credit", message: X_MESSAGES.noPlan });
    expect(errorFor(422, { error: "invalid_request" }).code).toBe("bad_input");
    expect(errorFor(429, {}).code).toBe("rate_limited");
    for (const status of [404, 500, 502, 503]) expect(errorFor(status, {}).code).toBe("unavailable");
    expect(errorFor(503, { error: "service_unavailable" }).message).toBe(X_MESSAGES.unavailable);
  });

  it("treats a network failure, a timeout, junk and an oversized body as unavailable", async () => {
    for (const response of [
      new Error("socket hang up"),
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      { body: "<html>oops</html>" },
      { body: JSON.stringify({ output: { found: true, data: { id: "1", text: "x".repeat(2_100_000) } } }) },
    ]) {
      const { fetcher } = fakeFetch(response);
      const error = await failure(clientWith(fetcher).post({ id: "1", replies: false }));
      expect(error.code).toBe("unavailable");
    }
  });

  it("asks for a new Cloud sign-in when the relay refuses the token, and does not fall back", async () => {
    const { fetcher, calls } = fakeFetch({ status: 401, body: { error: "invalid_api_key", message: "This X research token is not valid." } });
    const error = await failure(clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 20 }));
    expect(error).toMatchObject({ code: "bad_key", message: X_MESSAGES.badKey });
    expect(calls).toHaveLength(1);
  });

  it("does not fall back while the relay says treg is rate-limiting: a second call would only count against the plan too", async () => {
    const { fetcher, calls } = fakeFetch({ status: 503, body: { error: "overloaded", message: "X research is busy right now. Try again in a moment." } });
    const error = await failure(clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 20 }));
    expect(error).toMatchObject({ code: "rate_limited", message: X_MESSAGES.rateLimited });
    expect(calls).toHaveLength(1);
  });

  it("waits longer than the relay's own 30 s, so the relay's answer arrives before this side gives up and falls back", () => {
    expect(X_CLIENT_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  it("passes on the relay's own sentence when this month's allowance is used up, and says how to keep going", async () => {
    const sentence = "Your Pro plan's 5,000 X research calls for October are used up. They reset on 1 November.";
    const { fetcher, calls } = fakeFetch({ status: 429, body: { error: "quota_exceeded", message: sentence } });
    const error = await failure(clientWith(fetcher).search({ query: "maus", sort: "latest", limit: 20 }));
    expect(error).toMatchObject({ code: "rate_limited", message: `${sentence} Add your own treg key to keep going.` });
    expect(calls).toHaveLength(1);
    expect(errorFor(429, { error: "rate_limited", message: "Slow down." }).message).toBe(X_MESSAGES.rateLimited);
  });
});

describe("the plan's included X calls this month", () => {
  const plan = { token: "omb_xd_plan", api: `${RELAY}/`, included: true };
  const usage = { calls: 312, max: 5_000, resetsAt: "2026-11-01T00:00:00.000Z" };

  it("asks the relay's /usage with the plan's bearer, by GET, and reads its answer", async () => {
    const { fetcher, calls } = fakeFetch({ body: usage });
    expect(await readIncludedXUsage(plan, { fetcher })).toEqual(usage);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.href).toBe(`${RELAY}/usage`);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer omb_xd_plan");
    expect(calls[0]!.headers.get("x-treg-token")).toBeNull();
  });

  it("keeps a used-up month and a trial's end, and never counts past the allowance", async () => {
    const trial = { calls: 9, max: 3, usedUp: true, resetsAt: usage.resetsAt, trialEndsAt: "2026-10-25T09:00:00.000Z" };
    expect(await readIncludedXUsage(plan, { fetcher: fakeFetch({ body: trial }).fetcher })).toEqual({ ...trial, calls: 3 });
    expect(await readIncludedXUsage(plan, { fetcher: fakeFetch({ body: { ...usage, calls: 5_000 } }).fetcher })).toEqual({ ...usage, calls: 5_000, usedUp: true });
  });

  it("says nothing for an own key, a refusal, an older relay without /usage, a malformed answer or no answer", async () => {
    const own = fakeFetch();
    expect(await readIncludedXUsage({ token: "treg_own", api: "https://treg.to", included: false }, { fetcher: own.fetcher })).toBeNull();
    expect(own.calls).toEqual([]);
    for (const reply of [
      { status: 401, body: { error: "invalid_api_key", message: "This X research token is not valid." } },
      { status: 404, body: { error: "not_found", message: "Not found." } },
      { status: 402, body: { error: "subscription_inactive" } },
      { status: 503, body: usage },
      { body: { calls: "312", max: 5_000, resetsAt: usage.resetsAt } },
      { body: { calls: 1, max: 5_000, resetsAt: "next month" } },
      { body: "not json" },
      new TypeError("fetch failed"),
    ]) expect(await readIncludedXUsage(plan, { fetcher: fakeFetch(reply).fetcher })).toBeNull();
  });
});

describe("with the person's own treg key", () => {
  const own = { token: "treg_own_key", api: "https://treg.example.test", included: false };

  it("calls treg directly with X-Treg-Token and no bearer, and sends no cost ceiling of ours", async () => {
    const { fetcher, calls } = fakeFetch({ body: anyapi({ items: [searchRow("101")], nextCursor: "" }) });
    const page = await createXClient(own, { fetcher }).search({ query: "maus", sort: "latest", limit: 20 });
    expect(page.posts.map((post) => post.id)).toEqual(["101"]);
    expect(calls[0]!.url.toString()).toBe("https://treg.example.test/call/anyapi.x.search.posts");
    expect(calls[0]!.headers.get("x-treg-token")).toBe("treg_own_key");
    expect(calls[0]!.headers.get("authorization")).toBeNull();
    expect(calls[0]!.headers.get("x-treg-route-max-cost")).toBeNull();
  });

  it("goes through the relay with a bearer when the credential is the plan's", async () => {
    const { fetcher, calls } = fakeFetch({ body: anyapi({ items: [], nextCursor: "" }) });
    await createXClient({ token: "omb_xd_plan", api: RELAY, included: true }, { fetcher }).search({ query: "maus", sort: "latest", limit: 20 });
    expect(calls[0]!.url.toString()).toBe(`${RELAY}/call/anyapi.x.search.posts`);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer omb_xd_plan");
    expect(calls[0]!.headers.get("x-treg-token")).toBeNull();
  });

  it("passes treg's own refusals on as sentences: the key, the balance with its top-up link, a bad request, a rate limit", () => {
    expect(tregErrorFor(401, { detail: "invalid token" })).toMatchObject({ code: "bad_key", message: X_MESSAGES.ownBadKey });
    expect(tregErrorFor(402, { balance_micro: 1200, estimated_cost_micro: 7500, topup_url: "https://treg.to/billing" })).toMatchObject({
      code: "no_credit",
      message: "Your treg balance is too low for this call (balance $0.0012, this call needs about $0.0075). Top up at https://treg.to/billing, then try again.",
    });
    expect(tregErrorFor(402, { detail: { balance_micro: 0, topup_url: "javascript:alert(1)" } }).message).toContain("Top up at https://treg.to,");
    expect(tregErrorFor(422, { detail: "limit must be at most 50" })).toMatchObject({ code: "bad_input", message: "treg refused that request: limit must be at most 50" });
    expect(tregErrorFor(429, { detail: { error: "share_busy", message: "AnyAPI is busy", retry_after_s: 12 } })).toMatchObject({
      code: "rate_limited", message: "treg is rate-limiting this call (AnyAPI is busy). Try again in 12 seconds.",
    });
    expect(tregErrorFor(503, { treg_saturated: true }, new Headers({ "retry-after": "5" })).message).toBe("treg is busy right now. Try again in 5 seconds.");
    expect(tregErrorFor(403, { detail: "provider says no" }, new Headers({ "x-treg-call-id": "c1" }))).toMatchObject({ code: "bad_input", message: "The provider refused that request (HTTP 403): provider says no" });
  });

  it("asks to check the key in Settings when treg refuses it, and does not fall back", async () => {
    const { fetcher, calls } = fakeFetch({ status: 401, body: { detail: "invalid token" } });
    const error = await failure(createXClient(own, { fetcher }).search({ query: "maus", sort: "latest", limit: 20 }));
    expect(error).toMatchObject({ code: "bad_key", message: X_MESSAGES.ownBadKey });
    expect(calls).toHaveLength(1);
  });
});
