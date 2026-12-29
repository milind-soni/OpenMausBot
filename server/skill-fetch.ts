import { z } from "zod";

import type { GitHubSkillOrigin, SkippedSkillFile } from "../shared/skill-import.ts";
import { readSkillFrontmatter, SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { githubToken, reportGithubAuthFailure } from "./github/token.ts";
import { planSkillFolder, SKILL_FOLDER_LIMITS, type SkillFolderFile } from "./skill-folder.ts";
import { entriesBelow, readWholeListing, TREE, type TreeEntry, treeEntries, type WholeListing } from "./skill-listing.ts";
import { filesInPack, gitBlobSha } from "./skill-pack.ts";

const API = "https://api.github.com";
const RAW_HOST = "raw.githubusercontent.com";
const PACK_HOST = "codeload.github.com";
const USER_AGENT = "OpenMausBot-skills";
const LISTING_MAX_BYTES = 1_048_576;
// GitHub allows 60 API requests an hour without sign-in; downloads from the raw host are not counted against it.
// A full collection takes a listing and a tree per skill, with room left to walk one full folder of other files first.
const IMPORT_LIMITS = { apiRequests: 320, downloads: 1_000, bytes: 64 * 1_048_576, ms: 120_000 };
const PARALLEL_DOWNLOADS = 4;
const PARALLEL_AHEAD = 16;
/** One request in place of many. One that fails, is too big or takes too long is left, and the many are made as if it never was,
 * so it takes nothing from their limit. */
interface Shortcut {
  bytes: number;
  /** For an answer to begin: a blocked host costs no more than this. */
  answerMs: number;
  ms: number;
}
/** GitHub lists up to 100,000 entries at once. */
const WHOLE_LISTING: Shortcut = { bytes: 32 * 1_048_576, answerMs: 5_000, ms: 10_000 };
const PACK: Shortcut = { bytes: 32 * 1_048_576, answerMs: 5_000, ms: 15_000 };
/** A pack holds the whole repository, so it pays only for enough files and not too much beside them. */
const PACK_WORTH = { files: 24, repositoryBytes: 32 * 1_048_576, repositoryBytesPerFile: 64 * 1024 };
class ImportLimitError extends Error {}
/** The whole import ran out of requests, downloads or bytes, rather than one file or folder being too big. */
class ImportBudgetError extends ImportLimitError {}

const TOO_MANY_REQUESTS = "Import request limit reached — paste a specific skill folder instead.";
const TOO_MANY_BYTES = "Import size limit reached — paste a smaller skill folder instead.";

type ImportFetch = typeof fetch & {
  apiRequestsLeft: () => number;
  /** What `use` makes of the answer, or null for the caller to go the long way. */
  shortcut<T>(url: string, limit: Shortcut, init: RequestInit, use: (chunks: AsyncIterable<Uint8Array>) => Promise<T>): Promise<T | null>;
  /** Downloads before their turn: against what is really sent, and not yet against the import's own count. */
  ahead: typeof fetch;
  /** Downloads and bytes this import may still use. */
  room: () => { downloads: number; bytes: number };
  /** Counts a file that is here already as the download it replaces. */
  countReady(bytes: number): void;
  /** Stops whatever is still on its way. */
  end(): void;
};
class GitHubApiError extends Error {}

export interface SkillImportSignIn {
  token: string | null;
  /** Set only when `token` is this audience's sign-in. A 401 on a request that sent it marks that sign-in stale. */
  refused?(): void;
}

/** A refused audience (`null`) stays anonymous and has no `refused`. `githubToken(null)` is the server sign-in off a Team Cloud. */
export function skillImportToken(audience?: string | null): Promise<SkillImportSignIn> {
  if (audience === null) return Promise.resolve({ token: null });
  return githubToken(audience).then((token) => token
    ? { token, refused: () => reportGithubAuthFailure(audience ?? "owner") }
    : { token: null });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function requestHref(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isGitHubApiRequest(input: Parameters<typeof fetch>[0]): boolean {
  try {
    return new URL(requestHref(input)).origin === API;
  } catch {
    return false;
  }
}

function withBearer(input: Parameters<typeof fetch>[0], init: RequestInit | undefined, credential: string): Headers | null {
  // Headers.set quotes an illegal value in its TypeError, which would return the sign-in in the import error.
  if (!/^[A-Za-z0-9_]+$/.test(credential)) return null;
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  headers.set("authorization", `Bearer ${credential}`);
  return headers;
}

async function whole(chunks: AsyncIterable<Uint8Array>): Promise<Buffer<ArrayBuffer>> {
  const all: Uint8Array[] = [];
  for await (const chunk of chunks) all.push(chunk);
  return Buffer.concat(all);
}

interface ImportCount { downloads: number; bytes: number; download(): void; read(bytes: number): void }

const importCount = (): ImportCount => ({
  downloads: 0,
  bytes: 0,
  download() {
    if (++this.downloads > IMPORT_LIMITS.downloads) throw new ImportBudgetError(TOO_MANY_REQUESTS);
  },
  read(bytes) {
    this.bytes += bytes;
    if (this.bytes > IMPORT_LIMITS.bytes) throw new ImportBudgetError(TOO_MANY_BYTES);
  },
});

// One budget for the whole import, enforced while reading the stream.
function boundedImportFetch(
  fetcher: typeof fetch,
  cancel?: AbortSignal,
  authorization: () => Promise<SkillImportSignIn> = () => skillImportToken(),
): ImportFetch {
  let apiRequests = 0;
  const inOrder = importCount(), sent = importCount();
  let reported = false;
  let credential: Promise<SkillImportSignIn> | undefined;
  const timeout = AbortSignal.timeout(IMPORT_LIMITS.ms + WHOLE_LISTING.ms + PACK.ms);
  const ended = new AbortController();
  const signal = AbortSignal.any([timeout, ended.signal, ...(cancel ? [cancel] : [])]);
  // `gh auth token` starts a process; a null answer stays null for this import.
  const credentialOnce = (): Promise<SkillImportSignIn> => {
    if (credential) return credential;
    if (signal.aborted) return (credential = Promise.reject(signal.reason));
    const lookup = authorization();
    void lookup.catch(() => {});
    return (credential = new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      lookup.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    }));
  };
  const send = async (input: Parameters<typeof fetch>[0], init: RequestInit | undefined, until: AbortSignal, counted = true): Promise<Response> => {
    const api = isGitHubApiRequest(input);
    if (api && counted && ++apiRequests > IMPORT_LIMITS.apiRequests) throw new ImportBudgetError(TOO_MANY_REQUESTS);
    until.throwIfAborted();
    const sent: RequestInit = { ...init, signal: until };
    let carried: SkillImportSignIn["refused"];
    let signed = false;
    if (api) {
      const signIn = await credentialOnce();
      const headers = signIn.token ? withBearer(input, init, signIn.token) : null;
      if (headers) {
        sent.headers = headers;
        sent.redirect = "manual";
        signed = true;
        carried = signIn.refused;
      }
    }
    until.throwIfAborted();
    const response = await fetcher(input, sent);
    if (carried && response.status === 401 && !reported) {
      reported = true;
      carried();
    }
    // A signed-in request follows a redirect (a renamed repository) only within the API origin, sending the sign-in again;
    // anywhere else it stops at the redirect, so the sign-in never leaves api.github.com.
    const location = signed && REDIRECTS.has(response.status) ? response.headers.get("location") : null;
    const moved = location && URL.canParse(location, requestHref(input)) ? new URL(location, requestHref(input)) : null;
    if (moved?.origin === API) {
      await response.body?.cancel().catch(() => {});
      return send(moved.href, init, until);
    }
    if (!response.ok) await response.body?.cancel().catch(() => {});
    return response;
  };
  /** The body as it comes in; `took` stops it by throwing. */
  async function* chunksOf(body: NonNullable<Response["body"]>, took: (chunk: number, size: number) => void): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return;
        size += chunk.value.byteLength;
        took(chunk.value.byteLength, size);
        yield chunk.value;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  const reading = (counts: ImportCount[]): typeof fetch => async (input, init) => {
    const api = isGitHubApiRequest(input);
    if (!api) for (const count of counts) count.download();
    const response = await send(input, init, signal);
    if (!response.ok || !response.body) return response;
    const content = await whole(chunksOf(response.body, (chunk, size) => {
      if (size > (api ? LISTING_MAX_BYTES : SKILL_FOLDER_LIMITS.fileBytes)) throw new ImportLimitError(TOO_MANY_BYTES);
      for (const count of counts) count.read(chunk);
    }));
    return new Response(content, { status: response.status, headers: response.headers });
  };
  const shortcut: ImportFetch["shortcut"] = async (url, limit, init, use) => {
    const silent = new AbortController();
    const waiting = setTimeout(() => silent.abort(), limit.answerMs);
    try {
      const response = await send(url, init, AbortSignal.any([signal, silent.signal, AbortSignal.timeout(limit.ms)]), false);
      clearTimeout(waiting);
      if (!response.ok || !response.body) return null;
      const made = await use(chunksOf(response.body, (_chunk, size) => { if (size > limit.bytes) throw new ImportLimitError(TOO_MANY_BYTES); }));
      signal.throwIfAborted();
      return made;
    } catch {
      signal.throwIfAborted();
      return null;
    } finally {
      clearTimeout(waiting);
    }
  };
  const countReady = (size: number) => {
    signal.throwIfAborted();
    inOrder.download();
    inOrder.read(size);
  };
  const room = () => ({
    downloads: IMPORT_LIMITS.downloads - Math.max(inOrder.downloads, sent.downloads),
    bytes: IMPORT_LIMITS.bytes - Math.max(inOrder.bytes, sent.bytes),
  });
  return Object.assign(reading([inOrder, sent]), {
    apiRequestsLeft: () => IMPORT_LIMITS.apiRequests - apiRequests, shortcut, ahead: reading([sent]), room, countReady, end: () => ended.abort(),
  });
}

export interface FetchedSkill {
  source: string;
  /** Absent when GitHub would not list the folder and only SKILL.md came in. */
  github?: GitHubSkillOrigin;
  files: Array<SkillFolderFile & { content: Buffer; executable: boolean }>;
  skipped: SkippedSkillFile[];
}

interface Target {
  owner: string;
  repo: string;
  ref?: string;
  path: string;
  skill?: string;
  /** A link straight to a SKILL.md: what still comes in when GitHub will not list its folder. */
  rawUrl?: string;
}

const OWNER_OR_REPO = /^[\w.-]+$/;

/** Null for a path that does not decode, or would climb out of where it is used once decoded. */
function decodedPath(path: string): string | null {
  try {
    const decoded = path.split("/").filter(Boolean).map(decodeURIComponent).join("/");
    return decoded.split("/").some((part) => part === "." || part === "..") ? null : decoded;
  } catch {
    return null;
  }
}

function target(owner: string, repo: string, ref: string | undefined, path: string, extra: Partial<Target> = {}): Target | { error: string } {
  try { ref = ref === undefined ? undefined : decodeURIComponent(ref); }
  catch { return { error: "that does not look like a GitHub or skills.sh repository, folder, or SKILL.md URL" }; }
  const decoded = decodedPath(path);
  if (!OWNER_OR_REPO.test(owner) || !OWNER_OR_REPO.test(repo) || [owner, repo].some((part) => /^\.+$/.test(part)) || decoded === null ||
    (ref !== undefined && (!ref || ref === "." || ref === ".." || /[\s?#]/.test(ref)))) {
    return { error: "that does not look like a GitHub or skills.sh repository, folder, or SKILL.md URL" };
  }
  return { owner, repo, ...(ref ? { ref } : {}), path: decoded, ...extra };
}

function unwrapSkillCliCommand(text: string): { source: string; skill?: string } | null {
  const cli = text.match(/^(?:(?:npx|pnpx|bunx|pnpm\s+dlx)\s+(?:-y\s+)?skills|skills)\s+(?:add|install|use)\s+(.+)$/i);
  if (!cli) return null;
  const tokens = cli[1]!.match(/(?:"[^"]*"|'[^']*'|\S+)/g)?.map((part) => part.replace(/^["']|["']$/g, "")) ?? [];
  let source = "";
  let skill: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if ((token === "--skill" || token === "-s") && tokens[i + 1]) {
      skill = tokens[++i];
      continue;
    }
    const eq = token.match(/^--skill=(.+)$/i);
    if (eq) {
      skill = eq[1];
      continue;
    }
    if (token === "--agent" || token === "-a") {
      i++;
      continue;
    }
    if (token.startsWith("-")) continue;
    if (!source) source = token;
  }
  return source ? { source, ...(skill ? { skill } : {}) } : null;
}

export function parseSkillSource(input: string): Target | { error: string } {
  const trimmed = input.trim();
  if (!trimmed) return { error: "paste a GitHub repository, folder, or SKILL.md URL" };
  const fromCli = unwrapSkillCliCommand(trimmed);
  const text = fromCli ? fromCli.source : trimmed;
  const cliSkill = fromCli?.skill;
  const withCliSkill = (parsed: Target | { error: string }): Target | { error: string } => {
    if ("error" in parsed || !cliSkill) return parsed;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(cliSkill)) {
      return { error: "that does not look like a valid skill name" };
    }
    return { ...parsed, skill: cliSkill };
  };
  const raw = text.match(/^(https?):\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(.+\/)?SKILL\.md$/i);
  if (raw) {
    // Plain http sends the skill URL in the clear; refuse it rather than upgrade it.
    if (raw[1]!.toLowerCase() !== "https") return { error: "paste an https:// raw.githubusercontent.com link instead of plain http" };
    const parts = (raw[4] ?? "").split("/").filter(Boolean);
    const named = parts[0] === "refs" && (parts[1] === "heads" || parts[1] === "tags") ? 3 : 1;
    if (parts.length < named) return { error: "that does not look like a GitHub or skills.sh repository, folder, or SKILL.md URL" };
    return target(raw[2]!, raw[3]!, parts[named - 1], parts.slice(named).join("/"), { rawUrl: text });
  }
  const github = text.replace(/[?#].*$/, "");
  const blob = github.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/((?:.*\/)?)SKILL\.md$/i);
  if (blob) {
    return target(blob[1]!, blob[2]!, blob[3]!, blob[4]!, {
      rawUrl: `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}SKILL.md`,
    });
  }
  const tree = github.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/i);
  if (tree) return withCliSkill(target(tree[1]!, tree[2]!, tree[3], tree[4] ?? ""));
  const registry = text.match(/^https?:\/\/skills\.sh\/([\w.-]+)\/([\w.-]+)(?:\/([\w.-]+))?\/?$/i);
  if (registry) {
    if ([registry[1], registry[2]].some((part) => part === "." || part === "..") ||
      (registry[3] && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(registry[3]))) {
      return { error: "that does not look like a skills.sh repository or skill URL" };
    }
    // skills.sh pages install from github.com/<owner>/<repo>, filtered to the named skill.
    return withCliSkill({ owner: registry[1]!, repo: registry[2]!, path: "", skill: registry[3] });
  }
  const atSkill = text.match(/^([\w.-]+)\/([\w.-]+)@([a-z0-9]+(?:-[a-z0-9]+)*)$/i);
  if (atSkill) return target(atSkill[1]!, atSkill[2]!, undefined, "", { skill: atSkill[3]! });
  const shorthand = text.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (shorthand) return withCliSkill(target(shorthand[1]!, shorthand[2]!, undefined, ""));
  return { error: "that does not look like a GitHub or skills.sh repository, folder, or SKILL.md URL" };
}

