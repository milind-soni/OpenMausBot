import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { checkReach, envPublicUrl, isPublicIp, lanProblem, localLinkBase, probeOriginAtAddress, publicUrlProblem, reachLines, resolvePublicDns, waitForReach } from "./cli-reach.ts";
import { makeTestTls, TEST_TLS_HOST } from "./testing/test-tls.ts";

const descriptor = (environmentId: string) => Response.json({ environmentId });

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

  it("says what to fix when it doesn't, as a command that pastes", () => {
    expect(reachLines("public-url", "https://maus.example.com", 8799, "npx openmausbot", { ok: false, kind: "unreachable", reason: "connection refused" })).toEqual([
      "Reach    ✗ https://maus.example.com doesn't reach this server (connection refused).",
      "           Point your tunnel or proxy at http://127.0.0.1:8799 (on another machine: add --lan and use this machine's address), then run: npx openmausbot account status",
    ]);
    const noName = reachLines("public-url", "https://maus.example.com", 8799, "openmausbot", { ok: false, kind: "unreachable", reason: "no such name yet" });
    expect(noName).toHaveLength(3);
    expect(noName[2]).toContain("cached the name as missing");
    expect(reachLines("public-url", "https://maus.example.com", 8799, "openmausbot", { ok: false, kind: "unreachable", reason: "connection refused" })).toHaveLength(2);
    expect(reachLines("public-url", "https://maus.example.com", 8799, "openmausbot", { ok: false, kind: "other-server" })[0]).toContain("answers as a different server");
    expect(reachLines("lan", "http://192.168.1.20:8799", 8799, "openmausbot")).toEqual(["Reach    http://192.168.1.20:8799   this network only, not encrypted"]);
    expect(reachLines("tailscale", "https://mini.tail1234.ts.net", 8799, "openmausbot", { ok: true, at: Date.parse("2026-11-07T11:04:00") })[0]).toMatch(/✓ answers as this server \(.+\) · your tailnet$/);
  });

  it("waits a while for a tunnel or certificate, then gives up on its budget", async () => {
    let clock = 0, calls = 0;
    const result = await waitForReach(8799, "https://maus.example.com", 3_000, async () => { calls += 1; return { ok: false, kind: "unreachable" }; }, async (ms) => { clock += ms; }, () => clock);
    expect([result.ok, calls]).toEqual([false, 3]);
    calls = 0;
    expect(await waitForReach(8799, "x", 3_000, async () => (++calls === 2 ? { ok: true, at: 1 } : { ok: false, kind: "unreachable" }), async () => {}, () => 0)).toEqual({ ok: true, at: 1 });
  });

  it("classifies public vs private, loopback, link-local, mapped, and reserved IPs", () => {
    for (const ip of ["1.1.1.1", "104.20.23.154", "2606:4700:4700::1111", "[2606:4700::1]"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
    for (const ip of [
      "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.20", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
      "198.18.0.1", "192.0.2.1", "::", "::1", "fc00::1", "fd12::1", "fe80::1", "fec0::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:104.20.23.154", "::ffff:0:127.0.0.1",
      "64:ff9b::10.0.0.1", "64:ff9b:1::127.0.0.1", "2002:7f00:0001::1", "2001::1", "100::1", "2001:db8::1",
      "not-an-ip", "maus.example.com",
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });

  it("resolves public A and AAAA records over DoH, falling back across endpoints and filtering private answers", async () => {
    const seen: string[] = [];
    const dohFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url.startsWith("https://1.1.1.1/")) return Response.json({ Status: 3 });
      if (url.endsWith("type=A")) {
        return Response.json({
          Status: 0,
          Answer: [
            { type: 5, data: "tunnel.cfargotunnel.com." },
            { type: 1, data: "127.0.0.1" },
            { type: 1, data: "169.254.169.254" },
            { type: 1, data: "104.20.23.154" },
            { type: 1, data: "104.20.23.154" },
          ],
        });
      }
      return Response.json({
        Status: 0,
        Answer: [
          { type: 28, data: "::1" },
          { type: 28, data: "2606:4700::6814:179a" },
        ],
      });
    }) as typeof fetch;

    expect(await resolvePublicDns("bot.example.com", dohFetch)).toEqual(["104.20.23.154", "2606:4700::6814:179a"]);
    expect(seen.some((u) => u.startsWith("https://1.1.1.1/dns-query"))).toBe(true);
    expect(seen.some((u) => u.startsWith("https://8.8.8.8/resolve"))).toBe(true);

    let privateCalls = 0;
    const neverFetch = (async () => { privateCalls += 1; return Response.json({}); }) as typeof fetch;
    expect(await resolvePublicDns("box.tail1234.ts.net", neverFetch)).toEqual([]);
    expect(await resolvePublicDns("service.corp.internal", neverFetch)).toEqual([]);
    expect(await resolvePublicDns("104.20.23.154", neverFetch)).toEqual([]);
    expect(privateCalls).toBe(0);
  });

  it("falls back to public DoH on ENOTFOUND when the local resolver cached NXDOMAIN", async () => {
    const enotfound = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const localOnly = fetching(() => { throw enotfound(); });

    const probed: string[] = [];
    const ok = await checkReach(8799, "https://bot.example.com", localOnly, () => Date.parse("2026-11-07T11:04:00"), {
      resolveDoh: async () => ["127.0.0.1", "104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => {
        probed.push(address);
        if (address === "104.20.23.154") return { kind: "error", code: "ECONNREFUSED" };
        return { kind: "response", status: 200, body: { environmentId: "mine" } };
      },
    });
    expect(probed).toEqual(["104.20.23.154", "172.66.147.243"]);
    expect(ok).toEqual({ ok: true, at: Date.parse("2026-11-07T11:04:00"), viaPublicDns: true });
    expect(reachLines("public-url", "https://bot.example.com", 8799, "openmausbot", ok)[0]).toContain("via public DNS; local DNS cache still catching up");

    const other = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["104.20.23.154"],
      probeAddress: async () => ({ kind: "response", status: 200, body: { environmentId: "someone-else" } }),
    });
    expect(other).toEqual({ ok: false, kind: "other-server" });

    let probedPrivate = 0;
    const privateOnly = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["127.0.0.1", "169.254.169.254", "::ffff:127.0.0.1", "2002:7f00:0001::1"],
      probeAddress: async () => { probedPrivate += 1; return { kind: "response", status: 200, body: { environmentId: "mine" } }; },
    });
    expect(probedPrivate).toBe(0);
    expect(privateOnly).toEqual({ ok: false, kind: "unreachable", reason: "no such name yet" });

    let dohCalls = 0;
    for (const privateOrigin of ["https://mini.tail1234.ts.net", "https://bot.internal"]) {
      const skipped = await checkReach(8799, privateOrigin, localOnly, () => 1, {
        resolveDoh: async () => { dohCalls += 1; return ["104.20.23.154"]; },
      });
      expect(skipped).toEqual({ ok: false, kind: "unreachable", reason: "no such name yet" });
    }
    expect(dohCalls).toBe(0);
  });

  it("continues probing remaining DoH addresses after a response without a usable descriptor", async () => {
    const enotfound = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const localOnly = fetching(() => { throw enotfound(); });

    const probedOk: string[] = [];
    const recovered = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => {
        probedOk.push(address);
        if (address === "104.20.23.154") return { kind: "response", status: 503, body: null };
        return { kind: "response", status: 200, body: { environmentId: "mine" } };
      },
    });
    expect(probedOk).toEqual(["104.20.23.154", "172.66.147.243"]);
    expect(recovered).toEqual({ ok: true, at: 1, viaPublicDns: true });

    const laterOther = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => (
        address === "104.20.23.154"
          ? { kind: "response", status: 503, body: null }
          : { kind: "response", status: 200, body: { environmentId: "someone-else" } }
      ),
    });
    expect(laterOther).toEqual({ ok: false, kind: "other-server" });

    const probedOtherFirst: string[] = [];
    const immediateOther = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => {
        probedOtherFirst.push(address);
        return { kind: "response", status: 200, body: { environmentId: address === "104.20.23.154" ? "someone-else" : "mine" } };
      },
    });
    expect(probedOtherFirst).toEqual(["104.20.23.154"]);
    expect(immediateOther).toEqual({ ok: false, kind: "other-server" });

    const probedThenError: string[] = [];
    const retained503 = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => {
        probedThenError.push(address);
        if (address === "104.20.23.154") return { kind: "response", status: 503, body: null };
        return { kind: "error", code: "ECONNREFUSED" };
      },
    });
    expect(probedThenError).toEqual(["104.20.23.154", "172.66.147.243"]);
    expect(retained503).toEqual({ ok: false, kind: "unreachable", reason: "HTTP 503" });

    const probedTwoHttpFailures: string[] = [];
    const latestHttpFailure = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => {
        probedTwoHttpFailures.push(address);
        if (address === "104.20.23.154") return { kind: "response", status: 503, body: null };
        return { kind: "response", status: 502, body: { error: "bad gateway" } };
      },
    });
    expect(probedTwoHttpFailures).toEqual(["104.20.23.154", "172.66.147.243"]);
    expect(latestHttpFailure).toEqual({ ok: false, kind: "unreachable", reason: "HTTP 502" });

    const probedSlow: string[] = [];
    const budgetExhausted = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      fallbackBudgetMs: 60,
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243"],
      probeAddress: async (_origin, address) => {
        probedSlow.push(address);
        await new Promise((done) => setTimeout(done, 80));
        return { kind: "response", status: 503, body: null };
      },
    });
    expect(probedSlow).toEqual(["104.20.23.154"]);
    expect(budgetExhausted).toEqual({ ok: false, kind: "unreachable", reason: "HTTP 503" });
  });

  it("stops probing DoH addresses once the total fallback budget expires", async () => {
    const enotfound = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const localOnly = fetching(() => { throw enotfound(); });
    const tried: string[] = [];
    const budgets: number[] = [];

    const result = await checkReach(8799, "https://bot.example.com", localOnly, () => 1, {
      fallbackBudgetMs: 60,
      resolveDoh: async () => ["104.20.23.154", "172.66.147.243", "1.1.1.1"],
      probeAddress: async (_origin, address, opts) => {
        tried.push(address);
        if (opts?.timeoutMs !== undefined) budgets.push(opts.timeoutMs);
        await new Promise((done) => setTimeout(done, 80));
        return { kind: "error", code: opts?.signal?.aborted ? "ETIMEDOUT" : "ECONNREFUSED" };
      },
    });
    expect(tried).toEqual(["104.20.23.154"]);
    expect(budgets[0]).toBeLessThanOrEqual(60);
    expect(result).toEqual({ ok: false, kind: "unreachable", reason: "ETIMEDOUT" });
  });

  it("probes a resolved IP directly over TLS with SNI, Host verification, redirect refusal, size cap, and hard wall-clock timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-cli-reach-tls-"));
    const tls = makeTestTls(dir);
    if (!tls) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    let mode: "ok" | "redirect" | "oversized" | "trickle" = "ok";
    let lastHost = "";
    const timers: ReturnType<typeof setInterval>[] = [];
    const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      lastHost = req.headers.host ?? "";
      if (mode === "redirect") {
        res.writeHead(302, { location: "https://other.example.test/" }).end();
        return;
      }
      if (mode === "oversized") {
        res.writeHead(200, { "content-type": "application/json" }).end("x".repeat(20_000));
        return;
      }
      if (mode === "trickle") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write("{");
        const timer = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(" ");
        }, 20);
        timers.push(timer);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ environmentId: "mine" }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const origin = new URL(`https://${TEST_TLS_HOST}:${port}`);

      const ok = await probeOriginAtAddress(origin, "127.0.0.1", { ca: tls.cert });
      expect(ok).toEqual({ kind: "response", status: 200, body: { environmentId: "mine" } });
      expect(lastHost).toBe(`${TEST_TLS_HOST}:${port}`);

      const trailingDot = await probeOriginAtAddress(new URL(`https://${TEST_TLS_HOST}.:${port}`), "127.0.0.1", { ca: tls.cert });
      expect(trailingDot).toEqual({ kind: "response", status: 200, body: { environmentId: "mine" } });

      const wrongHost = await probeOriginAtAddress(new URL(`https://wrong.example.test:${port}`), "127.0.0.1", { ca: tls.cert });
      expect(wrongHost).toEqual({ kind: "error", code: "ERR_TLS_CERT_ALTNAME_INVALID" });

      mode = "redirect";
      expect(await probeOriginAtAddress(origin, "127.0.0.1", { ca: tls.cert })).toEqual({ kind: "error", code: "redirected" });

      mode = "oversized";
      expect(await probeOriginAtAddress(origin, "127.0.0.1", { ca: tls.cert })).toEqual({ kind: "error", code: "response too large" });

      mode = "trickle";
      const started = Date.now();
      expect(await probeOriginAtAddress(origin, "127.0.0.1", { ca: tls.cert, timeoutMs: 120 })).toEqual({ kind: "error", code: "ETIMEDOUT" });
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      for (const timer of timers) clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
