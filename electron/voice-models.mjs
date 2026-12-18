// Show and tell's local speech models: what each one is, where it lives (userData/models), and fetching it from Hugging
// Face at a pinned revision, file by file, resuming a file cut short and checking each large file's SHA-256 against the
// listing. Nothing here downloads on its own: only install() does.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { externalVoice } from "./external-voice.mjs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";

const HUB = "https://huggingface.co";
const WHISPER_REPO = { repo: "argmaxinc/whisperkit-coreml", revision: "0f63a7800b00dd0226abd051b906c246e1907482" };
/** Whisper's tokenizer files, from OpenAI's own model repos, beside the model so loading never reaches the network. */
const TOKENIZER_FILES = ["tokenizer.json", "tokenizer_config.json"];

/**
 * `bytes`: the download, as the listing at `revision` says. `licence`: the weights' own licence. `languages`: "many"
 * (Whisper's ~99) or "european" (Parakeet v3's 25).
 */
export const VOICE_MODELS = Object.freeze([
  { id: "whisper-base", engine: "whisper", size: "base", bytes: 147_000_000, languages: "many", licence: "MIT",
    sources: [{ ...WHISPER_REPO, folder: "openai_whisper-base" }, { repo: "openai/whisper-base", revision: "e37978b90ca9030d5170a5c07aadb050351a65bb", files: TOKENIZER_FILES }] },
  { id: "whisper-small", engine: "whisper", size: "small", bytes: 486_000_000, languages: "many", licence: "MIT",
    sources: [{ ...WHISPER_REPO, folder: "openai_whisper-small" }, { repo: "openai/whisper-small", revision: "973afd24965f72e36ca33b3055d56a652f456b4d", files: TOKENIZER_FILES }] },
  { id: "whisper-medium", engine: "whisper", size: "medium", bytes: 1_530_000_000, languages: "many", licence: "MIT",
    sources: [{ ...WHISPER_REPO, folder: "openai_whisper-medium" }, { repo: "openai/whisper-medium", revision: "abdf7c39ab9d0397620ccaea8974cc764cd0953e", files: TOKENIZER_FILES }] },
  // large-v3 turbo (OpenAI's September 2024 large-v3), in the package's compressed build that runs on every Apple chip.
  { id: "whisper-large", engine: "whisper", size: "large", bytes: 627_000_000, languages: "many", licence: "MIT",
    sources: [{ ...WHISPER_REPO, folder: "openai_whisper-large-v3-v20240930_626MB" }, { repo: "openai/whisper-large-v3", revision: "06f233fe06e710322aca913c1bc4249a0d71fce1", files: TOKENIZER_FILES }] },
  // NVIDIA's Parakeet TDT 0.6B v3 weights are CC-BY-4.0: the app names NVIDIA where the model is listed.
  { id: "parakeet-v3", engine: "parakeet", size: "parakeet", bytes: 483_000_000, languages: "european", licence: "CC-BY-4.0",
    sources: [{ repo: "FluidInference/parakeet-tdt-0.6b-v3-coreml", revision: "7dd20fe6b1797d35f5e3307e8b1732d9a178edfe",
      folders: ["Preprocessor.mlmodelc", "Encoder.mlmodelc", "Decoder.mlmodelc", "JointDecisionv3.mlmodelc"], files: ["parakeet_vocab.json", "config.json"] }] },
]);

export const DEFAULT_VOICE_MODEL = "whisper-base";
const ID = /^[a-z0-9-]{1,40}$/;
const SHA = /^[0-9a-f]{40}$/;
const MANIFEST = "model.json";
/** Files fetched at once: one connection to the hub is often slower than the line. */
const PARALLEL = 4;

export const voiceModel = (id) => VOICE_MODELS.find((model) => model.id === id) ?? null;

/** A file path from a listing: relative, inside its folder, no climbing out. */
export function safeRelative(file) {
  if (typeof file !== "string" || !file || file.length > 300 || file.startsWith("/") || file.includes("\\")) return null;
  const parts = file.split("/");
  return parts.every((part) => part && part !== "." && part !== ".." && !part.startsWith(".")) ? file : null;
}

/** The files one source brings, from Hugging Face's tree listing at the pinned revision: `{ path, bytes, sha256? }`,
 * with `path` relative to the model's own folder. */
