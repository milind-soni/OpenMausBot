// The desktop's calls to My Cloud's /api/sync for Files, with the Cloud sign-in the app window already holds (main passes
// session.defaultSession.fetch). Uploads go in resumable parts; downloads resume a partial file.
import { createHash } from "node:crypto";
import { closeSync, createWriteStream, openSync, readSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BACKGROUND_HEADERS, CloudAsleepError, asleepAnswer } from "./cloud-power.mjs";
import { CHUNK_BYTES, MIN_CHUNK_BYTES, TOGETHER_FILES, listHash } from "./cloud-sync-rules.mjs";

// Slowest connection a transfer is given time for, in bytes per millisecond (32 KB/s).
const SLOWEST = 32;
/** Longest first line of an answer with files together: true or false for each. */
const TOGETHER_LINE = 10 * TOGETHER_FILES;
const tooSlow = () => new Error("The connection to My Cloud is too slow for this file right now; it will carry on next time.");

function readPart(fd, position, length) {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const count = readSync(fd, buffer, filled, length - filled, position + filled);
    if (count === 0) throw new Error("The file changed while it was being sent.");
    filled += count;
  }
  return buffer;
}

function readWhole(file, size) {
  const fd = openSync(file, "r");
  try { return readPart(fd, 0, size); } finally { closeSync(fd); }
}

