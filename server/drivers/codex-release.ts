// Release freshness is independent of account-specific model availability.
function parseCodexReleaseVersion(value: string): { parts: number[]; prerelease: boolean } | null {
  const match = /^(?:.*\bcodex-cli\s+)?v?(\d+)\.(\d+)\.(\d+)(-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i.exec(value.trim());
  return match ? { parts: match.slice(1, 4).map(Number), prerelease: Boolean(match[4]) } : null;
}

export function codexVersionBehind(installed: string, latest: string): boolean {
  const a = parseCodexReleaseVersion(installed);
  const b = parseCodexReleaseVersion(latest);
  if (!a || !b || b.prerelease) return false;
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i];
  }
  return a.prerelease;
}

const MAX_RELEASE_RESPONSE_BYTES = 256 * 1024;

async function cancelResponseBody(response: Response): Promise<void> {
  if (typeof response.body?.cancel === "function") {
    await response.body.cancel().catch(() => {});
  }
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const lengthHeader = response.headers?.get?.("content-length");
  if (lengthHeader !== null && lengthHeader !== undefined) {
    const contentLength = Number(lengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await cancelResponseBody(response);
      throw new Error("Release lookup response too large");
    }
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("Release lookup response too large");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as unknown;
  }

  if (typeof response.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Release lookup response too large");
    }
    return JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  }

  return await response.json();
}

export function createCodexReleaseReader(fetchImpl: typeof fetch = fetch, now = Date.now) {
  let cached: Promise<string | null> | undefined;
  let expires = 0;
  return (): Promise<string | null> => {
    if (cached && now() < expires) return cached;
    expires = now() + 60 * 60 * 1000;
    cached = (async () => {
      try {
        const response = await fetchImpl("https://registry.npmjs.org/@openai/codex/latest", {
          signal: AbortSignal.timeout(3000),
          headers: { Accept: "application/json" },
        });
        if (!response.ok) {
          await cancelResponseBody(response);
          throw new Error("Release lookup failed");
        }
        const payload = await readBoundedJson(response, MAX_RELEASE_RESPONSE_BYTES);
        const version = payload !== null && typeof payload === "object" && !Array.isArray(payload)
          && typeof (payload as { version?: unknown }).version === "string"
          ? (payload as { version: string }).version
          : "";
        const parsed = parseCodexReleaseVersion(version);
        if (!parsed || parsed.prerelease) throw new Error("Invalid stable release");
        return version;
      } catch {
        // Offline checks must not make an otherwise usable engine unavailable.
        expires = now() + 5 * 60 * 1000;
        return null;
      }
    })();
    return cached;
  };
}

export const readLatestCodexRelease = createCodexReleaseReader();