export async function listSource(source, { fetch = globalThis.fetch, signal } = {}) {
  if (!SHA.test(source.revision)) throw new Error("unpinned revision");
  const listed = [];
  const tree = async (folder) => {
    const response = await fetch(`${HUB}/api/models/${source.repo}/tree/${source.revision}/${encodeURI(folder)}?recursive=1`, { signal });
    if (!response.ok) throw new Error(`listing ${source.repo} failed (${response.status})`);
    const entries = await response.json();
    if (!Array.isArray(entries)) throw new Error("listing is not a list");
    return entries.filter((entry) => entry?.type === "file");
  };
  const add = (entry, strip) => {
    const relative = safeRelative(typeof entry.path === "string" && entry.path.startsWith(strip) ? entry.path.slice(strip.length) : null);
    const bytes = Number(entry.lfs?.size ?? entry.size);
    if (!relative || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("listing has a bad entry");
    const sha256 = typeof entry.lfs?.oid === "string" && /^[0-9a-f]{64}$/.test(entry.lfs.oid) ? entry.lfs.oid : undefined;
    listed.push({ remote: entry.path, path: relative, bytes, ...(sha256 ? { sha256 } : {}) });
  };
  if (source.folder) for (const entry of await tree(source.folder)) add(entry, `${source.folder}/`);
  for (const folder of source.folders ?? []) for (const entry of await tree(folder)) add(entry, "");
  if (source.files?.length) {
    const top = await tree("");
    for (const name of source.files) {
      const entry = top.find((each) => each.path === name);
      if (!entry) throw new Error(`${source.repo} has no ${name}`);
      add(entry, "");
    }
  }
  return listed.map((file) => ({ ...file, url: `${HUB}/${source.repo}/resolve/${source.revision}/${file.remote.split("/").map(encodeURIComponent).join("/")}` }));
}

async function sha256Of(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** A connection that sends nothing for this long is dropped and the file is asked for again from where it stopped. */
const STALL_MS = 30_000;
const TRIES = 5;

async function fetchRest(file, target, { fetch, signal, onBytes, stallMs }) {
  let have = existsSync(target) ? statSync(target).size : 0;
  if (have > file.bytes) { rmSync(target, { force: true }); have = 0; }
  if (have >= file.bytes) { onBytes(have); return; }
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(), stallMs);
  const awake = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(), stallMs); };
  const both = AbortSignal.any([signal ?? new AbortController().signal, stalled.signal]);
  try {
    const response = await fetch(file.url, { signal: both, headers: have ? { range: `bytes=${have}-` } : {}, redirect: "follow" });
    if (!response.ok || !response.body) throw new Error(`download failed (${response.status})`);
    // A server that ignores the range sends the whole file again.
    const resumed = have > 0 && response.status === 206;
    onBytes(resumed ? have : 0);
    const count = new Transform({ transform(chunk, _encoding, done) { awake(); onBytes(chunk.length); done(null, chunk); } });
    await pipeline(Readable.fromWeb(response.body), count, createWriteStream(target, { flags: resumed ? "a" : "w" }), { signal: both });
  } finally {
    clearTimeout(timer);
  }
}

/** One file into `target`, resumed from what is already there; `onBytes(n)` for each chunk written, and `onBytes(-n)`
 * when a dropped connection's bytes are counted again. */