const CONTENT_ENTRY = z.object({
  type: z.string(),
  name: z.string(),
  path: z.string(),
  sha: z.string().optional(),
  download_url: z.string().nullable().optional(),
});
type ContentEntry = z.infer<typeof CONTENT_ENTRY>;

const CONTENT_LISTING = z.array(z.unknown()).catch([]);

function asEntries(listing: z.infer<typeof CONTENT_LISTING>): ContentEntry[] {
  return listing.flatMap((item) => {
    const entry = CONTENT_ENTRY.safeParse(item);
    return entry.success ? [entry.data] : [];
  });
}

function encodePath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  // Security: a URL parser resolves dot segments, which would aim the request at another endpoint of the host.
  if (parts.some((part) => part === "." || part === "..")) throw new Error(`refusing the path ${JSON.stringify(path)}`);
  return parts.map(encodeURIComponent).join("/");
}

function apiError(response: Response, url: string): GitHubApiError {
  const limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
  return new GitHubApiError(limited
    ? "GitHub's API rate limit was reached — try again later"
    : `GitHub API ${response.status} for ${url}`);
}

const API_HEADERS = { accept: "application/vnd.github+json", "user-agent": USER_AGENT };

async function apiGet(url: string, fetcher: typeof fetch, accept = API_HEADERS.accept): Promise<Response> {
  const response = await fetcher(url, { headers: { ...API_HEADERS, accept } });
  if (!response.ok) throw apiError(response, url);
  return response;
}