export class SyncAuthError extends Error {}
export class SyncHttpError extends Error {
  constructor(status, body) {
    super(body?.error ?? `My Cloud answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** `power`: My Cloud's power gate (cloud-power.mjs); while it says asleep no call is made. */
export function createSyncClient({ origin, fetch: fetchImpl, power = null, chunkBytes = CHUNK_BYTES, minChunkBytes = MIN_CHUNK_BYTES }) {
  let chunk = chunkBytes;
  /** Bytes My Cloud last said it has free for small files sent together; 0 when it can't take them that way. */
  let room = 0;
  /** Whether My Cloud gives small files together, as far as this pass knows. */
  let fetching = false;
  const call = async (method, path, { body, raw, headers = {}, signal, timeoutMs = 60_000 } = {}) => {
    if (power?.asleep()) throw new CloudAsleepError();
    const response = await fetchImpl(`${origin}${path}`, {
      method, credentials: "include", redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { origin, ...BACKGROUND_HEADERS, ...(body !== undefined ? { "content-type": "application/json" } : raw ? { "content-type": "application/octet-stream" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
    });
    if (asleepAnswer(response)) {
      await response.body?.cancel().catch(() => {});
      power?.hold();
      throw new CloudAsleepError();
    }
    if (response.status === 401 || response.status === 403) throw new SyncAuthError("Sign in to My Cloud again.");
    return response;
  };
  const json = async (method, path, options) => {
    const response = await call(method, path, options);
    if (response.status === 204) return null;
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) throw new SyncHttpError(response.status, body);
    return body;
  };
  const id = (value) => encodeURIComponent(value);
  const answered = (status, body) => {
    if (status === 200) return { ok: true };
    if (status === 507) return { full: true, neededBytes: body?.neededBytes, freeBytes: body?.freeBytes };
    if (status === 409 && body && "current" in body) return { conflict: true, current: body.current };
    return { error: new SyncHttpError(status, body) };
  };
  return {
    async summary() {
      const summary = await json("GET", "/api/sync");
      room = summary?.together === true ? Math.max(0, summary.disk.freeBytes - summary.disk.reserveBytes) : 0;
      fetching = summary?.fetchTogether === true;
      return summary;
    },
    roomTogether: () => room,
    fetchesTogether: () => fetching,
    register: (input) => json("POST", "/api/sync/folders", { body: input }).then((result) => result.folder),
    unregister: (folderId, keepCloudCopy) => json("DELETE", `/api/sync/folders/${id(folderId)}?keepCloudCopy=${keepCloudCopy ? 1 : 0}`),
    /** `recorded`: the files this computer knows both sides held. A Cloud that holds exactly those now says only so, and
     * they come back without the size it gives of a file to download: none of them is one. */
    async files(folderId, recorded = new Map()) {
      const mine = [...recorded].map(([path, { sha256 }]) => ({ path, sha256 }));
      const answer = await json("GET", `/api/sync/folders/${id(folderId)}/files${mine.length ? `?same=${listHash(mine)}` : ""}`);
      return answer.same === true && mine.length ? mine : answer.files;
    },
    changes: (cursor, waitMs, signal) => json("GET", `/api/sync/changes?cursor=${cursor}&waitMs=${waitMs}`, { signal, timeoutMs: waitMs + 15_000 }),
    ops: (folderId, ops) => json("POST", `/api/sync/folders/${id(folderId)}/ops`, { body: { ops } }).then((result) => result.results),
    trash: () => json("GET", "/api/sync/trash").then((result) => result.entries),
    restore: (entryId) => json("POST", "/api/sync/trash/restore", { body: { entryId } }),
    bots: () => json("GET", "/api/bots?messages=0").then((result) => ({ bots: result?.bots ?? [], groups: result?.groups ?? [] })),
    // Lent folders (electron/lent-folders.mjs): what this computer lends, a copy in step, and bots' changes waiting for it.
    lent: (report) => json("POST", "/api/sync/lent", { body: report }),
    synced: (folderId) => json("POST", `/api/sync/folders/${id(folderId)}/synced`, { body: {} }),
    staged: (folderId) => json("GET", `/api/sync/folders/${id(folderId)}/staged`).then((result) => result?.staged ?? []),
    stagedDone: (folderId, changeId, sha256) => json("POST", `/api/sync/folders/${id(folderId)}/staged/${id(changeId)}`, { body: { sha256 } }),
    async stagedFile(folderId, changeId, temporary) {
      const response = await call("GET", `/api/sync/folders/${id(folderId)}/staged/${id(changeId)}`);
      if (!response.ok) throw new SyncHttpError(response.status, await response.json().catch(() => null));
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: "w", mode: 0o600 }));
      return { sha256: response.headers.get("x-omb-sha256") };
    },
    async upload({ folderId, path, file, size, sha256, baseSha256 }) {
      let begun;
      try {
        begun = await json("POST", `/api/sync/folders/${id(folderId)}/uploads`, { body: { path, size, sha256, baseSha256 } });
      } catch (error) {
        const answer = answered(error.status, error.body);
        if (answer.full) return answer;
        throw error;
      }
      let received = begun.received;
      const fd = openSync(file, "r");
      try {
        while (received < size) {
          const length = Math.min(chunk, size - received);
          const buffer = readPart(fd, received, length);
          let response;
          try {
            response = await call("PUT", `/api/sync/uploads/${begun.uploadId}?offset=${received}`, { raw: buffer, timeoutMs: 30_000 + Math.ceil(length / SLOWEST) });
          } catch (error) {
            // A part that timed out goes again smaller; at the smallest it is this file's failure, not the whole pass's.
            if (error?.name !== "TimeoutError") throw error;
            if (chunk <= minChunkBytes) throw tooSlow();
            chunk = Math.max(minChunkBytes, Math.floor(chunk / 2));
            continue;
          }
          if (response.status === 413 && chunk > minChunkBytes) { chunk = Math.max(minChunkBytes, Math.floor(chunk / 2)); continue; }
          const body = await response.json().catch(() => null);
          if (response.status === 409 && Number.isSafeInteger(body?.received)) { received = body.received; continue; }
          if (!response.ok) throw new SyncHttpError(response.status, body);
          received = body.received;
        }
      } finally { closeSync(fd); }
      try {
        await json("POST", `/api/sync/uploads/${begun.uploadId}/commit`);
        return { ok: true };
      } catch (error) {
        const answer = answered(error.status, error.body);
        if (answer.conflict) return answer;
        throw error;
      }
    },
    /** Small files in one request: what `upload` would answer for each (`error`: what it would throw), or null for one to send with `upload`. */
    async uploadTogether(folderId, uploads) {
      const answers = uploads.map(() => null);
      const sent = [];
      if (room > 0) uploads.forEach(({ file, size }, index) => {
        try { sent.push({ index, content: readWhole(file, size) }); } catch {}
      });
      if (!sent.length) return answers;
      const files = sent.map(({ index }) => { const { path, size, sha256, baseSha256 } = uploads[index]; return { path, size, sha256, baseSha256 }; });
      const raw = Buffer.concat([Buffer.from(`${JSON.stringify(files)}\n`), ...sent.map(({ content }) => content)]);
      const reply = await json("POST", `/api/sync/folders/${id(folderId)}/together`, { raw, timeoutMs: 30_000 + Math.ceil(raw.length / SLOWEST) }).catch((error) => {
        room = 0;
        if (error instanceof SyncHttpError || error instanceof SyncAuthError || error?.name === "TimeoutError") return null;
        throw error;
      });
      if (!Array.isArray(reply?.results)) { room = 0; return answers; }
      sent.forEach(({ index }, position) => {
        const result = reply.results[position];
        if (result) answers[index] = answered(result.status, result.body);
      });
      room = answers.some((answer) => answer?.full) ? 0 : Math.max(0, room - raw.length);
      return answers;
    },
    /** Small files in one request, each given as soon as it has arrived whole and is what was asked for, so a connection
     * lost on the way costs only what had not arrived. A file not given, for whatever reason, is one for `download`. */
    async *downloadTogether(folderId, files) {
      if (!fetching) return;
      const bytes = files.reduce((sum, { size }) => sum + size, 0);
      let response = null;
      try {
        response = await call("POST", `/api/sync/folders/${id(folderId)}/fetch-together`, { body: { files: files.map(({ path, sha256 }) => ({ path, sha256 })) }, timeoutMs: 60_000 + Math.ceil(bytes / SLOWEST) });
        if (!response.ok) throw new SyncHttpError(response.status, null);
        let arrived = Buffer.alloc(0), here = null, next = 0;
        for await (const chunk of response.body) {
          arrived = Buffer.concat([arrived, chunk]);
          if (!here) {
            const end = arrived.indexOf("\n");
            if (end > TOGETHER_LINE || (end < 0 && arrived.length > TOGETHER_LINE)) throw new Error("not an answer with files");
            if (end < 0) continue;
            here = JSON.parse(arrived.toString("utf8", 0, end));
            if (!Array.isArray(here) || here.length !== files.length || here.some((there) => typeof there !== "boolean")) throw new Error("not an answer with files");
            arrived = arrived.subarray(end + 1);
          }
          for (; next < files.length; next++) {
            if (here[next] !== true) continue;
            const file = files[next];
            if (arrived.length < file.size) break;
            const content = arrived.subarray(0, file.size);
            if (createHash("sha256").update(content).digest("hex") !== file.sha256) throw new Error("not the file asked for");
            arrived = arrived.subarray(file.size);
            yield { file, content };
          }
          if (next === files.length && arrived.length) throw new Error("more than was asked for");
        }
        if (!here || next < files.length) throw new Error("the answer ended early");
      } catch (error) {
        if (error instanceof CloudAsleepError) throw error;
        fetching = false;
        await response?.body?.cancel().catch(() => {});
      }
    },
    /** What arrived stays in `temporary`, so a download that timed out carries on from there next time. */
    async download(folderId, path, temporary, size = 0) {
      const have = statSync(temporary, { throwIfNoEntry: false })?.size ?? 0;
      try {
        const response = await call("GET", `/api/sync/folders/${id(folderId)}/file?path=${encodeURIComponent(path)}`, { headers: have ? { range: `bytes=${have}-` } : {}, timeoutMs: 60_000 + Math.ceil(Math.max(0, size - have) / SLOWEST) });
        if (!response.ok) throw new SyncHttpError(response.status, await response.json().catch(() => null));
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: response.status === 206 ? "a" : "w", mode: 0o600 }));
        return { sha256: response.headers.get("x-omb-sha256") };
      } catch (error) {
        if (error?.name === "TimeoutError") throw tooSlow();
        throw error;
      }
    },
  };
}
