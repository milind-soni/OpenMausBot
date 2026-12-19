import { z } from "zod";

export type ForgejoFailureCode =
  | "missing-credentials" | "credentials-revoked" | "unauthorized-user" | "unauthorized-client"
  | "invalid-service-auth" | "malformed-response" | "unsupported-version" | "timeout"
  | "service-unavailable" | "non-fast-forward" | "permission-denied" | "not-found" | "request-failed";

/** Safe to report: it carries no credential, response body, or request header. */
export class ForgejoError extends Error {
  readonly code: ForgejoFailureCode;

  constructor(code: ForgejoFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ForgejoError";
    this.code = code;
  }
}

export type ForgejoRepository = {
  owner: string;
  name: string;
  defaultBranch: string;
  cloneUrl: string;
};

export type ForgejoClientOptions = {
  origin: string;
  serviceToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const name = /^[A-Za-z0-9_.-]+$/;
const version = z.object({ version: z.string() });
const identity = z.object({ login: z.string() });
const repository = z.object({
  name: z.string(),
  default_branch: z.string().min(1),
  clone_url: z.string().url(),
  owner: z.object({ login: z.string() }),
});

/** Only an exact HTTPS origin can be selected; userinfo, paths, queries, and redirects are not repository origins. */
export function forgejoOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new ForgejoError("unauthorized-client", "Forgejo origin is not a valid URL."); }
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new ForgejoError("unauthorized-client", "Forgejo origin must use HTTPS.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new ForgejoError("unauthorized-client", "Forgejo origin must be an origin without userinfo or a path.");
  }
  return url.origin;
}

function validPart(value: string): boolean {
  return name.test(value) && value !== "." && value !== "..";
}

async function responseJson(response: Response): Promise<unknown> {
  if (response.status === 401) throw new ForgejoError("invalid-service-auth", "Forgejo rejected the service credential.");
  if (response.status === 403) throw new ForgejoError("permission-denied", "Forgejo denied the service operation.");
  if (response.status === 404) throw new ForgejoError("not-found", "Forgejo resource was not found.");
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    throw new ForgejoError("service-unavailable", "Forgejo is temporarily unavailable.");
  }
  if (!response.ok) throw new ForgejoError("request-failed", `Forgejo returned HTTP ${response.status}.`);
  try {
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new Error("too large");
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new ForgejoError("malformed-response", "Forgejo returned malformed JSON.", { cause });
  }
}

function parseRepository(value: unknown, origin: string): ForgejoRepository {
  const parsed = repository.safeParse(value);
  if (!parsed.success || !validPart(parsed.data?.owner.login ?? "") || !validPart(parsed.data?.name ?? "")) {
    throw new ForgejoError("malformed-response", "Forgejo returned an invalid repository.");
  }
  const data = parsed.data!;
  const clone = new URL(data.clone_url);
  if (clone.origin !== origin || clone.username || clone.password || clone.pathname !== `/${data.owner.login}/${data.name}.git`) {
    throw new ForgejoError("malformed-response", "Forgejo returned a repository outside the selected origin.");
  }
  return { owner: data.owner.login, name: data.name, defaultBranch: data.default_branch, cloneUrl: data.clone_url };
}

export function createForgejoClient(options: ForgejoClientOptions) {
  const origin = forgejoOrigin(options.origin);
  const request = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!options.serviceToken) throw new ForgejoError("invalid-service-auth", "A Forgejo service credential is required.");

  async function call(path: string, init: RequestInit = {}, token = options.serviceToken): Promise<unknown> {
    let response: Response;
    try {
      response = await request(`${origin}/api/v1${path}`, {
        ...init,
        headers: { Accept: "application/json", Authorization: `token ${token}`, ...init.headers },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      if (cause instanceof ForgejoError) throw cause;
      const timedOut = cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
      throw new ForgejoError(timedOut ? "timeout" : "service-unavailable", timedOut ? "Forgejo timed out." : "Forgejo could not be reached.", { cause });
    }
    return responseJson(response);
  }

  return {
    origin,
    async checkVersion(): Promise<string> {
      const parsed = version.safeParse(await call("/version"));
      const match = parsed.success ? /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(parsed.data.version) : null;
      if (!parsed.success) throw new ForgejoError("malformed-response", "Forgejo returned an invalid version response.");
      if (!match) throw new ForgejoError("unsupported-version", "Forgejo version is not supported.");
      if (Number(match[1]) < 1) throw new ForgejoError("unsupported-version", "Forgejo API v1 requires Forgejo 1 or later.");
      return parsed.data.version;
    },

    /** The Git credential must belong to the user whose common repository is being prepared. */
    async verifyUser(expectedLogin: string, credential: string): Promise<void> {
      if (!credential) throw new ForgejoError("missing-credentials", "A per-user Forgejo credential is required.");
      let response: Response;
      try {
        response = await request(`${origin}/api/v1/user`, {
          headers: { Accept: "application/json", Authorization: `token ${credential}` },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (cause) {
        const timedOut = cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
        throw new ForgejoError(timedOut ? "timeout" : "service-unavailable", timedOut ? "Forgejo timed out." : "Forgejo could not be reached.", { cause });
      }
      if (response.status === 401) throw new ForgejoError("credentials-revoked", "Forgejo rejected the per-user credential.");
      if (response.status === 403) throw new ForgejoError("unauthorized-client", "Forgejo denied this client access to the user identity.");
      if (!response.ok) return responseJson(response).then(() => undefined);
      let body: unknown;
      try { body = await response.json(); } catch (cause) {
        throw new ForgejoError("malformed-response", "Forgejo returned an invalid user identity.", { cause });
      }
      const parsed = identity.safeParse(body);
      if (!parsed.success) throw new ForgejoError("malformed-response", "Forgejo returned an invalid user identity.");
      if (parsed.data.login !== expectedLogin) throw new ForgejoError("unauthorized-user", "The Forgejo credential belongs to another user.");
    },

    async ensureRepository(owner: string, repoName: string): Promise<ForgejoRepository> {
      if (!validPart(owner) || !validPart(repoName)) throw new ForgejoError("unauthorized-client", "Invalid Forgejo repository name.");
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
      try {
        return parseRepository(await call(path), origin);
      } catch (error) {
        if (!(error instanceof ForgejoError) || error.code !== "not-found") throw error;
      }
      const created = await call(`/admin/users/${encodeURIComponent(owner)}/repos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: repoName, private: true, auto_init: true, default_branch: "main" }),
      });
      const result = parseRepository(created, origin);
      if (result.owner !== owner || result.name !== repoName) {
        throw new ForgejoError("unauthorized-user", "Forgejo created a repository for another user.");
      }
      return result;
    },
  };
}

export type ForgejoClient = ReturnType<typeof createForgejoClient>;