/** The commit `ref` names now; HEAD is the default branch. */
async function resolveCommit(owner: string, repo: string, ref: string, fetcher: typeof fetch): Promise<string> {
  const url = `${API}/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`;
  const sha = (await (await apiGet(url, fetcher, "application/vnd.github.sha")).text()).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new GitHubApiError(`GitHub did not name a commit for ${url}`);
  return sha;
}

/** A repository read at one commit; `trees` holds the folder hashes its listings named. */
interface Snapshot {
  owner: string;
  repo: string;
  commit: string;
  trees: Map<string, string>;
  /** Every folder of the repository, once one request gave them all. */
  whole?: WholeListing;
  /** What `folderTree` gave for a folder. */
  below: Map<string, TreeEntry[]>;
  /** Files that are here, or on their way, before their skill is put together, by repository path. Only ones with the hash the listing names. */
  ready: Map<string, Buffer | Promise<Buffer>>;
}

async function listDir(snapshot: Snapshot, path: string, fetcher: typeof fetch): Promise<ContentEntry[]> {
  if (snapshot.whole) return (snapshot.whole.folders.get(path) ?? []).map(asContentEntry);
  const url = `${API}/repos/${snapshot.owner}/${snapshot.repo}/contents/${encodePath(path)}?ref=${snapshot.commit}`;
  const entries = asEntries(CONTENT_LISTING.parse(await (await apiGet(url, fetcher)).json()));
  for (const entry of entries) if (entry.type === "dir" && entry.sha) snapshot.trees.set(entry.path, entry.sha);
  return entries;
}

