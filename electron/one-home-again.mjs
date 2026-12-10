// Coming home when My Cloud ends. While the Admin still holds it, the Admin starts it for its owner's export only (it
// boots frozen: server/move-freeze.ts); this computer takes My Cloud's own backup, and restores it with its own upload
// and restore, which keep this computer's credentials and make a safety copy first. A restore leaves automations off, so
// what was on at My Cloud is read first, for one-home.mjs to switch on here after. The same, from a My Cloud that goes on
// (`exportGrant` then gives an owner's code for it), brings this computer's bots home when the person keeps them here.
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const STARTING_MS = 15_000;
const NOT_HELD_MS = 5 * 60_000;
const BUSY_MS = 5_000;
/** How often My Cloud is asked whether its backup is ready, and how many asks in a row may go unanswered. */
export const POLL_MS = 5_000;
const UNANSWERED_POLLS = 6;
/** The longest My Cloud's backup may take to make, past My Cloud's own cap on it (server/workspace-backup-http.ts). */
export const EXPORT_MAX_MS = 7 * 60 * 60_000;
/** A download that brings nothing for this long has stopped; one that goes on is never cut short. */
export const STALLED_MS = 2 * 60_000;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 300) : null);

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
 * }} deps `wait` and `now`: the clock the export's polls go by. `stalledMs`: STALLED_MS unless given.
 */
export function createHomeAgain({ exportGrant, open, local, tempRoot, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, stalledMs = STALLED_MS }) {
  /** My Cloud's backup, taken and staged here, kept while this computer is too busy to restore it. */
  let staged = null;

  /** My Cloud's backup, made as Settings makes it: a job that goes on there by itself, asked after until it is ready. A
   * Cloud from before export jobs makes it while it is asked, for as long as that takes. Its download id. */
  async function exported(session, password) {
    const job = `/api/workspace-backup/export-jobs/${randomUUID()}`;
    const started = await session.call("POST", job, { password, clientState: {} });
    if (started.status === 404) {
      const made = await session.call("POST", "/api/workspace-backup/export", { password, clientState: {} }, { timeoutMs: EXPORT_MAX_MS });
      if (!made.ok || typeof made.body?.id !== "string") throw new Error(sentence(made.body?.error) ?? "My Cloud could not make its backup.");
      return made.body.id;
    }
    const until = now() + EXPORT_MAX_MS;
    let state = started, unanswered = 0;
    for (;;) {
      if (state) {
        if (!state.ok) throw new Error(sentence(state.body?.error) ?? "My Cloud could not make its backup.");
        if (state.body?.state === "ready" && typeof state.body.id === "string") return state.body.id;
        if (state.body?.state === "failed") throw new Error(sentence(state.body.error) ?? "My Cloud could not make its backup.");
        if (state.body?.state !== "running") throw new Error("My Cloud could not make its backup.");
      }
      if (now() >= until) throw new Error("My Cloud's backup took too long to make.");
      await wait(POLL_MS);
      try { state = await session.call("GET", job); unanswered = 0; }
      catch (error) { if (++unanswered >= UNANSWERED_POLLS) throw error; state = null; }
    }
  }

  /** The backup, saved to `file`: however long it takes, as long as it keeps coming. */
  async function save(session, id, file) {
    const stalled = new AbortController();
    let timer;
    const watch = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(new Error("My Cloud's backup stopped downloading.")), stalledMs); };
    watch();
    try {
      const download = await session.fetch(`/api/workspace-backup/download/${id}`, { timeoutMs: EXPORT_MAX_MS, signal: stalled.signal });
      if (!download.ok || !download.body) throw new Error("My Cloud's backup could not be downloaded.");
      await mkdir(tempRoot, { recursive: true, mode: 0o700 });
      const kept = new Transform({ transform(chunk, _encoding, done) { watch(); done(null, chunk); } });
      await pipeline(Readable.fromWeb(download.body), kept, createWriteStream(file, { flags: "wx", mode: 0o600 }));
    } finally { clearTimeout(timer); }
  }

  async function take(grant) {
    const session = await open(grant);
    const password = randomBytes(24).toString("base64url");
    const file = join(tempRoot, `${randomBytes(8).toString("hex")}.ombbackup`);
    try {
      const manifest = await session.call("GET", "/api/cloud-send/manifest");
      // Without My Cloud's automations, none of them would stop there while this computer's came on: no backup either.
      if (!manifest.ok || !record(manifest.body)) throw new Error(sentence(manifest.body?.error) ?? "My Cloud did not say which automations it runs.");
      const switches = Object.fromEntries((Array.isArray(manifest.body.automations) ? manifest.body.automations : [])
        .filter((entry) => record(entry) && typeof entry.key === "string").map((entry) => [entry.key, entry.on === true]));
      await save(session, await exported(session, password), file);
      const uploaded = await local.upload(file, (await stat(file)).size);
      if (!uploaded.ok || typeof uploaded.body?.id !== "string") throw new Error(sentence(uploaded.body?.error) ?? "This computer could not take My Cloud's backup.");
      const preview = await local.json("POST", "/api/workspace-backup/preview", { id: uploaded.body.id, password });
      if (!preview.ok || typeof preview.body?.id !== "string") throw new Error(sentence(preview.body?.error) ?? "This computer could not open My Cloud's backup.");
      return { id: preview.body.id, switches };
    } finally {
      await session.close().catch(() => {});
      await rm(file, { force: true }).catch(() => {});
    }
  }

  /** My Cloud's backup, taken and staged here unless it already is; `switches`: what was on there when it was taken. */
  async function stage() {
    if (!staged) {
      const asked = await exportGrant();
      if ("starting" in asked) return { later: STARTING_MS };
      if ("notHeld" in asked) return { later: NOT_HELD_MS };
      if ("deleted" in asked) return { deleted: true };
      staged = await take(asked.grant);
    }
    return { staged: true, switches: { ...staged.switches } };
  }

  return {
    stage,
    /** `restored`: this computer's restore of My Cloud's backup, ready once the app opens again; `switches`: what was on
     * there. `later`: My Cloud is still starting or not held yet, or this computer's bots are busy. `deleted`: there is
     * nothing left to bring. */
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
