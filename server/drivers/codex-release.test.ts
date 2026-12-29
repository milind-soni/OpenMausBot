import { describe, expect, it, vi } from "vitest";
import { codexVersionBehind, createCodexReleaseReader } from "./codex-release.ts";

describe("Codex stable releases", () => {
  it("compares releases without mistaking newer nightlies or unknown wrappers for old builds", () => {
    for (const version of ["codex-cli 0.154.0", "0.155.0-alpha.16", "0.156.1-beta.1"]) {
      expect(codexVersionBehind(version, "0.156.1")).toBe(true);
    }
    for (const version of ["0.156.1", "0.156.1+build.1", "0.157.0-alpha.1", "1.0.0", "custom nightly", "0.154.0.4"]) {
      expect(codexVersionBehind(version, "0.156.1")).toBe(false);
    }
    expect(codexVersionBehind("0.154.0", "0.157.0-alpha.1")).toBe(false);
  });

  it("shares concurrent checks and refreshes after an hour", async () => {
    let now = 0;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ version: "0.156.1" })));
    const read = createCodexReleaseReader(fetcher, () => now);
    expect(await Promise.all([read(), read()])).toEqual(["0.156.1", "0.156.1"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 3_600_001;
    fetcher.mockResolvedValue(new Response(JSON.stringify({ version: "0.157.0" })));
    expect(await read()).toBe("0.157.0");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails quietly offline and retries after five minutes", async () => {
    let now = 0;
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const read = createCodexReleaseReader(fetcher, () => now);
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 300_001;
    fetcher.mockResolvedValue(new Response(JSON.stringify({ version: "0.156.1" })));
    expect(await read()).toBe("0.156.1");
  });

  it.each([{}, null, [], "text", { version: "nightly" }, { version: "0.157.0-alpha.1" }])(
    "ignores malformed, non-object, or prerelease stable metadata: %j",
    async (body) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)));
      expect(await createCodexReleaseReader(fetcher)()).toBeNull();
    },
  );

  it("cancels unread response bodies when the status is not OK", async () => {
    const cancel = vi.fn(async () => {});
    const response = new Response("error", { status: 500 });
    Object.defineProperty(response, "body", { value: { cancel } });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
    expect(await createCodexReleaseReader(fetcher)()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels and rejects when Content-Length exceeds 256 KiB", async () => {
    const cancel = vi.fn(async () => {});
    const response = new Response(JSON.stringify({ version: "0.156.1" }), {
      status: 200,
      headers: { "content-length": String(256 * 1024 + 1) },
    });
    Object.defineProperty(response, "body", { value: { cancel } });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
    expect(await createCodexReleaseReader(fetcher)()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels and rejects when streamed chunks exceed 256 KiB without Content-Length", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(128 * 1024).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(stream, { status: 200 }));
    expect(await createCodexReleaseReader(fetcher)()).toBeNull();
    expect(cancelled).toBe(true);
  });

  it("parses UTF-8 BOM-prefixed JSON responses", async () => {
    const payload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ version: "0.156.1" }), "utf8"),
    ]);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(payload, { status: 200 }));
    expect(await createCodexReleaseReader(fetcher)()).toBe("0.156.1");
  });
});