const treeUrl = (snapshot: Snapshot, sha: string) => `${API}/repos/${snapshot.owner}/${snapshot.repo}/git/trees/${sha}?recursive=1`;

const LISTED_AS = { file: "file", folder: "dir", link: "symlink", submodule: "submodule" } as const satisfies Record<TreeEntry["kind"], string>;
const asContentEntry = ({ path, sha, kind }: TreeEntry): ContentEntry => ({ type: LISTED_AS[kind], name: path.slice(path.lastIndexOf("/") + 1), path, sha });

// Pin download_urls and pasted raw URLs to https on the raw host, no port or credentials, so a tampered response cannot aim server fetches elsewhere.
function assertPinnedRawUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`refusing to download ${url} — not a valid URL`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hostname !== RAW_HOST) {
    throw new Error(`refusing to download ${url} — skill files must be https://raw.githubusercontent.com links`);
  }
}

class DownloadError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`download failed (${status})`);
    this.status = status;
  }
}

/** A broken connection or a server's own fault. Not a refusal, a timeout, or a file that is too big. */
function mayPassNextTime(error: unknown): boolean {
  if (error instanceof DownloadError) return error.status >= 500;
  const cause = error instanceof TypeError ? error.cause : undefined;
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  return typeof code === "string" && !/TIMEOUT|TIMEDOUT/.test(code);
}

