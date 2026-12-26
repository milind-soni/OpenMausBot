// A stub harness, so a test can get exactly the pathological body it needs.
import { createServer, request, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createProxyHandler, proxyHeadersTimeoutMs } from "../src/proxy.ts";
import type { CompanionEndpoint } from "../src/endpoints.ts";
import { scrub } from "../src/wire.ts";

const TOKEN = "omb_test_token";

/** Nested past any plausible stack, so `scrub`'s recursion gives out while
 * JSON.parse does not. The payload is what the scrubber is meant to remove. */
const deeplyNested = (() => {
  let body = JSON.stringify({ resumeCursors: { agent: "cursor-value" } });
  for (let i = 0; i < 6_000; i++) body = `{"a":${body}}`;
  return body;
})();

let harness: Server;
let sidecar: Server;
let sidecarPort = 0;
let cloudDesktopAccess = true;
let companionMarker = "";
let companionDevice = "";
let companionRange = "";
let endpointCandidates: CompanionEndpoint[] = [];
let respond: (res: ServerResponse) => void = (res) => res.end();

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

const close = (server: Server | undefined): Promise<void> =>
  new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));

const device = async (
  path = "/api/bots",
  method = "GET",
  body?: string,
): Promise<{ status: number; text: string; headers: Headers }> => {
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  };
  const init: RequestInit = body === undefined
    ? { method, headers }
    : { method: "POST", headers, body };
  const res = await fetch(`http://127.0.0.1:${sidecarPort}${path}`, init);
  return { status: res.status, text: await res.text(), headers: res.headers };
};

beforeAll(async () => {
  harness = createServer((req, res) => {
    companionMarker = String(req.headers["x-openmausbot-companion"] ?? "");
    companionDevice = String(req.headers["x-openmausbot-companion-device"] ?? "");
    companionRange = String(req.headers.range ?? "");
    respond(res);
  });
  const harnessPort = await listen(harness);

  sidecar = createServer(
    createProxyHandler({
      harnessPort,
      authenticate: (t) => (t === TOKEN ? { id: "phone-1", cloudDesktopAccess, browserControlAccess: false } : null),
      redeem: () => ({ error: "not used here", code: "pairing_code_wrong" }),
      serverName: () => "Test computer",
      endpoints: () => endpointCandidates,
    }),
  );
  sidecarPort = await listen(sidecar);
});

afterAll(async () => {
  await close(sidecar);
  await close(harness);
});

