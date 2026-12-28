import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoiceModels, downloadFile, listSource, safeRelative, VOICE_MODELS } from "./voice-models.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A hub that lists and serves `files` (path → bytes) for every repo, honouring ranges; `calls` records each request. */
function hub(files, { stall = new Set(), ignoreRange = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, range: init.headers?.range });
    const listing = /\/api\/models\/[^/]+\/[^/]+\/tree\/[0-9a-f]{40}\/([^?]*)\?recursive=1$/.exec(url);
    if (listing) {
      const folder = decodeURI(listing[1]);
      const entries = Object.entries(files).filter(([file]) => !folder || file.startsWith(`${folder}/`))
        .map(([file, bytes]) => ({ type: "file", path: file, size: bytes.length, ...(bytes.length > 4 ? { lfs: { size: bytes.length, oid: sha(bytes) } } : {}) }));
      return new Response(JSON.stringify(entries));
    }
    const served = /\/resolve\/[0-9a-f]{40}\/(.+)$/.exec(url);
    const file = served && decodeURIComponent(served[1]);
    if (!file || !files[file]) return new Response("", { status: 404 });
    if (stall.has(file)) { stall.delete(file); return new Response(new ReadableStream({ start() {} }), { status: init.headers?.range ? 206 : 200 }); }
    const from = !ignoreRange && init.headers?.range ? Number(/bytes=(\d+)-/.exec(init.headers.range)[1]) : 0;
    return new Response(files[file].subarray(from), { status: from ? 206 : 200 });
  };
  return { fetch, calls };
}

test("a listed path never climbs out of its model's folder", () => {
  assert.equal(safeRelative("AudioEncoder.mlmodelc/weights/weight.bin"), "AudioEncoder.mlmodelc/weights/weight.bin");
  for (const bad of ["../etc/passwd", "/abs", "a/../../b", "a//b", ".hidden", "a\\b", ""]) assert.equal(safeRelative(bad), null, bad);
});

test("every model is pinned to a revision, and a source must be", async () => {
  for (const model of VOICE_MODELS) for (const source of model.sources) assert.match(source.revision, /^[0-9a-f]{40}$/, model.id);
  await assert.rejects(listSource({ repo: "a/b", revision: "main", files: ["x"] }, { fetch: hub({}).fetch }), /unpinned/);
});

test("a listing that names a file outside its folder is refused", async () => {
  const { fetch } = hub({ "openai_whisper-base/../../evil": Buffer.from("x") });
  await assert.rejects(listSource({ repo: "a/b", revision: "a".repeat(40), folder: "openai_whisper-base" }, { fetch }), /bad entry/);
});