async function fetchBytes(url: string, fetcher: typeof fetch): Promise<Buffer> {
  assertPinnedRawUrl(url);
  // The raw host never redirects: error rather than follow one to an arbitrary host.
  const response = await fetcher(url, DOWNLOAD);
  if (!response.ok) throw new DownloadError(response.status);
  return Buffer.from(await response.arrayBuffer());
}

export const MAX_SKILLS_PER_IMPORT = 100;
const MAX_FOLDERS_WALKED = 24;
const MAX_CHILDREN_PER_FOLDER = 100;

const passThrough = (error: unknown) => error instanceof ImportLimitError || (error instanceof Error && error.name === "TimeoutError");

/** Mirrors skills.sh's toSkillSlug: page slugs come from SKILL.md names, which can differ from folder names. */
const toSkillSlug = (name: string) =>
  name.toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");

async function skillNameFrom(snapshot: Snapshot, entries: ContentEntry[], fetcher: typeof fetch): Promise<string | undefined> {
  const skillMd = entries.find((entry) => entry.type === "file" && entry.name === "SKILL.md");
  if (!skillMd) return undefined;
  try {
    const text = (await fetchBytes(rawUrl(snapshot, skillMd.path), fetcher)).toString("utf8");
    return readSkillFrontmatter(text)?.fields.name;
  } catch (error) {
    if (passThrough(error)) throw error;
    return undefined;
  }
}