export async function downloadFile(file, target, { fetch = globalThis.fetch, signal, onBytes = () => {}, stallMs = STALL_MS, tries = TRIES } = {}) {
  mkdirSync(path.dirname(target), { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    let counted = 0;
    try {
      await fetchRest(file, target, { fetch, signal, stallMs, onBytes: (n) => { counted += n; onBytes(n); } });
      break;
    } catch (error) {
      onBytes(-counted);
      if (signal?.aborted || attempt >= tries) throw error;
    }
  }
  if (statSync(target).size !== file.bytes) throw new Error("download is the wrong size");
  if (file.sha256 && (await sha256Of(target)) !== file.sha256) {
    rmSync(target, { force: true });
    throw new Error("download does not match its checksum");
  }
}

/** The models folder: each model in a folder of its own id, written under `<id>.part` until every file is in. */
export function createVoiceModels({ dir, fetch = globalThis.fetch, onChange = () => {}, log = () => {} }) {
  const installs = new Map();
  const failures = new Set();
  const settingsFile = () => path.join(dir, "voice.json");

  const installed = (model) => {
    try {
      const manifest = JSON.parse(readFileSync(path.join(dir, model.id, MANIFEST), "utf8"));
      return manifest.id === model.id && manifest.revisions?.join() === model.sources.map((source) => source.revision).join();
    } catch {
      return false;
    }
  };
  const settings = () => {
    try {
      const saved = JSON.parse(readFileSync(settingsFile(), "utf8"));
      if (saved.external) return { inUse: null, external: saved.external };
      return { inUse: typeof saved.inUse === "string" && voiceModel(saved.inUse) ? saved.inUse : null };
    } catch {
      return { inUse: null };
    }
  };
  const save = (next) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(settingsFile(), `${JSON.stringify(next)}\n`, { mode: 0o600 });
  };

  function state() {
    const { inUse, external } = settings();
    return {
      ...(external ? { external: external.engine } : {}),
      inUse: inUse && installed(voiceModel(inUse)) ? inUse : null,
      models: VOICE_MODELS.map((model) => {
        const job = installs.get(model.id);
        return {
          id: model.id, engine: model.engine, size: model.size, bytes: model.bytes, languages: model.languages, licence: model.licence,
          installed: installed(model),
          ...(job ? { installing: { done: job.done, total: job.total } } : {}),
          ...(!job && failures.has(model.id) ? { error: "failed" } : {}),
        };
      }),
    };
  }

  async function run(model, job) {
    const partial = path.join(dir, `${model.id}.part`);
    const files = [];
    for (const source of model.sources) files.push(...await listSource(source, { fetch, signal: job.abort.signal }));
    job.total = files.reduce((sum, file) => sum + file.bytes, 0);
    onChange();
    const queue = [...files].sort((a, b) => b.bytes - a.bytes);
    const fetchNext = async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        await downloadFile(file, path.join(partial, file.path), {
          fetch, signal: job.abort.signal,
          onBytes: (n) => { job.done += n; job.tick(); },
        });
      }
    };
    // The first file that fails stops the others, and nothing goes on writing once this returns.
    const workers = Array.from({ length: PARALLEL }, () => fetchNext().catch((error) => { job.abort.abort(); throw error; }));
    const settled = await Promise.allSettled(workers);
    const failed = settled.find((each) => each.status === "rejected");
    if (failed) throw failed.reason;
    writeFileSync(path.join(partial, MANIFEST), `${JSON.stringify({ id: model.id, revisions: model.sources.map((source) => source.revision), files: files.map(({ path: file, bytes }) => ({ path: file, bytes })) })}\n`);
    rmSync(path.join(dir, model.id), { recursive: true, force: true });
    renameSync(partial, path.join(dir, model.id));
  }

  return {
    dir,
    state,
    installed: (id) => Boolean(voiceModel(id) && installed(voiceModel(id))),
    /** Whether the person, or a first use, has ever installed, chosen or deleted a model here. */
    chosen: () => existsSync(settingsFile()),
    link(folder) {
      if (installs.size) return false;
      mkdirSync(dir, { recursive: true });
      const external = externalVoice(folder, dir);
      if (!external) return false;
      save({ external });
      onChange();
      return true;
    },
    inUse() {
      const { external, inUse } = settings();
      if (external) {
        const ref = externalVoice(external.folder, dir);
        return ref && ref.engine === external.engine && ref.folder === external.folder ? ref : null;
      }
      return inUse && installed(voiceModel(inUse)) ? { ...voiceModel(inUse), folder: path.join(dir, inUse) } : null;
    },
    /** Downloads the model; the promise ends when it is in, cancelled or failed. A cancelled or cut-off download keeps
     * what it fetched, and the next install goes on from there. */
    install(id, { use = false } = {}) {
      const model = voiceModel(id);
      if (!model || !ID.test(id)) return Promise.reject(new Error("unknown model"));
      const running = installs.get(id);
      if (running) return running.promise;
      failures.delete(id);
      let last = 0;
      const job = { done: 0, total: model.bytes, abort: new AbortController(), cancelled: false,
        tick: () => { const now = Date.now(); if (now - last > 250) { last = now; onChange(); } } };
      job.promise = run(model, job).then(() => {
        installs.delete(id);
        const current = settings();
        if (use || (!current.inUse && !current.external)) save({ inUse: id });
        log(`voice model ${id} installed`);
        onChange();
        return true;
      }, (error) => {
        installs.delete(id);
        const cancelled = job.cancelled;
        // A failed download starts over next time; a cancelled one goes on from where it stopped.
        if (!cancelled) {
          failures.add(id);
          rmSync(path.join(dir, `${id}.part`), { recursive: true, force: true });
          log(`voice model ${id} did not install: ${error?.message ?? error}`);
        }
        onChange();
        if (!cancelled) throw error;
        return false;
      });
      installs.set(id, job);
      onChange();
      return job.promise;
    },
    /** Stops a download once every file it was fetching has stopped; it is remembered as a choice, so a first use
     * never starts it again. */
    async cancel(id) {
      const job = installs.get(id);
      save(settings());
      if (!job) return;
      job.cancelled = true;
      job.abort.abort();
      await job.promise.catch(() => {});
    },
    /** Stops its download, if any, then deletes the model and what was fetched of it. */
    async remove(id) {
      const model = voiceModel(id);
      if (!model) return;
      await this.cancel(id);
      failures.delete(id);
      rmSync(path.join(dir, id), { recursive: true, force: true });
      rmSync(path.join(dir, `${id}.part`), { recursive: true, force: true });
      if (settings().inUse === id) save({ ...settings(), inUse: null });
      onChange();
    },
    /** `null`: the system's own recognizer for every mic. */
    use(id) {
      if (id !== null && !(voiceModel(id) && installed(voiceModel(id)))) return;
      save({ inUse: id });
      onChange();
    },
    close() {
      for (const job of installs.values()) { job.cancelled = true; job.abort.abort(); }
    },
  };
}
