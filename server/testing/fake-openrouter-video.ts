import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** OpenRouter's `GET /api/v1/videos/models` as fetched on 2026-12-01, descriptions left out, plus one model no SKU prices. */
export const VIDEO_CATALOG_FIXTURE: unknown = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "openrouter-video-catalog.json"), "utf8"));

export type FakePoll =
  | { status: "pending" | "in_progress" }
  | { status: "completed"; cost?: number; urls?: string[] }
  | { status: "failed" | "cancelled" | "expired"; error?: string }
  | { http: number; retryAfter?: number };

export interface FakeOpenRouterVideo {
  /** Sends `https://openrouter.ai` and its subdomains here, and refuses every other host without calling it. */
  fetch: typeof fetch;
  /** Every request `fetch` was asked for, with the host as written and whether it carried the key. */
  requests: Array<{ method: string; host: string; path: string; keyed: boolean; body?: Record<string, unknown> }>;
  /** What the next job does; the last poll repeats. */
  script: {
    catalogStatus: number;
    submitStatus: number;
    pollingUrl: string;
    polls: FakePoll[];
    contentStatus: number;
    contentType: string;
    content: Buffer;
  };
  stop(): Promise<void>;
}

export const FAKE_CLIP = Buffer.from("fake mp4 bytes");

export async function startFakeOpenRouterVideo(): Promise<FakeOpenRouterVideo> {
  const requests: FakeOpenRouterVideo["requests"] = [];
  const script: FakeOpenRouterVideo["script"] = {
    catalogStatus: 200, submitStatus: 202, pollingUrl: "https://openrouter.ai/api/v1/videos/job-1",
    polls: [{ status: "completed", cost: 0.33 }], contentStatus: 200, contentType: "video/mp4", content: FAKE_CLIP,
  };
  let polled = 0;
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0]!;
    req.resume().on("end", () => {
      if (req.method === "GET" && path === "/api/v1/videos/models") return send(script.catalogStatus, script.catalogStatus === 200 ? VIDEO_CATALOG_FIXTURE : { error: "down" });
      if (req.method === "GET" && path === "/api/v1/key") return send(200, { data: { is_free_tier: false } });
      if (req.method === "POST" && path === "/api/v1/videos") {
        polled = 0;
        return send(script.submitStatus, script.submitStatus === 202
          ? { id: "job-1", polling_url: script.pollingUrl, status: "pending" }
          : { error: { message: "provider body that must never be shown, Bearer sk-or-leaked" } });
      }
      if (req.method === "GET" && path.endsWith("/content")) {
        return void res.writeHead(script.contentStatus, { "content-type": script.contentType }).end(script.contentStatus === 200 ? script.content : "");
      }
      if (req.method === "GET" && path.startsWith("/api/v1/videos/")) {
        const step = script.polls[Math.min(polled, script.polls.length - 1)]!;
        polled += 1;
        if ("http" in step) return send(step.http, {}, step.retryAfter ? { "retry-after": String(step.retryAfter) } : {});
        if (step.status === "completed") {
          return send(200, { id: "job-1", status: "completed", unsigned_urls: step.urls ?? ["https://openrouter.ai/api/v1/videos/job-1/content?index=0"], ...(step.cost !== undefined ? { usage: { cost: step.cost } } : {}) });
        }
        return send(200, { id: "job-1", status: step.status, ...("error" in step ? { error: step.error } : {}) });
      }
      send(404, {});
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  const local = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return {
    requests,
    script,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const keyed = new Headers(init?.headers).has("authorization");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({ method: init?.method ?? "GET", host: url.host, path: `${url.pathname}${url.search}`, keyed, ...(body ? { body } : {}) });
      if (url.protocol !== "https:" || !(url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai"))) throw new TypeError("fetch failed");
      return fetch(`${local}${url.pathname}${url.search}`, init);
    },
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