/** The skills.sh registry's discovery order: the path, skills/, .claude/skills/, .agents/skills/, then direct children. */
async function discoverSkillDirs(target: Target, snapshot: Snapshot, fetcher: ImportFetch): Promise<string[]> {
  const root = await listDir(snapshot, target.path, fetcher);
  const wanted = target.skill ? toSkillSlug(target.skill) || undefined : undefined;
  const dirMatches = (dir: string) => !!wanted && toSkillSlug(dir.split("/").at(-1)!) === wanted;
  const isWanted = async (dir: string, entries: ContentEntry[]) => {
    if (!wanted) return true;
    if (dirMatches(dir)) return true;
    const name = await skillNameFrom(snapshot, entries, fetcher);
    return !!name && toSkillSlug(name) === wanted;
  };
  if (root.some((entry) => entry.type === "file" && entry.name === "SKILL.md") && (await isWanted(target.path, root))) {
    return [target.path];
  }
  const dirs = root.filter((entry) => entry.type === "dir");
  if (dirs.length) {
    // One request in place of one for each folder. A repository too big for it is still listed folder by folder.
    snapshot.whole = await fetcher.shortcut(treeUrl(snapshot, snapshot.commit), WHOLE_LISTING, { headers: API_HEADERS }, readWholeListing) ?? undefined;
  }
  const found: string[] = [];
  const preferred = ["skills", ".claude", ".agents"];
  const rank = (name: string) => (wanted && toSkillSlug(name) === wanted ? 0 : preferred.includes(name) ? 1 : 2);
  const ordered = [...dirs].sort((a, b) => rank(a.name) - rank(b.name));
  // Each skill found takes one more request to fetch its folder, plus its parent's listing when that folder was never listed,
  // so the walk stops while those still fit.
  const reserved = () => found.reduce((sum, dir) => sum + (snapshot.trees.has(dir) ? 1 : 2), 2);
  const enough = () => found.length >= (wanted ? 1 : MAX_SKILLS_PER_IMPORT) || (found.length > 0 && fetcher.apiRequestsLeft() < reserved());
  for (const dir of ordered.slice(0, MAX_FOLDERS_WALKED)) {
    if (enough()) break;
    const base = dir.name === ".claude" || dir.name === ".agents" ? `${dir.path}/skills` : dir.path;
    let children: ContentEntry[];
    try {
      children = await listDir(snapshot, base, fetcher);
    } catch (error) {
      if (passThrough(error)) throw error;
      continue;
    }
    if (children.some((entry) => entry.type === "file" && entry.name === "SKILL.md")) {
      if (await isWanted(base, children)) found.push(base);
      continue;
    }
    const childDirs = children.filter((entry) => entry.type === "dir");
    const exact = wanted ? childDirs.find((child) => dirMatches(child.path)) : undefined;
    const candidates = exact
      ? [exact, ...childDirs.filter((child) => child !== exact).slice(0, MAX_CHILDREN_PER_FOLDER - 1)]
      : childDirs.slice(0, MAX_CHILDREN_PER_FOLDER);
    for (const child of candidates) {
      if (enough()) break;
      try {
        const inner = await listDir(snapshot, child.path, fetcher);
        if (inner.some((entry) => entry.type === "file" && entry.name === "SKILL.md") && (await isWanted(child.path, inner))) found.push(child.path);
      } catch (error) {
        if (passThrough(error)) throw error;
      }
    }
  }
  return found;
}

/** Every entry below `dir` at the snapshot's commit, in one request however deep the folder goes. */
async function folderTree(snapshot: Snapshot, dir: string, fetcher: typeof fetch): Promise<TreeEntry[]> {
  const known = snapshot.below.get(dir) ?? await readFolderTree(snapshot, dir, fetcher);
  snapshot.below.set(dir, known);
  return known;
}

async function readFolderTree(snapshot: Snapshot, dir: string, fetcher: typeof fetch): Promise<TreeEntry[]> {
  if (snapshot.whole) return entriesBelow(snapshot.whole, dir);
  if (dir && !snapshot.trees.has(dir)) await listDir(snapshot, dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "", fetcher);
  const sha = dir ? snapshot.trees.get(dir) : snapshot.commit;
  if (!sha) throw new GitHubApiError(`GitHub did not list the folder ${dir}`);
  const url = treeUrl(snapshot, sha);
  const listing = TREE.safeParse(await (await apiGet(url, fetcher)).json());
  if (!listing.success) throw new GitHubApiError(`GitHub sent an unreadable folder listing for ${url}`);
  if (listing.data.truncated) throw new ImportLimitError("That skill folder holds too many files to list — paste a smaller folder instead.");
  return treeEntries(listing.data);
}

type WantedFile = Pick<TreeEntry, "path" | "sha" | "size">;
/** By repository path; a file's own path is the one in its skill's folder. */
type WantedFiles = Map<string, WantedFile>;

/** Security: every file is the one the commit's tree names, so the recorded commit is what came in. */
async function fetchListed(snapshot: Snapshot, path: string, file: WantedFile, fetcher: typeof fetch): Promise<Buffer> {
  const content = await fetchBytes(rawUrl(snapshot, path), fetcher);
  if (gitBlobSha(content) !== file.sha) throw new Error(`${file.path} does not match commit ${snapshot.commit.slice(0, 7)} — try the import again`);
  return content;
}

