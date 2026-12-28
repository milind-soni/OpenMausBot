// Coming home when My Cloud ends. While the Admin still holds it, the Admin starts it for its owner's export only (it
// boots frozen: server/move-freeze.ts); this computer takes My Cloud's own backup, and restores it with its own upload
// and restore, which keep this computer's credentials and make a safety copy first. A restore leaves automations off, so
// what was on at My Cloud is read first, for one-home.mjs to switch on here after. The same, from a My Cloud that goes on
// (`exportGrant` then gives an owner's code for it), brings this computer's bots home when the person keeps them here.
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const STARTING_MS = 15_000;
const NOT_HELD_MS = 5 * 60_000;
const BUSY_MS = 5_000;
/** How often My Cloud is asked whether its backup is ready, and how long it may go unanswered meanwhile (no network, a
 * lid closed, its proxy answering 5xx) before this try gives up. */
export const POLL_MS = 5_000;
export const UNANSWERED_MS = 10 * 60_000;
/** A My Cloud too busy to back itself up now (a turn, a routine, another backup) is asked again this soon. */
export const CLOUD_BUSY_MS = 5 * 60_000;
/** A backup staged here is taken again after this long: this computer's server keeps a staged backup for an hour. */
export const STAGED_MS = 45 * 60_000;
/** A copy of My Cloud kept this recently is kept again rather than taken anew (keep off and on again). */
export const KEPT_COPY_MS = 24 * 60 * 60_000;
/** Room left on the disk after a copy of My Cloud is saved, besides the copy itself. */
export const ROOM_LEFT_BYTES = 2 * 1024 ** 3;
/** The longest My Cloud's backup may take to make, past My Cloud's own cap on it (server/workspace-backup-http.ts). */
export const EXPORT_MAX_MS = 7 * 60 * 60_000;
/** A download that brings nothing for this long has stopped; one that goes on is never cut short. */
export const STALLED_MS = 2 * 60_000;
/** How long after a download was cut the rest of it is asked for. */
export const RESUME_WAIT_MS = 5_000;
/** How often this computer's server is asked again to take the backup while another is being uploaded to it (an import
 * in Settings), and for how long: the backup already downloaded is not thrown away and taken again for that. */
export const UPLOAD_BUSY_MS = 30_000;
export const UPLOAD_BUSY_MAX_MS = 60 * 60_000;
/** What this computer's server says while it does (server/workspace-backup-http.ts). */
const UPLOADING = /^Another backup is being uploaded here/u;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 300) : null);
/** What My Cloud says when it can't back itself up now but can soon (server/workspace-backup-maintenance.ts,
 * workspace-backup-http.ts): nothing was made, nothing is held. */
const BUSY = /^(?:Wait for bot turns|The workspace is still finishing background work|Another backup operation is in progress|A workspace backup is in progress)/u;
const busy = (message) => Object.assign(new Error(message), { busy: true });
/** `a` is a newer version than `b`, as a restore compares them (server/workspace-backup.ts); false when either is unknown. */
/** `Content-Range: bytes start-end/size`, as My Cloud answers a range; null for anything else. */
export function rangeOf(header) {
  const said = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(typeof header === "string" ? header.trim() : "");
  if (!said) return null;
  const [start, end, size] = said.slice(1).map(Number);
  return [start, end, size].every(Number.isSafeInteger) && start <= end && end === size - 1 ? { start, size } : null;
}

export function newer(a, b) {
  const [x, y] = [a, b].map((version) => /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(typeof version === "string" ? version : "")?.slice(1).map(Number));
  if (!x || !y) return false;
  for (let at = 0; at < 3; at++) if (x[at] !== y[at]) return x[at] > y[at];
  return false;
}

/**
 * @param {{
 *   exportGrant(): Promise<{ starting: true } | { notHeld: true } | { deleted: true } | { grant: { origin: string, code: string, expiresAt: number } }>,
 *   open(grant: { origin: string, code: string, expiresAt: number }): Promise<{ call(method: string, route: string, body?: unknown, options?: { timeoutMs?: number }): Promise<{ ok: boolean, status: number, body: any }>,
 *     fetch(route: string, init?: RequestInit & { timeoutMs?: number }): Promise<Response>, close(): Promise<void> }>,
 *   local: { json(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }>, upload(file: string, bytes: number): Promise<{ ok: boolean, status: number, body: any }> },
 *   tempRoot: string,
 *   wait?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   stalledMs?: number,
 *   keepDir?: string,
 * }} deps `wait` and `now`: the clock the export's polls go by. `stalledMs`: STALLED_MS unless given. `keepDir`: where
 * `keep` puts the copies of My Cloud it keeps.
 */
