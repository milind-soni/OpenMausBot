export type McpHttpFailure = "network" | "status" | "protocol";

export class McpHttpError extends Error {
  readonly kind: McpHttpFailure;
  readonly status: number | undefined;
  readonly wwwAuthenticate: string | undefined;
  readonly responseDetail: string | undefined;
  readonly rpcCode: number | undefined;
  readonly supportedVersions: readonly string[] | undefined;

  constructor(
    kind: McpHttpFailure,
    message: string,
    status?: number,
    wwwAuthenticate?: string,
    responseDetail?: string,
    details: { rpcCode?: number; supportedVersions?: readonly string[] } = {},
  ) {
    super(message);
    this.name = "McpHttpError";
    this.kind = kind;
    this.status = status;
    this.wwwAuthenticate = wwwAuthenticate;
    this.responseDetail = responseDetail;
    this.rpcCode = details.rpcCode;
    this.supportedVersions = details.supportedVersions;
  }
}

export class McpRpcError extends McpHttpError {
  readonly code: number | undefined;
  readonly detail: string;

  constructor(code: number | undefined, detail: string, supportedVersions?: readonly string[]) {
    super("protocol", `MCP error: ${detail}`, undefined, undefined, undefined, {
      ...(code === undefined ? {} : { rpcCode: code }),
      ...(supportedVersions ? { supportedVersions } : {}),
    });
    this.name = "McpRpcError";
    this.code = code;
    this.detail = detail;
  }
}

const ERROR_BODY_MAX_BYTES = 4_096;
const ERROR_BODY_TIMEOUT_MS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseSupportedVersions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const versions: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const version = entry.trim();
    if (!version || version.length > 40 || versions.includes(version)) continue;
    versions.push(version);
    if (versions.length === 8) break;
  }
  return versions;
}

export interface HttpErrorDetail {
  detail?: string;
  rpcCode?: number;
  supportedVersions?: string[];
}

function extractJsonErrorDetail(parsed: unknown): HttpErrorDetail | undefined {
  if (!isRecord(parsed)) return undefined;
  const rpcCode = isRecord(parsed.error) && Number.isSafeInteger(parsed.error.code) ? parsed.error.code as number : undefined;
  const supportedVersions = isRecord(parsed.error) && isRecord(parsed.error.data)
    ? parseSupportedVersions(parsed.error.data.supported)
    : [];
  let detail: string | undefined;
  if (isRecord(parsed.error) && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
    const base = parsed.error.message.trim();
    detail = supportedVersions.length ? `${base} (supported: ${supportedVersions.join(", ")})` : base;
  } else if (typeof parsed.error_description === "string" && parsed.error_description.trim()) {
    detail = parsed.error_description.trim();
  } else if (typeof parsed.error === "string" && parsed.error.trim()) {
    detail = parsed.error.trim();
  } else if (typeof parsed.detail === "string" && parsed.detail.trim()) {
    detail = parsed.detail.trim();
  } else if (typeof parsed.message === "string" && parsed.message.trim()) {
    detail = parsed.message.trim();
  }
  if (!detail && rpcCode === undefined && !supportedVersions.length) return undefined;
  return {
    ...(detail ? { detail } : {}),
    ...(rpcCode === undefined ? {} : { rpcCode }),
    ...(supportedVersions.length ? { supportedVersions } : {}),
  };
}

export async function readHttpErrorDetail(response: Response, signal?: AbortSignal): Promise<HttpErrorDetail | undefined> {
  const drainBody = () => { void response.body?.cancel().catch(() => {}); };
  const mime = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (mime !== "application/json" && mime !== "application/problem+json" && !mime.endsWith("+json")) {
    drainBody();
    return undefined;
  }
  if (signal?.aborted) {
    drainBody();
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let settled = false;
  let timedOut = false;
  let wakeAbort: (() => void) | undefined;
  const aborted = new Promise<null>((resolve) => {
    const trigger = () => {
      if (settled) return;
      timedOut = true;
      void reader.cancel().catch(() => {});
      resolve(null);
    };
    wakeAbort = trigger;
    if (signal?.aborted) trigger();
  });
  const timer = setTimeout(() => wakeAbort?.(), ERROR_BODY_TIMEOUT_MS);
  if (wakeAbort) signal?.addEventListener("abort", wakeAbort, { once: true });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), aborted]);
      if (!next || timedOut) return undefined;
      const { value, done } = next;
      if (done) {
        text += decoder.decode();
        break;
      }
      bytes += value.byteLength;
      if (bytes > ERROR_BODY_MAX_BYTES) return undefined;
      text += decoder.decode(value, { stream: true });
    }
    try {
      return extractJsonErrorDetail(JSON.parse(text));
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  } finally {
    settled = true;
    clearTimeout(timer);
    if (wakeAbort) signal?.removeEventListener("abort", wakeAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