/** Has the files of `dirs` come in before the skills are put together from them. The sign-in is never sent to either host. */
async function readAhead(snapshot: Snapshot, dirs: string[], fetcher: ImportFetch): Promise<void> {
  const wanted: WantedFiles = new Map(), fitting: WantedFiles = new Map();
  const asked = { downloads: 0, bytes: 0 };
  let fits = true;
  for (const dir of dirs) {
    const { take } = planSkillFolder(await folderTree(snapshot, dir, fetcher));
    asked.downloads += take.length;
    asked.bytes += take.reduce((sum, entry) => sum + entry.size, 0);
    // The listing just read has used some of the room as well.
    const room = fetcher.room();
    fits &&= !skillFolderProblem(take) && asked.downloads <= room.downloads && asked.bytes <= room.bytes;
    for (const entry of take) {
      wanted.set(inRepository(dir, entry.path), entry);
      if (fits) fitting.set(inRepository(dir, entry.path), entry);
    }
  }
  await readPack(snapshot, wanted, fetcher);
  startDownloads(snapshot, fitting, fetcher);
}

/** All `wanted` files in one download, when that beats asking for each. */
async function readPack(snapshot: Snapshot, wanted: WantedFiles, fetcher: ImportFetch): Promise<void> {
  if (!snapshot.whole) return;
  const { bytes: repositoryBytes, entries } = snapshot.whole;
  if (wanted.size < PACK_WORTH.files || repositoryBytes > Math.min(PACK_WORTH.repositoryBytes, wanted.size * PACK_WORTH.repositoryBytesPerFile)) return;
  const url = `https://${PACK_HOST}/${snapshot.owner}/${snapshot.repo}/tar.gz/${snapshot.commit}`;
  // A tar file adds a header and padding to each entry, and more for a long name.
  const limits = { bytes: repositoryBytes + (entries + 64) * 4_096, entries: entries + 64 };
  snapshot.ready = await fetcher.shortcut(url, PACK, DOWNLOAD, (chunks) => filesInPack(chunks, wanted, limits)) ?? snapshot.ready;
}

/** Downloads the `wanted` files that are not here yet from one queue, in order. A failure is reported when its skill needs the
 * file, and nothing after it is asked for. */
function startDownloads(snapshot: Snapshot, wanted: WantedFiles, fetcher: ImportFetch): void {
  // While nothing has come in GitHub may be down, and a second try would only delay saying so.
  let someCame = false;
  let failed: { error: unknown } | undefined;
  const download = async (path: string, wantedFile: WantedFile): Promise<Buffer> => {
    try {
      return await fetchListed(snapshot, path, wantedFile, fetcher.ahead);
    } catch (error) {
      if (!someCame || !mayPassNextTime(error)) throw error;
      return fetchListed(snapshot, path, wantedFile, fetcher.ahead);
    }
  };
  const jobs: Array<() => Promise<void>> = [];
  for (const [path, wantedFile] of wanted) {
    if (snapshot.ready.has(path)) continue;
    const file = new Promise<Buffer>((resolve, reject) => {
      jobs.push(async () => {
        try {
          if (failed) throw failed.error;
          resolve(await download(path, wantedFile));
          someCame = true;
        } catch (error) {
          failed ??= { error };
          reject(error);
        }
      });
    });
    file.catch(() => {});
    snapshot.ready.set(path, file);
  }
  for (let lane = 0; lane < PARALLEL_AHEAD; lane++) {
    void (async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) await job();
    })();
  }
}

const DOWNLOAD: RequestInit = { headers: { "user-agent": USER_AGENT }, redirect: "error" };
const rawUrl = (snapshot: Snapshot, path: string) => `https://${RAW_HOST}/${snapshot.owner}/${snapshot.repo}/${snapshot.commit}/${encodePath(path)}`;
const inRepository = (dir: string, path: string) => (dir ? `${dir}/${path}` : path);
const isLfsPointer = (bytes: Buffer) => bytes.length < 1024 && bytes.toString("utf8").startsWith("version https://git-lfs.github.com/spec/v1\n");

const skillFolderProblem = ([first]: ReadonlyArray<{ path: string; size: number }>) =>
  first?.path !== "SKILL.md" ? "missing" : first.size > SKILL_FILE_MAX_BYTES ? "too long" : null;