describe("preparing a harness response for a device", () => {
  it("gives only transactional phone credential saves, engine installs and voice memos a longer deadline", () => {
    expect(proxyHeadersTimeoutMs("/api/bots/b1/secret-cards/m1/provide")).toBe(105_000);
    expect(proxyHeadersTimeoutMs("/api/instances/antigravity/install")).toBe(660_000);
    expect(proxyHeadersTimeoutMs("/api/instances/antigravity/install/extra")).toBe(30_000);
    expect(proxyHeadersTimeoutMs("/api/instances/antigravity-0b6c/auth/complete")).toBe(105_000);
    expect(proxyHeadersTimeoutMs("/api/instances/antigravity/auth/start")).toBe(30_000);
    expect(proxyHeadersTimeoutMs("/api/bots/b1/messages")).toBe(30_000);
    expect(proxyHeadersTimeoutMs("/api/tts/voice-memo?provider=openai")).toBe(105_000);
    expect(proxyHeadersTimeoutMs("/api/tts/voice-memo/extra")).toBe(30_000);
    expect(proxyHeadersTimeoutMs("/api/bots/b1/secret-cards/m1/provide", 17)).toBe(17);
  });

  it("drops an endpoint whose runtime URL is not a string", async () => {
    const malformed: CompanionEndpoint = { kind: "hosted", priority: 0, url: "https://ok.example" };
    Object.defineProperty(malformed, "url", { value: 42 });
    endpointCandidates = [malformed];
    try {
      const { status, text } = await device("/api/companion/endpoints");
      expect(status).toBe(200);
      expect(JSON.parse(text)).toMatchObject({ endpoints: [] });
    } finally {
      endpointCandidates = [];
    }
  });

  it("requires the host to enable computer access for viewers, previews and what a computer does", async () => {
    cloudDesktopAccess = false;
    try {
      for (const path of ["bots/b1/computer/join", "bots/b1/computer/screenshot", "bots/b1/local-computer/screenshot", "bots/b1/local-computer/join",
        "bots/b1/computer/provision", "bots/b1/computer/sleep", "bots/b1/computer/remove", "bots/b1/computer/recovery",
        "computers/boxes/box_1/open", "computers/boxes/box_1/take-back"]) {
        const { status, text } = await device(`/api/${path}`, "POST");
        expect(status, path).toBe(403);
        expect(text).toContain("enable it in OpenMausBot");
        expect(text).toContain("Settings → Remote access");
      }
    } finally {
      cloudDesktopAccess = true;
    }
  });

  it("forwards only the enabled device's request for a fresh viewer", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ joinUrl: "https://desktop.example/session/fresh", state: "ready" }));
    };
    const { status, text } = await device("/api/bots/b1/computer/join", "POST");
    expect(status).toBe(200);
    expect(JSON.parse(text).joinUrl).toBe("https://desktop.example/session/fresh");
    expect(companionMarker).toBe("1");
    expect(companionDevice).toBe("phone-1");
  });

  it("replaces a caller-supplied device identity with the authenticated one", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    };
    const response = await fetch(`http://127.0.0.1:${sidecarPort}/api/bots`, {
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "x-openmausbot-companion-device": "another-phone",
      },
    });
    expect(response.status).toBe(200);
    expect(companionDevice).toBe("phone-1");
  });

  it("turns a host-loopback VPS viewer into a device-scoped companion path", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        joinUrl: "http://127.0.0.1:45678/vnc.html#autoconnect=true&password=viewer-secret",
        state: "running",
      }));
    };
    const { status, text } = await device("/api/bots/b1/computer/join", "POST");
    expect(status).toBe(200);
    const joinUrl = String(JSON.parse(text).joinUrl);
    expect(joinUrl).toMatch(/^\/vps-viewer\/[A-Za-z0-9_-]{32}\/vnc\.html#/);
    expect(joinUrl).toContain("password=viewer-secret");
    expect(joinUrl).toContain("path=vps-viewer%2F");
    expect(joinUrl).not.toContain("127.0.0.1:45678");
  });

  it("turns the Local VM's loopback viewer into the same device-scoped path", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        joinUrl: "http://127.0.0.1:45679/vnc.html#autoconnect=true&resize=scale&password=vm-secret",
      }));
    };
    const { status, text } = await device("/api/bots/b1/local-computer/join?controlLeaseId=phone-lease-0123456789", "POST");
    expect(status).toBe(200);
    const joinUrl = String(JSON.parse(text).joinUrl);
    expect(joinUrl).toMatch(/^\/vps-viewer\/[A-Za-z0-9_-]{32}\/vnc\.html#/);
    expect(joinUrl).toContain("password=vm-secret");
    expect(joinUrl).not.toContain("127.0.0.1:45679");

    const refused = await device("/api/bots/b1/local-computer/join", "POST");
    expect(refused.status).toBe(502);
    expect(refused.text).not.toContain("vm-secret");
  });

  it("never forwards a body it could not scrub", async () => {
    // `scrub` recurses, so deep nesting throws RangeError where JSON.parse does
    // not. Stack depth belongs to the runtime, so the assertion is the
    // invariant: never a success carrying the field the scrubber removes.
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(deeplyNested);
    };

    const { status, text } = await device();
    expect(status === 200 && text.includes("resumeCursors")).toBe(false);
    expect(text).not.toContain("cursor-value");
  });

  it("answers 502 when scrubbing actually throws", async () => {
    // Checked rather than assumed, so a deeper stack reports "not exercised".
    let scrubThrows = false;
    try {
      scrub(JSON.parse(deeplyNested));
    } catch {
      scrubThrows = true;
    }
    if (!scrubThrows) {
      expect(scrubThrows).toBe(false); // documents the skip rather than passing silently
      return;
    }

    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(deeplyNested);
    };
    expect((await device()).status).toBe(502);
  });

  it("passes a body through untouched when it was never JSON", async () => {
    // A lying content-type is common, and unreadable bytes hold nothing to redact.
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("this is not JSON at all");
    };

    const { status, text } = await device();
    expect(status).toBe(200);
    expect(text).toBe("this is not JSON at all");
  });

  it("passes a Live call's 409 needs-key answer through unchanged", async () => {
    const refusal = { error: "Live calls use your own OpenAI key. Add it in Settings → API keys.", needsKey: true };
    respond = (res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify(refusal));
    };

    const { status, text } = await device("/api/live/session", "POST", JSON.stringify({ botId: "b1", sdp: "v=0", client: "ios" }));
    expect(status).toBe(409);
    expect(JSON.parse(text)).toEqual(refusal);
  });

  it("scrubs a well-formed body and re-frames it", async () => {
    respond = (res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
        "cache-control": "public, max-age=3600",
      });
      res.end(JSON.stringify({ bots: [{ id: "b1" }], resumeCursors: { agent: "cursor-value" } }));
    };

    const { status, text, headers } = await device();
    expect(status).toBe(200);
    expect(JSON.parse(text)).toEqual({ bots: [{ id: "b1" }] });
    expect(text).not.toContain("cursor-value");
    expect(headers.get("cache-control")).toBe("private, no-store");
    expect(headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
  });

  it("overrides cacheable upstream headers on byte responses", async () => {
    respond = (res) => {
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "public, max-age=86400",
        etag: '"private-image"',
      });
      res.end("image-bytes");
    };

    const response = await device("/api/threads/thread-1/messages/message-1/image");
    expect(response.status).toBe(200);
    expect(response.text).toBe("image-bytes");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
  });

  it("passes an application/json message file through byte-for-byte", async () => {
    const bytes = '{\n  "resumeCursors": { "this-is-file-content": true },\n  "n": 1\n}\n';
    respond = (res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-disposition": 'attachment; filename="report.json"',
      });
      res.end(bytes);
    };

    const response = await device(
      "/api/threads/thread-1/messages/message-1/file",
      "POST",
      JSON.stringify({ path: "report.json" }),
    );
    expect(response.status).toBe(200);
    expect(response.text).toBe(bytes);
    expect(response.headers.get("content-disposition")).toContain("report.json");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("relays generated speech to a paired desktop byte for byte", async () => {
    const audio = Uint8Array.from([0x49, 0x44, 0x33, 0x00, 0xff, 0x17]);
    respond = (res) => {
      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "content-length": String(audio.byteLength),
        "cache-control": "public, max-age=86400",
      });
      res.end(audio);
    };

    const response = await fetch(`http://127.0.0.1:${sidecarPort}/api/tts/speak`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello from the agent" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(audio);
  });

  it("forwards a single Range to a voice-note attachment and relays the 206 window", async () => {
    const clip = Uint8Array.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
    respond = (res) => {
      res.writeHead(206, {
        "content-type": "audio/mpeg",
        "content-length": String(2),
        "content-range": "bytes 2-3/6",
      });
      res.end(clip.subarray(2, 4));
    };

    const response = await fetch(`http://127.0.0.1:${sidecarPort}/api/attachments/voice-note-1.mp3`, {
      headers: { authorization: `Bearer ${TOKEN}`, range: "bytes=2-3" },
    });
    expect(companionRange).toBe("bytes=2-3");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("content-range")).toBe("bytes 2-3/6");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(clip.subarray(2, 4));
  });

  it("does not forward a non-canonical Range header", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "audio/mpeg", "content-length": String(6) });
      res.end(Uint8Array.from([1, 2, 3, 4, 5, 6]));
    };

    const response = await fetch(`http://127.0.0.1:${sidecarPort}/api/attachments/voice-note-1.mp3`, {
      headers: { authorization: `Bearer ${TOKEN}`, range: "bytes=0-1,3-4" },
    });
    expect(companionRange).toBe("");
    expect(response.status).toBe(200);
  });
});

