// The voice routes: whether a voice is ready, the provider's voices (searched, or one pasted by ID or link), adding an
// ElevenLabs Voice Library voice to My Voices, speaking a line, and hearing speech. Scopes are keyed by path in server/request-auth.ts.
import { RECORDING_MAX_MS } from "../../shared/ogg-opus.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { AppConfig } from "../config.ts";
import { readWav } from "../tts/deepseek.ts";
import { hearing } from "../tts/hearing.ts";
import { oggOpusFits, oggOpusWav, UnreadableRecording } from "../tts/ogg-opus.ts";
import { redactSecretsInText } from "../redact.ts";
import { voiceFailure } from "../tts/errors.ts";
import * as tts from "../tts/index.ts";
import { toUtterances, VOICE_FIRST_BLOCK_MAX_CHARS } from "../tts/speech-text.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export { TRANSCRIBE_MAX_BYTES } from "../tts/hearing.ts";

const RECORDER_LAST_FRAME_SECONDS = 1;
const COMPRESSED_MAX_SECONDS = RECORDING_MAX_MS / 1000 + RECORDER_LAST_FRAME_SECONDS;

export interface TtsRouteDeps {
  canTranscribeMemo?(auth: RequestAuth): boolean;
  config(): AppConfig;
}

export function createTtsRoutes(deps: TtsRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (!path.startsWith("/api/tts/")) return PASS;
    const cfg = deps.config();
    if (method === "POST" && path === "/api/tts/prepare") {
      const body = await readBody(req);
      // Replies speak while they are still being written, from text no stored message has scrubbed yet: held secrets
      // are known only here, so they are masked here. The first block is short so the first sound comes soon.
      const text = redactSecretsInText(String(body.text ?? ""));
      return json(res, 200, {
        ready: tts.voiceReady(cfg, typeof body.voiceId === "string" ? body.voiceId : undefined),
        utterances: toUtterances(text, { firstBlockMaxChars: VOICE_FIRST_BLOCK_MAX_CHARS }),
      });
    }
    if (method === "GET" && path === "/api/tts/voices") {
      try {
        const search = {
          query: url.searchParams.get("q")?.slice(0, 200),
          current: url.searchParams.get("current") ?? undefined,
        };
        return json(res, 200, { voices: await tts.listVoices(cfg, undefined, search) });
      } catch (e) {
        return json(res, 200, { voices: [], error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (method === "POST" && path === "/api/tts/voices/add") {
      const body = await readBody(req);
      const id = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9]{1,128}$/.test(value) ? value : "");
      const publicOwnerId = id(body.publicOwnerId);
      const voiceId = id(body.voiceId);
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
      if (!publicOwnerId || !voiceId || !name) return json(res, 400, { error: "publicOwnerId, voiceId and name required" });
      try {
        return json(res, 200, { voiceId: await tts.addSharedVoice(cfg, publicOwnerId, voiceId, name) });
      } catch (e) {
        return json(res, 502, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (method === "POST" && path === "/api/tts/speak") {
      const body = await readBody(req);
      const text = redactSecretsInText(String(body.text ?? "").trim());
      if (!text) return json(res, 400, { error: "text required" });
      // A hard ceiling, so an arbitrary local request cannot turn the hosted voice account into an unbounded billable job.
      if (text.length > 500) return json(res, 413, userError("serverError.voice.utteranceTooLong"));
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      res.on("close", cancel);
      try {
        const audio = await tts.speak(cfg, text, typeof body.voiceId === "string" ? body.voiceId : undefined, undefined, controller.signal);
        if (controller.signal.aborted) return;
        res.writeHead(200, {
          "content-type": audio.mime,
          "content-length": String(audio.bytes.byteLength),
          "cache-control": "no-store",
        });
        res.end(Buffer.from(audio.bytes));
        return;
      } catch (e) {
        if (controller.signal.aborted) return;
        const failure = voiceFailure(e);
        if (failure) return json(res, failure.status, failure.body);
        return json(res, 502, { error: e instanceof Error ? e.message : String(e) });
      } finally {
        res.off("close", cancel);
      }
    }
    const memo = path === "/api/tts/voice-memo" && (method === "GET" || method === "POST");
    if (memo || (method === "POST" && path === "/api/tts/transcribe")) {
      if (memo && !deps.canTranscribeMemo?.(auth)) {
        req.resume();
        return json(res, 403, userError("serverError.auth.desktopOrPaired"));
      }
      const rawType = req.headers["content-type"];
      const mime = (Array.isArray(rawType) ? rawType[0] : rawType)?.split(";")[0]?.trim().toLowerCase();
      const compressed = !memo && mime === "audio/ogg";
      if (method === "POST" && mime !== "audio/wav" && !compressed) {
        req.resume();
        return json(res, 400, { error: "content-type must be audio/wav" });
      }
      const provider = hearing(cfg);
      if (provider.error) {
        req.resume();
        return json(res, 409, userError(provider.error));
      }
      const { maxBytes } = provider;
      if (memo && method === "GET") {
        res.setHeader("cache-control", "no-store");
        return json(res, 200, { provider: provider.name, maxBytes });
      }
      if (memo && url.searchParams.get("provider") !== provider.name) {
        req.resume();
        return json(res, 409, { error: "provider_changed" });
      }
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > maxBytes) {
        req.resume();
        return json(res, 413, { error: `audio exceeds ${maxBytes} bytes` });
      }
      const audio = await new Promise<Buffer | null>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let received = 0;
        // Answering before the upload is read to its end resets the connection on Windows instead of delivering the 413.
        req.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          if (received <= maxBytes) chunks.push(chunk);
        });
        req.on("end", () => resolve(received > maxBytes ? null : Buffer.concat(chunks)));
        req.on("error", reject);
      });
      if (!audio) return json(res, 413, { error: `audio exceeds ${maxBytes} bytes` });
      if (memo) {
        if (!deps.canTranscribeMemo?.(auth)) return json(res, 403, userError("serverError.auth.sessionExpired"));
        if (!provider.stillSelected(deps.config())) {
          return json(res, 409, { error: "provider_changed" });
        }
        const wav = readWav(audio);
        if (!wav || wav.format !== 1 || wav.bitsPerSample !== 16) return json(res, 400, { error: "invalid_pcm_wav" });
      }
      if (compressed) {
        const fits = oggOpusFits(audio, COMPRESSED_MAX_SECONDS);
        if (fits === undefined) return json(res, 400, { error: "invalid_ogg_opus" });
        if (!fits) return json(res, 413, { error: `audio exceeds ${COMPRESSED_MAX_SECONDS} seconds` });
      }
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      res.on("close", cancel);
      try {
        const text = await provider.transcribe(compressed
          ? { mime: "audio/ogg", bytes: audio, unpack: () => oggOpusWav(audio, COMPRESSED_MAX_SECONDS, controller.signal) }
          : { mime: "audio/wav", bytes: audio }, controller.signal);
        if (controller.signal.aborted) return;
        return json(res, 200, { text });
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof UnreadableRecording) return json(res, 400, { error: "invalid_ogg_opus" });
        const failure = voiceFailure(e);
        if (failure) return json(res, failure.status, failure.body);
        return json(res, 502, { error: e instanceof Error ? e.message : String(e), ...userErrorFields(e) });
      } finally {
        res.off("close", cancel);
      }
    }
    return PASS;
  };
}