async function fetchSkillFolder(target: Target, snapshot: Snapshot, dir: string, fetcher: ImportFetch): Promise<FetchedSkill> {
  const entries = await folderTree(snapshot, dir, fetcher);
  const { take, skipped } = planSkillFolder(entries);
  const problem = skillFolderProblem(take);
  if (problem === "missing") throw new Error(`no SKILL.md in ${dir || "the repository root"}`);
  if (problem === "too long") throw new Error(`SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024}KB`);
  const files: FetchedSkill["files"] = [];
  for (let i = 0; i < take.length; i += PARALLEL_DOWNLOADS) {
    const batch = await Promise.all(take.slice(i, i + PARALLEL_DOWNLOADS).map(async (entry) => {
      const path = inRepository(dir, entry.path);
      const ready = await snapshot.ready.get(path);
      if (ready) fetcher.countReady(ready.length);
      const content = ready ?? await fetchListed(snapshot, path, entry, fetcher);
      return { path: entry.path, content, executable: Boolean(entry.executable) };
    }));
    for (const file of batch) {
      if (file.path !== "SKILL.md" && isLfsPointer(file.content)) skipped.push({ path: file.path, reason: "lfs" });
      else files.push(file);
    }
  }
  const ref = target.ref ? `@${target.ref}` : "";
  return {
    source: `github.com/${snapshot.owner}/${snapshot.repo}${ref}/${dir}`.replace(/\/$/, ""),
    github: { owner: snapshot.owner, repo: snapshot.repo, ref: target.ref ?? "HEAD", commit: snapshot.commit, path: dir },
    files,
    skipped,
  };
}

async function fetchSkills(target: Target, fetcher: ImportFetch): Promise<FetchedSkill[]> {
  const commit = await resolveCommit(target.owner, target.repo, target.ref ?? "HEAD", fetcher);
  const snapshot: Snapshot = { owner: target.owner, repo: target.repo, commit, trees: new Map(), below: new Map(), ready: new Map() };
  const dirs = await discoverSkillDirs(target, snapshot, fetcher);
  if (!dirs.length) {
    throw new Error(target.skill
      ? `no skill named "${target.skill}" found there — check the exact name on the skills.sh page`
      : "no SKILL.md found there — paste a skill folder or a repo with a skills/ directory");
  }
  // Without the whole listing each folder costs a request of its own, so it is asked for only when its turn comes.
  if (snapshot.whole) await readAhead(snapshot, dirs, fetcher);
  const skills: FetchedSkill[] = [];
  for (const dir of dirs) {
    try {
      if (!snapshot.whole) await readAhead(snapshot, [dir], fetcher);
      skills.push(await fetchSkillFolder(target, snapshot, dir, fetcher));
    } catch (error) {
      if (error instanceof ImportBudgetError && skills.length) break;
      throw error;
    }
  }
  return skills;
}

export async function fetchSkillFromSource(
  input: string,
  fetcher: typeof fetch = fetch,
  cancel?: AbortSignal,
  authorization?: () => Promise<SkillImportSignIn>,
): Promise<{ skills: FetchedSkill[] } | { error: string }> {
  const parsed = parseSkillSource(input);
  if ("error" in parsed) return parsed;
  const bounded = boundedImportFetch(fetcher, cancel, authorization);
  try {
    return { skills: await fetchSkills(parsed, bounded) };
  } catch (error) {
    if (parsed.rawUrl && error instanceof GitHubApiError) {
      try {
        const content = await fetchBytes(parsed.rawUrl, bounded);
        return { skills: [{ source: parsed.rawUrl, files: [{ path: "SKILL.md", content, executable: false }], skipped: [{ path: "", reason: "unlisted" }] }] };
      } catch {}
    }
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    bounded.end();
  }
}

/** The commit a GitHub skill's link names now: newer than `origin.commit` means an update is available. */
export async function latestSkillCommit(
  origin: GitHubSkillOrigin,
  fetcher: typeof fetch = fetch,
  authorization?: () => Promise<SkillImportSignIn>,
): Promise<string | { error: string }> {
  try {
    return await resolveCommit(origin.owner, origin.repo, origin.ref, boundedImportFetch(fetcher, undefined, authorization));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The link that imports the same folder again, at whatever commit its ref names by then. */
export const githubSkillLink = (origin: GitHubSkillOrigin): string =>
  `https://github.com/${origin.owner}/${origin.repo}/tree/${encodeURIComponent(origin.ref)}${origin.path ? `/${encodePath(origin.path)}` : ""}`;