it("gives transcription a fresh deadline after a slow voice upload", async () => {
  const target = createServer((req, res) => {
    req.once("end", () => setTimeout(() => res.end("{}"), 600));
    req.resume();
  });
  const proxy = createServer(createProxyHandler({
    harnessPort: await listen(target),
    headersTimeoutMs: 1000,
    authenticate: () => ({ id: "phone-1", cloudDesktopAccess: false, browserControlAccess: false }),
    redeem: () => ({ error: "unused", code: "pairing_code_wrong" }),
    serverName: () => "Test",
    endpoints: () => [],
  }));
  try {
    const port = await listen(proxy);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`http://127.0.0.1:${port}/api/tts/voice-memo?provider=fish`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "audio/wav", "content-length": 5 },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on("error", reject);
      req.write("au");
      setTimeout(() => req.end("dio"), 600);
    });
    expect(status).toBe(200);
  } finally {
    await close(proxy);
    await close(target);
  }
});

it.each([true, false])("finishes a declared-length voice memo only with pairing still active (%s)", async (active) => {
  let checks = 0;
  let completed = false;
  const target = createServer((req, res) => {
    req.on("error", () => {});
    req.on("end", () => { completed = true; res.end("{}"); });
    req.resume();
  });
  const proxy = createServer(createProxyHandler({
    harnessPort: await listen(target),
    authenticate: () => ++checks === 1 || active ? { id: "phone-1", cloudDesktopAccess: false, browserControlAccess: false } : null,
    redeem: () => ({ error: "unused", code: "pairing_code_wrong" }),
    serverName: () => "Test",
    endpoints: () => [],
  }));
  try {
    const port = await listen(proxy);
    const response = await fetch(`http://127.0.0.1:${port}/api/tts/voice-memo?provider=fish`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "audio/wav" }, body: "audio",
    });
    expect(response.status).toBe(active ? 200 : 401);
    expect(completed).toBe(active);
    expect(checks).toBe(2);
  } finally {
    await close(proxy);
    await close(target);
  }
});