export function createHomeAgain({ exportGrant, open, local, tempRoot, keepDir = tempRoot, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, stalledMs = STALLED_MS }) {
  /** My Cloud's backup, taken and staged here, kept while this computer is too busy to restore it. */
  let staged = null;
  /** Paused My Cloud exports retained with their owning session across busy refusals so the next try resumes the same job. */
  const pending = { take: null, keep: null };
  let closed = false;

  async function dropPending(slot) {
    const entry = pending[slot];
    if (!entry) return;
    pending[slot] = null;
    clearTimeout(entry.timer);
    await entry.session.close().catch(() => {});
  }

  async function savePending(slot, { origin, session, job, password, at = now() }) {
    await dropPending(slot);
    if (closed) return false;
    const remaining = Math.max(0, EXPORT_MAX_MS - (now() - at));
    if (remaining === 0) {
      await session.close().catch(() => {});
      return false;
    }
    const entry = {
      origin,
      session,
      job,
      password,
      at,
      timer: setTimeout(() => { if (pending[slot] === entry) void dropPending(slot); }, remaining),
    };
    entry.timer?.unref?.();
    pending[slot] = entry;
    return true;
  }

  async function adoptPending(slot, origin) {
    const entry = pending[slot];
    if (!entry) return null;
    if (entry.origin !== origin || now() - entry.at >= EXPORT_MAX_MS) {
      await dropPending(slot);
      return null;
    }
    pending[slot] = null;
    clearTimeout(entry.timer);
    return entry;
  }

  /** My Cloud's backup, made as Settings makes it: a job that goes on there by itself, asked after until it is ready. A
   * Cloud from before export jobs makes it while it is asked, for as long as that takes. Its download id. */
  async function exported(session, password, { existingJob = null, reopen, onBusyPaused } = {}) {
    let activeSession = session;
    let activePassword = password;
    let job = existingJob ?? `/api/workspace-backup/export-jobs/${randomUUID()}`;
    let body = { password: activePassword, clientState: {} };
    const until = now() + EXPORT_MAX_MS;
    // Until My Cloud has answered the start, it is asked again with the same job: a second ask finds the first one.
    let started = Boolean(existingJob), reusing = Boolean(existingJob), lostSince = null, lost = null, resumeLostSince = null;
    const restartFresh = async (needNewSession) => {
      if (needNewSession && reopen) {
        const fresh = await reopen(activeSession);
        activeSession = fresh.session;
        activePassword = fresh.password;
        body = { password: activePassword, clientState: {} };
      }
      job = `/api/workspace-backup/export-jobs/${randomUUID()}`;
      started = false;
      reusing = false;
      resumeLostSince = null;
    };
    for (;;) {
      let state = null;
      try { state = await activeSession.call(started ? "GET" : "POST", job, started ? undefined : body); } catch (error) { lost = error; }
      if (state && state.status < 500) {
        lostSince = null;
        if (reusing && (state.status === 401 || state.status === 403) && reopen) {
          await restartFresh(true);
          continue;
        }
        if (reusing && (state.status === 404 || state.body?.state === "cancelled" || state.body?.state === "failed")) {
          await restartFresh(false);
          continue;
        }
        if (!started && state.status === 404) {
          const made = await activeSession.call("POST", "/api/workspace-backup/export", body, { timeoutMs: EXPORT_MAX_MS });
          if (made.status === 409 && BUSY.test(made.body?.error ?? "")) throw busy(made.body.error);
          if (!made.ok || typeof made.body?.id !== "string") throw new Error(sentence(made.body?.error) ?? "My Cloud could not make its backup.");
          return made.body.id;
        }
        const said = sentence(state.body?.error);
        if (said && BUSY.test(said) && (state.status === 409 || state.body?.state === "failed")) throw busy(said);
        if (!state.ok) throw new Error(said ?? "My Cloud could not make its backup.");
        started = true;
        reusing = false;
        if (state.body?.state === "ready" && typeof state.body.id === "string") return state.body.id;
        if (state.body?.state === "paused" || state.body?.state === "paused_needs_key") {
          const shouldAutoResume = state.body.pauseReason !== "user" && (state.body.state === "paused_needs_key" || state.body.pauseReason === "interrupted");
          if (shouldAutoResume) {
            let resumed = null;
            try { resumed = await activeSession.call("POST", `${job}/resume`, { password: activePassword, automatic: true }); } catch (error) { lost = error; }
            if (resumed && resumed.status < 500) {
              resumeLostSince = null;
              if (resumed.status === 409 && (resumed.body?.code === "user-paused" || resumed.body?.pauseReason === "user")) {
                // The user paused this job between GET and POST /resume; keep polling without overriding their pause.
              } else {
                const resumeSaid = sentence(resumed.body?.error);
                if (resumeSaid && BUSY.test(resumeSaid) && (resumed.status === 409 || resumed.body?.state === "failed")) {
                  await onBusyPaused?.(job);
                  throw busy(resumeSaid);
                }
                if (!resumed.ok) throw new Error(resumeSaid ?? "My Cloud could not resume its backup.");
                if (resumed.body?.state === "ready" && typeof resumed.body.id === "string") return resumed.body.id;
              }
            } else {
              resumeLostSince ??= now();
              if (resumed) lost = new Error(sentence(resumed.body?.error) ?? `My Cloud answered ${resumed.status}.`);
              if (now() - resumeLostSince >= UNANSWERED_MS) throw lost;
            }
          } else {
            resumeLostSince = null;
          }
        } else if (state.body?.state === "failed") {
          throw new Error(said ?? "My Cloud could not make its backup.");
        } else if (state.body?.state !== "running") {
          throw new Error("My Cloud could not make its backup.");
        } else {
          resumeLostSince = null;
        }
      } else {
        lostSince ??= now();
        if (state) lost = new Error(sentence(state.body?.error) ?? `My Cloud answered ${state.status}.`);
        if (now() - lostSince >= UNANSWERED_MS) throw lost;
      }
      if (now() >= until) throw new Error("My Cloud's backup took too long to make.");
      await wait(POLL_MS);
    }
  }

  /** The backup, saved to `file`: however long it takes, as long as it keeps coming. A download cut on the way goes on
   * from where it stopped when My Cloud sends ranges (one from before them is given up, and taken again whole). What is
   * added is the rest of the same file from the byte asked for, by My Cloud's own word (`Content-Range`), and the file
   * saved is as long as My Cloud said the backup is: anything else is given up, never kept. My Cloud sends no hash of
   * the file; the backup's own check is made when it is opened. */
  async function save(session, id, file, room = async () => {}) {
    const wrong = () => Object.assign(new Error("My Cloud's backup could not be downloaded."), { final: true });
    let written = 0, ranges = false, validator = null, stuckSince = null, size = null;
    for (;;) {
      const stalled = new AbortController(), from = written;
      let timer;
      const watch = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(new Error("My Cloud's backup stopped downloading.")), stalledMs); };
      watch();
      try {
        const download = await session.fetch(`/api/workspace-backup/download/${id}`, { timeoutMs: EXPORT_MAX_MS, signal: stalled.signal,
          ...(from ? { headers: { range: `bytes=${from}-`, ...(validator ? { "if-range": validator } : {}) } } : {}) });
        // Anything but the rest of the same file (the whole file again, a refusal) can't be added to what is saved.
        const range = from ? rangeOf(download.headers?.get?.("content-range")) : null;
        if (!download.ok || !download.body || (from && (download.status !== 206 || !range || range.start !== from || (size !== null && range.size !== size)))) {
          await download.body?.cancel().catch(() => {});
          throw wrong();
        }
        if (!from) {
          // The file's length, where that is what the header counts (not a body something on the way packed).
          const length = Number(download.headers?.get?.("content-length")), packed = download.headers?.get?.("content-encoding");
          size = download.status === 200 && (!packed || packed === "identity") && Number.isSafeInteger(length) && length > 0 ? length : null;
          await room(Number(download.headers?.get?.("content-length")) || 0);
          await mkdir(tempRoot, { recursive: true, mode: 0o700 });
          ranges = download.headers?.get?.("accept-ranges") === "bytes";
          validator = download.headers?.get?.("etag") ?? null;
        }
        const kept = new Transform({ transform(chunk, _encoding, done) { watch(); done(null, chunk); } });
        await pipeline(Readable.fromWeb(download.body), kept, createWriteStream(file, { flags: from ? "a" : "wx", mode: 0o600 }));
        // Whole by My Cloud's count (one from before it said a length is taken as it came).
        const total = size ?? range?.size ?? null, saved = total === null ? null : (await stat(file)).size;
        if (saved !== null && saved > total) throw wrong();
        // An answer that ended early without saying so: the rest is asked for, as after a cut.
        if (saved !== null && saved < total) throw new Error("My Cloud's backup stopped downloading.");
        return;
      } catch (error) {
        clearTimeout(timer);
        // What reached the file, not what was read: the rest is asked for from there.
        written = ranges ? await stat(file).then((info) => info.size, () => 0) : 0;
        if (!written || error?.final) throw error;
        // As long without a byte more as an export's polls may go unanswered (no network, a lid closed), then given up.
        if (written > from) stuckSince = null;
        else if (now() - (stuckSince ??= now()) >= UNANSWERED_MS) throw error;
        await wait(RESUME_WAIT_MS);
      } finally { clearTimeout(timer); }
    }
  }

  async function take(grant) {
    // The version of this computer's server, which opens and restores the backup and refuses one from a newer version.
    const here = await local.json("GET", "/.well-known/openmausbot/environment");
    const version = here.ok ? here.body?.version : null;
    const adopted = await adoptPending("take", grant.origin);
    let session = adopted ? adopted.session : await open(grant);
    let password = adopted ? adopted.password : randomBytes(24).toString("base64url");
    let existingJob = adopted ? adopted.job : null;
    let startedAt = adopted ? adopted.at : now();
    let retained = false;
    const reopen = async (stale) => {
      await stale.close().catch(() => {});
      session = await open(grant);
      password = randomBytes(24).toString("base64url");
      existingJob = null;
      startedAt = now();
      return { session, password };
    };
    const file = join(tempRoot, `${randomBytes(8).toString("hex")}.ombbackup`);
    try {
      let manifest = await session.call("GET", "/api/cloud-send/manifest");
      if (existingJob && (manifest.status === 401 || manifest.status === 403)) {
        await reopen(session);
        manifest = await session.call("GET", "/api/cloud-send/manifest");
      }
      if (BUSY.test(manifest.body?.error ?? "")) {
        if (existingJob) {
          retained = await savePending("take", { origin: grant.origin, session, job: existingJob, password, at: startedAt });
        }
        throw busy(manifest.body.error);
      }
      // Without My Cloud's automations, none of them would stop there while this computer's came on: no backup either.
      if (!manifest.ok || !record(manifest.body)) throw new Error(sentence(manifest.body?.error) ?? "My Cloud did not say which automations it runs.");
      // A backup from a newer server can't be restored here: it is not made until this computer's has updated.
      if (newer(manifest.body.appVersion, version)) throw new Error(`My Cloud runs a newer OpenMausBot (${manifest.body.appVersion}): this computer's bots come home once this app has updated.`);
      const switches = Object.fromEntries((Array.isArray(manifest.body.automations) ? manifest.body.automations : [])
        .filter((entry) => record(entry) && typeof entry.key === "string").map((entry) => [entry.key, entry.on === true]));
      const exportId = await exported(session, password, {
        existingJob,
        reopen,
        onBusyPaused: async (job) => {
          retained = await savePending("take", { origin: grant.origin, session, job, password, at: startedAt });
        },
      });
      await save(session, exportId, file);
      const bytes = (await stat(file)).size;
      let uploaded;
      for (const until = now() + UPLOAD_BUSY_MAX_MS; ;) {
        uploaded = await local.upload(file, bytes);
        if (uploaded.status !== 409 || !UPLOADING.test(uploaded.body?.error ?? "") || now() >= until) break;
        await wait(UPLOAD_BUSY_MS);
      }
      if (!uploaded.ok || typeof uploaded.body?.id !== "string") throw new Error(sentence(uploaded.body?.error) ?? "This computer could not take My Cloud's backup.");
      const preview = await local.json("POST", "/api/workspace-backup/preview", { id: uploaded.body.id, password });
      if (!preview.ok || typeof preview.body?.id !== "string") {
        // Not opened: this computer's server keeps nothing of it, and the next try is not told to wait for this one.
        await local.json("DELETE", `/api/workspace-backup/uploads/${uploaded.body.id}`).catch(() => {});
        throw new Error(sentence(preview.body?.error) ?? "This computer could not open My Cloud's backup.");
      }
      return { id: preview.body.id, switches };
    } finally {
      if (!retained) await session.close().catch(() => {});
      await rm(file, { force: true }).catch(() => {});
    }
  }

  /** My Cloud's backup, taken and staged here unless it already is; `switches`: what was on there when it was taken. */
  async function stage() {
    if (staged && now() - staged.at >= STAGED_MS) staged = null;
    if (!staged) {
      const asked = await exportGrant();
      if ("starting" in asked) return { later: STARTING_MS };
      if ("notHeld" in asked) { await dropPending("take"); return { later: NOT_HELD_MS }; }
      if ("deleted" in asked) { await dropPending("take"); return { deleted: true }; }
      try { staged = { ...await take(asked.grant), at: now() }; }
      catch (error) { if (error?.busy) return { later: CLOUD_BUSY_MS }; throw error; }
    }
    return { staged: true, switches: { ...staged.switches } };
  }

  /** My Cloud's backup, kept as a file in `keepDir` with its password beside it, for the person to import in Settings
   * whenever they like; nothing here opens or restores it. `kept`: the backup's file. */
  async function keep(origin) {
    let host = "";
    try { host = new URL(origin).hostname.replace(/[^\w.-]/gu, ""); } catch {}
    const named = `My Cloud ${host ? `${host} ` : ""}`;
    await mkdir(keepDir, { recursive: true, mode: 0o700 });
    const names = await readdir(keepDir).catch(() => []);
    // A download cut short (a quit, a crash) left its part: never kept, never read.
    for (const name of names.filter((entry) => entry.endsWith(".part"))) await rm(join(keepDir, name), { force: true }).catch(() => {});
    // A copy of this Cloud kept lately, with its password, is the copy.
    for (const name of names.filter((entry) => entry.startsWith(named) && entry.endsWith(".ombbackup")).sort().reverse()) {
      const file = join(keepDir, name), at = await stat(file).then((info) => info.mtimeMs, () => -Infinity);
      const password = await stat(join(keepDir, `${name.slice(0, -".ombbackup".length)} password.txt`)).then(() => true, () => false);
      if (password && now() - at < KEPT_COPY_MS) { await dropPending("keep"); return { kept: file }; }
    }
    const asked = await exportGrant();
    if ("starting" in asked) return { later: STARTING_MS };
    if ("notHeld" in asked) { await dropPending("keep"); return { later: NOT_HELD_MS }; }
    if ("deleted" in asked) { await dropPending("keep"); return { deleted: true }; }
    const adopted = await adoptPending("keep", origin);
    let session = adopted ? adopted.session : await open(asked.grant);
    let password = adopted ? adopted.password : randomBytes(24).toString("base64url");
    let existingJob = adopted ? adopted.job : null;
    let startedAt = adopted ? adopted.at : now();
    let retained = false;
    const reopen = async (stale) => {
      await stale.close().catch(() => {});
      session = await open(asked.grant);
      password = randomBytes(24).toString("base64url");
      existingJob = null;
      startedAt = now();
      return { session, password };
    };
    const name = `${named}${new Date(now()).toISOString().slice(0, 19).replace(/[:T]/gu, "-")} ${randomBytes(3).toString("hex")}`;
    const file = join(keepDir, `${name}.ombbackup`), part = `${file}.part`;
    try {
      let id;
      try {
        id = await exported(session, password, {
          existingJob,
          reopen,
          onBusyPaused: async (job) => {
            retained = await savePending("keep", { origin, session, job, password, at: startedAt });
          },
        });
      } catch (error) { if (error?.busy) return { later: CLOUD_BUSY_MS }; throw error; }
      // Never a disk filled: the copy and room besides, or nothing.
      let short = null;
      try {
        await save(session, id, part, async (bytes) => {
          const disk = await statfs(keepDir);
          const free = Number(disk.bavail) * Number(disk.bsize), need = bytes + ROOM_LEFT_BYTES;
          if (free < need) throw Object.assign(new Error("short"), { short: { need, free } });
        });
      } catch (error) { if (!error?.short) throw error; short = error.short; }
      if (short) return { short };
      await writeFile(join(keepDir, `${name} password.txt`), `${password}\n`, { mode: 0o600, flag: "wx" });
      await rename(part, file);
      return { kept: file };
    } finally {
      if (!retained) await session.close().catch(() => {});
      await rm(part, { force: true }).catch(() => {});
    }
  }

  return {
    stage,
    keep,
    async close() {
      closed = true;
      await Promise.all([dropPending("take"), dropPending("keep")]);
    },
    /** `restored`: this computer's restore of My Cloud's backup, ready once the app opens again; `switches`: what was on
     * there. `later`: My Cloud is still starting, not held yet or too busy to back itself up, or this computer's bots are
     * busy. `deleted`: there is nothing left to bring. */
    async bring() {
      const ready = await stage();
      if (!("staged" in ready)) return ready;
      const restored = await local.json("POST", "/api/workspace-backup/restore", { id: staged.id, confirmation: "REPLACE" });
      if (restored.status === 409) return { later: BUSY_MS };
      const { id, switches } = staged;
      staged = null;
      if (!restored.ok) throw new Error(sentence(restored.body?.error) ?? "This computer could not restore My Cloud's backup.");
      return { restored: typeof restored.body?.restoreId === "string" ? restored.body.restoreId : id, switches };
    },
  };
}
