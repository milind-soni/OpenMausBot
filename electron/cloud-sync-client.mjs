// The desktop's calls to My Cloud's /api/sync for Files, with the Cloud sign-in the app window already holds (main passes
// session.defaultSession.fetch). Uploads go in resumable parts; downloads resume a partial file.
import { closeSync, createWriteStream, openSync, readSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BACKGROUND_HEADERS, CloudAsleepError, asleepAnswer } from "./cloud-power.mjs";
import { CHUNK_BYTES, MIN_CHUNK_BYTES } from "./cloud-sync-rules.mjs";

// Slowest connection a transfer is given time for, in bytes per millisecond (32 KB/s).
const SLOWEST = 32;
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

// Room for a request's own time limit and its retries, on top of the time a file's content takes.
const LANDS_WITHIN_MS = 5 * 60_000;
// A file's modified time can be a clock tick (4 ms on Linux, 16 ms on Windows) behind the time it was written.
const CLOCK_TICK_MS = 100;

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
  /** How far My Cloud's clock is ahead of this computer's, by the Date of its last answer; null before one. */
  let ahead = null;
  let chunk = chunkBytes;
  /** Bytes My Cloud last said it has free for small files sent together; 0 when it can't take them that way. */
  let room = 0;
  const call = async (method, path, { body, raw, headers = {}, signal, timeoutMs = 60_000 } = {}) => {
    if (power?.asleep()) throw new CloudAsleepError();
    const response = await fetchImpl(`${origin}${path}`, {
      method, credentials: "include", redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { origin, ...BACKGROUND_HEADERS, ...(body !== undefined ? { "content-type": "application/json" } : raw ? { "content-type": "application/octet-stream" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
    });
    const date = Date.parse(response.headers.get("date") ?? "");
    if (Number.isFinite(date)) ahead = date - Date.now();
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
      return summary;
    },
    /** From when until when, by My Cloud's clock, a file sent now can be written there; null before My Cloud said its time.
     * Date has whole seconds, so the time worked out from it is never later than now. */
    sendingWindow(size) {
      if (ahead === null) return null;
      const now = Date.now() + ahead;
      return { since: now - CLOCK_TICK_MS, until: now + LANDS_WITHIN_MS + size / SLOWEST };
    },
    roomTogether: () => room,
    register: (input) => json("POST", "/api/sync/folders", { body: input }).then((result) => result.folder),
    unregister: (folderId, keepCloudCopy) => json("DELETE", `/api/sync/folders/${id(folderId)}?keepCloudCopy=${keepCloudCopy ? 1 : 0}`),
    files: (folderId) => json("GET", `/api/sync/folders/${id(folderId)}/files`).then((result) => result.files),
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
    /** `sending` is called once My Cloud has taken the file on, before anything that can make it land. */
    async upload({ folderId, path, file, size, sha256, baseSha256, sending = () => {} }) {
      let begun;
      try {
        begun = await json("POST", `/api/sync/folders/${id(folderId)}/uploads`, { body: { path, size, sha256, baseSha256 } });
      } catch (error) {
        const answer = answered(error.status, error.body);
        if (answer.full) return answer;
        throw error;
      }
      sending();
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