test("a file cut short goes on from where it stopped, and a stalled connection is asked again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-file-"));
  try {
    const bytes = Buffer.from("0123456789abcdefghij");
    const { fetch, calls } = hub({ "m/a.bin": bytes }, { stall: new Set(["m/a.bin"]) });
    const target = join(dir, "a.bin");
    writeFileSync(target, bytes.subarray(0, 8));
    let counted = 0;
    await downloadFile({ url: "https://huggingface.co/x/y/resolve/" + "a".repeat(40) + "/m/a.bin", bytes: bytes.length, sha256: sha(bytes) }, target,
      { fetch, onBytes: (n) => { counted += n; }, stallMs: 50 });
    assert.deepEqual(readFileSync(target), bytes);
    assert.equal(counted, bytes.length);
    assert.deepEqual(calls.map((call) => call.range), ["bytes=8-", "bytes=8-"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that does not match its checksum is thrown away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-sum-"));
  try {
    const { fetch } = hub({ "m/a.bin": Buffer.from("not what was listed") });
    const target = join(dir, "a.bin");
    await assert.rejects(downloadFile({ url: "https://huggingface.co/x/y/resolve/" + "a".repeat(40) + "/m/a.bin", bytes: 19, sha256: sha(Buffer.from("something else at 19")) }, target, { fetch, tries: 1 }), /checksum/);
    assert.equal(existsSync(target), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function whisperBaseHub() {
  return hub({
    "openai_whisper-base/AudioEncoder.mlmodelc/weights/weight.bin": Buffer.from("encoder weights"),
    "openai_whisper-base/config.json": Buffer.from("{}"),
    "tokenizer.json": Buffer.from("{\"tok\":1}"),
    "tokenizer_config.json": Buffer.from("{}"),
  });
}

test("install with use preserves a restored link until explicit selection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-models-"));
  try {
    const { fetch } = whisperBaseHub();
    const models = createVoiceModels({ dir, fetch });
    const file = join(dir, "voice.json");
    const selected = { external: { engine: "parakeet", folder: dir } };
    writeFileSync(file, JSON.stringify(selected));
    assert.equal(await models.install("whisper-base", { use: true }), true);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), selected);
    models.use("whisper-base");
    assert.equal(models.state().inUse, "whisper-base");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install fetches the model and its tokenizer into its own folder, uses it, and Delete takes it away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-models-"));
  try {
    const { fetch } = whisperBaseHub();
    const models = createVoiceModels({ dir, fetch });
    assert.equal(models.chosen(), false);
    assert.equal(models.state().inUse, null);
    assert.equal(await models.install("whisper-base"), true);
    assert.equal(readFileSync(join(dir, "whisper-base", "AudioEncoder.mlmodelc", "weights", "weight.bin"), "utf8"), "encoder weights");
    assert.equal(readFileSync(join(dir, "whisper-base", "tokenizer.json"), "utf8"), "{\"tok\":1}");
    assert.equal(existsSync(join(dir, "whisper-base.part")), false);
    assert.equal(models.state().inUse, "whisper-base");
    assert.equal(models.chosen(), true);
    assert.equal(models.inUse().folder, join(dir, "whisper-base"));
    assert.equal(models.state().models.find((model) => model.id === "whisper-base").installed, true);
    models.use(null);
    assert.equal(models.inUse(), null);
    models.use("whisper-medium");
    assert.equal(models.inUse(), null, "a model that is not installed is never in use");
    models.use("whisper-base");
    await models.remove("whisper-base");
    assert.equal(existsSync(join(dir, "whisper-base")), false);
    assert.equal(models.state().inUse, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cancelled install keeps what it fetched and reports no error; the next one goes on from there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-cancel-"));
  try {
    const files = { "openai_whisper-base/big.bin": Buffer.alloc(64, 7), "tokenizer.json": Buffer.from("{}"), "tokenizer_config.json": Buffer.from("{}") };
    const { fetch } = hub(files, { stall: new Set(["openai_whisper-base/big.bin"]) });
    const models = createVoiceModels({ dir, fetch });
    mkdirSync(join(dir, "whisper-base.part"), { recursive: true });
    writeFileSync(join(dir, "whisper-base.part", "big.bin"), Buffer.alloc(16, 7));
    const running = models.install("whisper-base");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(models.state().models.find((model) => model.id === "whisper-base").installing);
    models.cancel("whisper-base");
    assert.equal(await running, false);
    const after = models.state().models.find((model) => model.id === "whisper-base");
    assert.equal(after.installing, undefined);
    assert.equal(after.error, undefined);
    assert.equal(readFileSync(join(dir, "whisper-base.part", "big.bin")).length, 16);
    assert.equal(await models.install("whisper-base"), true);
    assert.deepEqual(readFileSync(join(dir, "whisper-base", "big.bin")), files["openai_whisper-base/big.bin"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first file that fails stops every other, the failed download is cleared, and the row says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-fail-"));
  try {
    const files = { "openai_whisper-base/a.bin": Buffer.alloc(32, 1), "openai_whisper-base/b.bin": Buffer.alloc(32, 2), "tokenizer.json": Buffer.from("{}"), "tokenizer_config.json": Buffer.from("{}") };
    const served = hub(files);
    const seen = [];
    let aborted = 0;
    const fetch = async (url, init = {}) => {
      if (url.endsWith("/a.bin")) return new Response("", { status: 500 });
      if (url.endsWith("/b.bin")) {
        seen.push(url);
        // Hangs until the failure elsewhere stops it.
        return await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => { aborted += 1; reject(init.signal.reason); }));
      }
      return served.fetch(url, init);
    };
    const models = createVoiceModels({ dir, fetch });
    await assert.rejects(models.install("whisper-base"), /download failed/);
    assert.equal(seen.length, 1);
    assert.equal(aborted, 1, "the other file's fetch was stopped");
    assert.equal(existsSync(join(dir, "whisper-base.part")), false);
    const row = models.state().models.find((model) => model.id === "whisper-base");
    assert.equal(row.error, "failed");
    assert.equal(row.installing, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Cancel waits for the download to stop and is remembered as a choice; Delete then leaves nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-remember-"));
  try {
    const files = { "openai_whisper-base/big.bin": Buffer.alloc(64, 7), "tokenizer.json": Buffer.from("{}"), "tokenizer_config.json": Buffer.from("{}") };
    const { fetch } = hub(files, { stall: new Set(["openai_whisper-base/big.bin"]) });
    const models = createVoiceModels({ dir, fetch });
    const running = models.install("whisper-base");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(models.chosen(), false);
    await models.cancel("whisper-base");
    assert.equal(await running, false);
    assert.equal(models.chosen(), true, "a first use never starts it again");
    await models.remove("whisper-base");
    assert.equal(existsSync(join(dir, "whisper-base.part")), false);
    assert.equal(existsSync(join(dir, "whisper-base")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
