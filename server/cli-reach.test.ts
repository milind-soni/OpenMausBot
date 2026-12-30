import { describe, expect, it } from "vitest";

import { checkReach, envPublicUrl, lanProblem, localLinkBase, publicUrlProblem, reachLines, waitForReach } from "./cli-reach.ts";

const descriptor = (environmentId: string) => Response.json({ environmentId });

const command = (name = "") => `openmausbot ${name}`;

describe("ways in", () => {
  it("--public-url: https anywhere, http only on a private network", () => {
    expect(publicUrlProblem("https://maus.example.com")).toBeNull();
    expect(publicUrlProblem("http://192.168.1.20:8799")).toBeNull();
    expect(publicUrlProblem("http://box.tail1234.ts.net")).toBeNull();
    expect(publicUrlProblem("http://maus.example.com")).toContain("plain http isn't encrypted");
    expect(publicUrlProblem("maus.example.com")).toContain("must start with https://");
  });

  it("OMB_PUBLIC_URL counts as the address unless it is plain http on the open internet", () => {
    const said: string[] = [];
    expect(envPublicUrl({ OMB_PUBLIC_URL: "https://maus.example.com/" }, (line) => said.push(line))).toBe("https://maus.example.com");
    expect(envPublicUrl({ OMB_PUBLIC_URL: "http://maus.example.com" }, (line) => said.push(line))).toBeUndefined();
    expect(envPublicUrl({}, (line) => said.push(line))).toBeUndefined();
    expect(said).toEqual([expect.stringContaining("OMB_PUBLIC_URL is ignored")]);
  });

  it("--lan on a machine with only public addresses says so", () => {
    expect(lanProblem({ lan: ["192.168.1.20"], tailscale: [] })).toBeNull();
    expect(lanProblem({ lan: [], tailscale: [] })).toContain("no private network address");
  });

  it("a browser on the Docker host opens the published port; elsewhere this server's own", () => {
    expect(localLinkBase("http://localhost:8080", 8799, { OMB_CLI_PREFIX: "docker compose exec omb openmausbot" })).toEqual({ base: "http://localhost:8080", place: "docker" });
    expect(localLinkBase(null, 8799, {})).toEqual({ base: "http://127.0.0.1:8799", place: "machine" });
    expect(localLinkBase("https://maus.example.com", 8799, {})).toEqual({ base: "http://127.0.0.1:8799", place: "machine" });
  });
});

describe("the Reach line", () => {
  const fetching = (remote: () => Response) => (async (url: string | URL | Request) => (String(url).startsWith("http://127.0.0.1") ? descriptor("mine") : remote())) as typeof fetch;

  it("checks the address answers as this very server, with nothing secret sent", async () => {
    expect(await checkReach(8799, "https://maus.example.com", fetching(() => descriptor("mine")), () => 1)).toEqual({ ok: true, at: 1 });
    expect(await checkReach(8799, "https://maus.example.com", fetching(() => descriptor("someone-else")))).toEqual({ ok: false, kind: "other-server" });
    const refused = fetching(() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); });
    expect(await checkReach(8799, "https://maus.example.com", refused)).toEqual({ ok: false, kind: "unreachable", reason: "connection refused" });
  });

  it("cancels unread non-OK bodies, rejects oversized responses, and decodes UTF-8 BOM JSON", async () => {
    let nonOkCancelled = false;
    const nonOkBody = new ReadableStream<Uint8Array>({
      cancel() { nonOkCancelled = true; },
    });
    expect(await checkReach(8799, "https://maus.example.com", fetching(() => new Response(nonOkBody, { status: 502 }))))
      .toEqual({ ok: false, kind: "unreachable", reason: "HTTP 502" });
    expect(nonOkCancelled).toBe(true);

    let headerCancelled = false;
    const headerBody = new ReadableStream<Uint8Array>({
      cancel() { headerCancelled = true; },
    });
    expect(await checkReach(8799, "https://maus.example.com", fetching(() => new Response(headerBody, {
      status: 200,
      headers: { "content-length": String(70 * 1024) },
    })))).toEqual({ ok: false, kind: "unreachable", reason: "HTTP 200" });
    expect(headerCancelled).toBe(true);

    let chunkedCancelled = false;
    let pulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(32 * 1024).fill(0x61));
        if (pulled >= 10) controller.close();
      },
      cancel() { chunkedCancelled = true; },
    });
    expect(await checkReach(8799, "https://maus.example.com", fetching(() => new Response(hugeStream, { status: 200 }))))
      .toEqual({ ok: false, kind: "unreachable", reason: "HTTP 200" });
    expect(chunkedCancelled).toBe(true);
    expect(pulled).toBeLessThan(10);

    const jsonBytes = new TextEncoder().encode('{"environmentId":"mine"}');
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...jsonBytes]);
    expect(await checkReach(8799, "https://maus.example.com", fetching(() => new Response(bomBytes, { status: 200 })), () => 42))
      .toEqual({ ok: true, at: 42 });
  });

  it("says what to fix when it doesn't, as a command that pastes", () => {
    expect(reachLines("public-url", "https://maus.example.com", 8799, command, { ok: false, kind: "unreachable", reason: "connection refused" })).toEqual([
      "Reach    ✗ https://maus.example.com doesn't reach this server (connection refused).",
      "           Point your tunnel or proxy at http://127.0.0.1:8799 (on another machine: add --lan and use this machine's address), then run: openmausbot account status",
    ]);
    const noName = reachLines("public-url", "https://maus.example.com", 8799, command, { ok: false, kind: "unreachable", reason: "no such name yet" });
    expect(noName).toHaveLength(3);
    expect(noName[2]).toContain("cached the name as missing");
    expect(reachLines("public-url", "https://maus.example.com", 8799, command, { ok: false, kind: "unreachable", reason: "connection refused" })).toHaveLength(2);
    expect(reachLines("public-url", "https://maus.example.com", 8799, command, { ok: false, kind: "other-server" })[0]).toContain("answers as a different server");
    expect(reachLines("lan", "http://192.168.1.20:8799", 8799, command)).toEqual(["Reach    http://192.168.1.20:8799   this network only, not encrypted"]);
    expect(reachLines("tailscale", "https://mini.tail1234.ts.net", 8799, command, { ok: true, at: Date.parse("2026-11-07T11:04:00") })[0]).toMatch(/✓ answers as this server \(.+\) · your tailnet$/);
  });

  it("waits a while for a tunnel or certificate, then gives up on its budget", async () => {
    let clock = 0, calls = 0;
    const result = await waitForReach(8799, "https://maus.example.com", 3_000, async () => { calls += 1; return { ok: false, kind: "unreachable" }; }, async (ms) => { clock += ms; }, () => clock);
    expect([result.ok, calls]).toEqual([false, 3]);
    calls = 0;
    expect(await waitForReach(8799, "x", 3_000, async () => (++calls === 2 ? { ok: true, at: 1 } : { ok: false, kind: "unreachable" }), async () => {}, () => 0)).toEqual({ ok: true, at: 1 });
  });
});
