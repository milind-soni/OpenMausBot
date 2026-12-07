import { FETCH_LIMIT_MS } from "../drivers/openai-chat-fetch.ts";

/** Gemini's and xAI's video APIs as their docs describe them, answered in process: no request leaves the test. */
export type FakeDirectStep =
  /** Gemini's file state, or xAI's job status. */
  | { state: "PROCESSING" | "ACTIVE" | "FAILED" }
  | { status: "pending" | "done" | "failed" | "expired"; error?: string }
  | { http: number; retryAfter?: number };

export interface FakeDirectVideo {
  /** Answers `generativelanguage.googleapis.com`, `storage.googleapis.com`, `api.x.ai` and `vidgen.x.ai` over https, and refuses every other address. */
  fetch: typeof fetch;
  /** The same addresses, with no limit on how long an answer may take (as fetchPastLimit); `fetch` gives up after Node's 300 s. */
  fetchPastLimit: (url: string, init: RequestInit) => Promise<Response>;
  /** Every request `fetch` was asked for, with the host as written and whether it carried a key. */
  requests: Array<{ method: string; host: string; path: string; keyed: boolean; body?: Record<string, unknown> }>;
  /** What the next job does; the last step repeats. */
  script: {
    submitStatus: number;
    /** Gemini's answer to the order, when it is not a clip. */
    geminiAnswer?: unknown;
    /** How long Gemini holds its answer to the order, in (fake) timer milliseconds. */
    geminiAnswerAfterMs?: number;
    steps: FakeDirectStep[];
    /** Where xAI says the finished clip is. */
    xaiClipUrl: string;
    /** Where Gemini's download sends the caller on to, when it does. */
    geminiRedirect?: string;
    contentStatus: number;
    content: Buffer;
  };
}

export const FAKE_DIRECT_CLIP = Buffer.from("fake direct mp4 bytes");

export function fakeDirectVideo(): FakeDirectVideo {
  const requests: FakeDirectVideo["requests"] = [];
  const script: FakeDirectVideo["script"] = {
    submitStatus: 200, steps: [{ state: "ACTIVE" }, { status: "done" }], xaiClipUrl: "https://vidgen.x.ai/clips/req-1/video.mp4",
    contentStatus: 200, content: FAKE_DIRECT_CLIP,
  };
  let polled = 0;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const clip = () => new Response(script.contentStatus === 200 ? new Uint8Array(script.content) : "", { status: script.contentStatus, headers: { "content-type": "video/mp4" } });
  /** The next step of the kind this provider reports, so one script serves both. */
  const step = (kind: "state" | "status") => {
    const mine = script.steps.filter((each) => kind in each || "http" in each);
    const next = mine[Math.min(polled, mine.length - 1)]!;
    polled += 1;
    return next;
  };

  const answer = async (input: Parameters<typeof fetch>[0], init: RequestInit | undefined, limited: boolean): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ method, host: url.host, path: `${url.pathname}${url.search}`, keyed: headers.has("authorization") || headers.has("x-goog-api-key"), ...(body ? { body } : {}) });
    if (url.protocol !== "https:") throw new TypeError("fetch failed");
    const refused = { error: { message: "provider body that must never be shown, Bearer leaked-key" } };

    if (url.host === "generativelanguage.googleapis.com") {
      if (method === "POST" && url.pathname === "/v1beta/interactions") {
        polled = 0;
        const held = script.geminiAnswerAfterMs ?? 0;
        if (held) await new Promise((resolve) => setTimeout(resolve, limited ? Math.min(held, FETCH_LIMIT_MS) : held));
        if (limited && held > FETCH_LIMIT_MS) throw new TypeError("fetch failed");
        if (script.submitStatus !== 200) return json(script.submitStatus, refused);
        return json(200, script.geminiAnswer ?? {
          id: "v1_fake", object: "interaction", status: "completed", model: body?.model,
          steps: [{ type: "user_input" }, { type: "model_output", content: [{ type: "video", mime_type: "video/mp4", uri: "https://generativelanguage.googleapis.com/v1beta/files/clip-1" }] }],
        });
      }
      if (url.pathname === "/v1beta/files/clip-1:download") {
        return script.geminiRedirect ? new Response(null, { status: 302, headers: { location: script.geminiRedirect } }) : clip();
      }
      if (url.pathname === "/v1beta/files/clip-1") {
        const next = step("state");
        return "http" in next ? json(next.http, {}, next.retryAfter ? { "retry-after": String(next.retryAfter) } : {}) : json(200, { name: "files/clip-1", ...next });
      }
      return json(404, {});
    }
    if (url.host === "api.x.ai") {
      if (method === "POST" && url.pathname === "/v1/videos/generations") {
        polled = 0;
        return script.submitStatus === 200 ? json(200, { request_id: "req-1" }) : json(script.submitStatus, refused);
      }
      if (url.pathname === "/v1/videos/req-1") {
        const next = step("status");
        if ("http" in next) return json(next.http, {}, next.retryAfter ? { "retry-after": String(next.retryAfter) } : {});
        if (!("status" in next)) return json(500, {});
        if (next.status === "done") return json(200, { status: "done", video: { url: script.xaiClipUrl, duration: 8, respect_moderation: true }, model: "grok-imagine-video-1.5" });
        return json(200, { status: next.status, ...(next.error ? { error: { code: "invalid_argument", message: next.error } } : {}) });
      }
      return json(404, {});
    }
    if (url.host === "vidgen.x.ai" || url.host === "storage.googleapis.com") return clip();
    throw new TypeError("fetch failed");
  };

  return { requests, script, fetch: (input, init) => answer(input, init, true), fetchPastLimit: (url, init) => answer(url, init, false) };
}
