import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { PhotoFrameSnapshot, PhotoFrameStatus, PhotoImport } from "../../shared/dashboard-photos.ts";
import { OwnedFile } from "../atomic.ts";
import { createGooglePhotosApi, PhotoFrameError, supportsPhotoImport, type GooglePhotosApi, type LibraryPhoto, type PhotosOAuthConfig, type PickedPhoto } from "./google-photos-api.ts";

const connectionSchema = z.object({
  clientId: z.string(), subject: z.string(), refresh: z.string(), albumId: z.string().nullable(),
});
const storeSchema = z.object({ version: z.literal(1), dashboards: z.record(z.string(), connectionSchema) });
type Connection = z.infer<typeof connectionSchema>;
const opaque = z.string().min(1).max(1024);
const authorizationWindow = 10 * 60_000;
const newId = () => randomBytes(32).toString("base64url");

type PendingAuthorization = {
  bot: string;
  actor: string;
  verifier: string;
  expiresAt: number;
  result?: { code: string } | { denied: true };
  redeeming?: boolean;
};
type ImportSession = {
  bot: string;
  actor: string;
  account: string;
  album: string;
  googleId: string;
  pickerUrl: string;
  expiresAt: number;
  nextPollAt: number;
  pollUntil: number;
  photos: PickedPhoto[];
  view: PhotoImport;
};

export function createPhotoFrameService(options: {
  config: PhotosOAuthConfig | null;
  path?: string;
  api?: GooglePhotosApi;
  now?: () => number;
}) {
  const config = options.config;
  const google = options.api ?? createGooglePhotosApi();
  const now = options.now ?? Date.now;
  const disk = options.path ? new OwnedFile(options.path, { mode: 0o600 }) : null;
  let dashboards = new Map<string, Connection>();
  let unreadableSettings = false;
  if (disk && existsSync(disk.path)) {
    try {
      const text = readFileSync(disk.path, "utf8");
      dashboards = new Map(Object.entries(storeSchema.parse(JSON.parse(text)).dashboards));
      disk.loaded(text);
    } catch {
      unreadableSettings = true;
    }
  }

  const authorizations = new Map<string, PendingAuthorization>();
  const imports = new Map<string, ImportSession>();
  const previews = new Map<string, { subject: string; album: string; expiresAt: number }>();
  const tokens = new Map<string, { refresh: string; token: Promise<{ value: string; expiresAt: number }> }>();
  const manifests = new Map<string, { expiresAt: number; result: Promise<LibraryPhoto[]> }>();
  let runningImports = 0;

  function save(bot: string, value: Connection) {
    const next = new Map(dashboards);
    next.set(bot, value);
    disk?.write(JSON.stringify({ version: 1, dashboards: Object.fromEntries(next) }) + "\n");
    dashboards = next;
  }

  function connected(bot: string) {
    const value = dashboards.get(bot);
    return config && value?.clientId === config.clientId ? value : null;
  }

  function needConfig() {
    if (unreadableSettings) throw new PhotoFrameError(503, "The server could not read the photo frame settings.");
    if (!config) throw new PhotoFrameError(503, "Google Photos sign-in is not set up on this server.");
    return config;
  }

  function needConnection(bot: string) {
    const conn = connected(bot);
    if (!conn) throw new PhotoFrameError(409, "Connect Google Photos in dashboard settings.", "reconnect_required");
    return conn;
  }

  async function token(bot: string, conn: Connection) {
    const credentials = needConfig();
    const past = tokens.get(bot);
    if (past?.refresh === conn.refresh) {
      const ready = await past.token;
      if (ready.expiresAt > now()) return ready.value;
      if (tokens.get(bot) !== past) return token(bot, needConnection(bot));
    }
    const entry = {
      refresh: conn.refresh,
      token: google.refresh(credentials, conn.refresh).then((result) => {
        const current = connected(bot);
        if (current?.refresh !== conn.refresh) throw new PhotoFrameError(409, "The Google Photos connection changed.");
        if (result.refresh_token && result.refresh_token !== conn.refresh) {
          save(bot, { ...current, refresh: result.refresh_token });
          entry.refresh = result.refresh_token;
        }
        return { value: result.access_token, expiresAt: now() + Math.max(0, result.expires_in - 30) * 1000 };
      }),
    };
    tokens.set(bot, entry);
    try {
      return (await entry.token).value;
    } catch (error) {
      if (tokens.get(bot) === entry) tokens.delete(bot);
      throw error;
    }
  }

  async function listPhotos(bot: string, conn: Connection, album: string) {
    const accessToken = await token(bot, conn);
    const key = JSON.stringify([bot, conn.subject, album]);
    let entry = manifests.get(key);
    if (!entry || entry.expiresAt <= now()) {
      if (manifests.size >= 128) manifests.delete(manifests.keys().next().value!);
      entry = { expiresAt: now() + 20_000, result: google.photos(accessToken, album) };
      manifests.set(key, entry);
    }
    try {
      return await entry.result;
    } catch (error) {
      if (manifests.get(key) === entry) manifests.delete(key);
      throw error;
    }
  }

  function sweep() {
    for (const [id, entry] of authorizations) if (entry.expiresAt <= now()) authorizations.delete(id);
    for (const [id, entry] of previews) if (entry.expiresAt <= now()) previews.delete(id);
    for (const [id, entry] of imports) if (entry.expiresAt + authorizationWindow <= now() && entry.view.stage !== "importing") imports.delete(id);
  }

  function importSession(id: string, bot: string, actor: string) {
    sweep();
    const session = imports.get(id);
    if (!session || session.bot !== bot || session.actor !== actor || session.account !== connected(bot)?.subject) {
      throw new PhotoFrameError(404, "This selection has expired. Open Google Photos Picker again.");
    }
    return session;
  }

  async function importPhotos(session: ImportSession) {
    const { bot, album, photos, view } = session;
    try {
      for (const item of view.photos) {
        if (item.status !== "pending" && item.status !== "failed") continue;
        try {
          if (now() >= session.expiresAt) throw new PhotoFrameError(409, "The Picker selection expired.");
          const conn = needConnection(bot);
          if (conn.subject !== session.account) break;
          const accessToken = await token(bot, conn);
          if (connected(bot)?.subject !== session.account) break;
          item.status = await google.importPhoto(accessToken, photos.find((photo) => photo.id === item.id)!, album);
        } catch {
          item.status = "failed";
        }
      }
    } finally {
      manifests.delete(JSON.stringify([bot, session.account, album]));
      view.stage = "complete";
      runningImports--;
    }
  }

  return {
    status(bot: string, canConfigure: boolean): PhotoFrameStatus {
      const conn = connected(bot);
      return { available: Boolean(config), connected: Boolean(conn), canConfigure, albumId: conn?.albumId ?? null };
    },

    startAuth(bot: string, actor: string) {
      const credentials = needConfig();
      sweep();
      for (const [id, pending] of authorizations) if (pending.bot === bot) authorizations.delete(id);
      if (authorizations.size >= 64) throw new PhotoFrameError(429, "Try connecting Google Photos again shortly.");
      const state = newId();
      const verifier = newId();
      authorizations.set(state, { bot, actor, verifier, expiresAt: now() + authorizationWindow });
      return { id: state, url: google.authorization(credentials, state, createHash("sha256").update(verifier).digest("base64url")) };
    },

    callback(params: URLSearchParams) {
      sweep();
      const state = params.get("state");
      const pending = state ? authorizations.get(state) : undefined;
      if (!pending || pending.result || pending.redeeming) return false;
      const code = params.get("code");
      pending.result = code && code.length <= 4096 && !params.has("error") ? { code } : { denied: true };
      return true;
    },

    async finishAuth(bot: string, actor: string, id: string) {
      sweep();
      const pending = authorizations.get(id);
      if (!pending || pending.bot !== bot || pending.actor !== actor) {
        throw new PhotoFrameError(404, "Google sign-in expired. Connect again.");
      }
      if (!pending.result) return { connected: false };
      if ("denied" in pending.result) {
        authorizations.delete(id);
        throw new PhotoFrameError(409, "Google Photos sign-in was canceled.");
      }
      const { code } = pending.result;
      pending.result = undefined;
      pending.redeeming = true;
      try {
        const credentials = needConfig();
        const grant = await google.exchange(credentials, code, pending.verifier);
        const identity = await google.identity(grant.access_token);
        if (authorizations.get(id) !== pending || now() >= pending.expiresAt) {
          throw new PhotoFrameError(409, "Google sign-in expired. Connect again.");
        }
        const current = connected(bot);
        const same = current?.subject === identity.sub;
        const refresh = grant.refresh_token ?? (same ? current?.refresh : undefined);
        if (!refresh) throw new PhotoFrameError(409, "Google did not approve ongoing access. Connect again.");
        save(bot, { clientId: credentials.clientId, subject: identity.sub, refresh, albumId: same ? current.albumId : null });
        tokens.set(bot, { refresh, token: Promise.resolve({ value: grant.access_token, expiresAt: now() + Math.max(0, grant.expires_in - 30) * 1000 }) });
        return { connected: true };
      } finally {
        authorizations.delete(id);
      }
    },

    async configure(bot: string, actor: string, input: unknown): Promise<unknown> {
      const parsed = z.discriminatedUnion("action", [
        z.object({ action: z.literal("connect") }),
        z.object({ action: z.literal("resume") }),
        z.object({ action: z.literal("cancel"), id: opaque }),
        z.object({ action: z.literal("finish"), id: opaque }),
        z.object({ action: z.literal("albums") }),
        z.object({ action: z.literal("create"), title: z.string().trim().min(1).max(120) }),
        z.object({ action: z.literal("preview"), albumId: opaque }),
        z.object({ action: z.literal("clear-preview") }),
        z.object({ action: z.literal("save"), albumId: opaque.nullable() }),
        z.object({ action: z.literal("pick"), albumId: opaque }),
        z.object({ action: z.literal("selection"), id: opaque }),
        z.object({ action: z.literal("import"), id: opaque }),
      ]).safeParse(input);
      if (!parsed.success) throw new PhotoFrameError(400, "Invalid photo frame request.");
      const op = parsed.data;
      if (op.action === "resume") {
        sweep();
        for (const [id, pending] of authorizations) {
          if (pending.bot === bot && pending.actor === actor && !pending.redeeming) {
            const challenge = createHash("sha256").update(pending.verifier).digest("base64url");
            return { auth: { id, url: google.authorization(needConfig(), id, challenge) } };
          }
        }
        const active = [...imports.entries()].reverse().find(([, session]) =>
          session.bot === bot && session.actor === actor && session.account === connected(bot)?.subject
          && (session.view.stage === "importing" || session.expiresAt > now()));
        if (active) {
          const [id, session] = active;
          return { picker: { id, url: session.pickerUrl, pollMs: session.view.pollMs }, albumId: session.album, selection: session.view };
        }
        return {};
      }
      if (op.action === "cancel") {
        const pending = authorizations.get(op.id);
        if (pending?.bot === bot && pending.actor === actor) authorizations.delete(op.id);
        const session = imports.get(op.id);
        if (session?.bot === bot && session.actor === actor && session.view.stage !== "importing") imports.delete(op.id);
        return {};
      }
      if (op.action === "connect") return this.startAuth(bot, actor);
      if (op.action === "finish") return this.finishAuth(bot, actor, op.id);

      const previewKey = JSON.stringify([bot, actor]);
      if (op.action === "clear-preview") {
        previews.delete(previewKey);
        return {};
      }
      const conn = needConnection(bot);
      if (op.action === "save" && op.albumId === null) {
        previews.delete(previewKey);
        save(bot, { ...conn, albumId: null });
        return { albumId: null };
      }
      if (op.action === "import") {
        const session = importSession(op.id, bot, actor);
        if (session.expiresAt <= now() && session.view.stage !== "importing") {
          throw new PhotoFrameError(409, "The Picker selection expired. Choose the remaining photos again.");
        }
        if (!session.photos.length || session.view.stage === "picking") {
          throw new PhotoFrameError(409, "Choose photos in Google Photos first.");
        }
        if (session.view.stage === "importing") return session.view;
        if (runningImports >= 2) throw new PhotoFrameError(429, "Another photo import is running. Try again shortly.");
        runningImports++;
        session.view.stage = "importing";
        void importPhotos(session);
        return session.view;
      }
      if (op.action === "preview") {
        previews.delete(previewKey);
        const photos = await listPhotos(bot, conn, op.albumId);
        if (connected(bot)?.subject !== conn.subject) throw new PhotoFrameError(409, "The Google Photos account changed.");
        sweep();
        if (previews.size >= 128) previews.delete(previews.keys().next().value!);
        previews.set(previewKey, { subject: conn.subject, album: op.albumId, expiresAt: now() + 5 * 60_000 });
        return { albumId: op.albumId, photos: photos.map((photo) => photo.id) };
      }

      const accessToken = await token(bot, conn);
      if (op.action === "albums") return { albums: await google.albums(accessToken) };
      if (op.action === "create") return google.createAlbum(accessToken, op.title);
      if (op.action === "save") {
        const album = await google.album(accessToken, op.albumId!);
        const current = needConnection(bot);
        if (current.subject !== conn.subject) throw new PhotoFrameError(409, "The Google Photos account changed. Choose an album again.");
        previews.delete(previewKey);
        save(bot, { ...current, albumId: album.id });
        return { albumId: album.id };
      }
      if (op.action === "pick") {
        sweep();
        if (imports.size >= 64) throw new PhotoFrameError(429, "Try opening Google Photos Picker again shortly.");
        const album = await google.album(accessToken, op.albumId);
        const session = await google.startPicker(accessToken);
        const picker = new URL(session.pickerUri ?? "");
        const expiresAt = Date.parse(session.expireTime ?? "");
        if (picker.origin !== "https://photos.google.com" || picker.username || picker.password || !Number.isFinite(expiresAt) || expiresAt <= now()) {
          throw new PhotoFrameError(502, "Google Photos did not provide a valid Picker session.");
        }
        const id = newId();
        const pollMs = pollingDelay(session.pollingConfig?.pollInterval);
        imports.set(id, {
          bot, actor, account: conn.subject, album: album.id, googleId: session.id, pickerUrl: picker.href, expiresAt,
          nextPollAt: now() + pollMs, pollUntil: pollDeadline(session.pollingConfig?.timeoutIn, expiresAt, now()),
          view: { id, stage: "picking", pollMs, photos: [] }, photos: [],
        });
        return { id, url: picker.href, pollMs };
      }

      const session = importSession(op.id, bot, actor);
      if (session.view.stage !== "picking") return session.view;
      if (now() >= session.pollUntil) throw new PhotoFrameError(409, "Photo picking timed out. Open Google Photos Picker again.");
      if (session.nextPollAt > now()) return session.view;
      session.nextPollAt = now() + (session.view.pollMs ?? 4000);
      const status = await google.pickerStatus(accessToken, session.googleId);
      if (!status.mediaItemsSet) {
        session.view.pollMs = pollingDelay(status.pollingConfig?.pollInterval);
        session.nextPollAt = now() + session.view.pollMs;
        session.pollUntil = Math.min(session.pollUntil, pollDeadline(status.pollingConfig?.timeoutIn, session.expiresAt, now()));
        return session.view;
      }
      const selected = await google.selection(accessToken, session.googleId);
      session.photos = [...new Map(selected.filter(supportsPhotoImport).map((photo) => [photo.id, photo])).values()].slice(0, 20);
      session.view = {
        id: op.id, stage: "ready",
        photos: session.photos.map(({ id, mediaFile }, index) => ({ id, name: mediaFile.filename?.slice(0, 200) || `Photo ${index + 1}`, status: "pending" })),
      };
      return session.view;
    },

    async snapshot(bot: string): Promise<PhotoFrameSnapshot> {
      const conn = connected(bot);
      if (!conn?.albumId) return { albumId: null, photos: [] };
      const photos = await listPhotos(bot, conn, conn.albumId);
      const current = connected(bot);
      if (current?.subject !== conn.subject || current.albumId !== conn.albumId) return { albumId: null, photos: [] };
      return { albumId: conn.albumId, photos: photos.map((photo) => photo.id) };
    },

    async image(bot: string, mediaId: string, albumId: string, previewActor?: string) {
      const conn = needConnection(bot);
      const validSelection = () => {
        const current = connected(bot);
        if (current?.subject !== conn.subject) return false;
        if (previewActor === undefined) return current.albumId === albumId;
        const preview = previews.get(JSON.stringify([bot, previewActor]));
        return preview?.subject === conn.subject && preview.album === albumId && preview.expiresAt > now();
      };
      if (!validSelection()) throw new PhotoFrameError(404, "This photo is outside the selected album.");
      const photo = (await listPhotos(bot, conn, albumId)).find((item) => item.id === mediaId);
      if (!photo || !validSelection()) throw new PhotoFrameError(404, "This photo is outside the selected album.");
      const response = await google.display(photo, previewActor !== undefined);
      if (!validSelection()) {
        await response.body?.cancel();
        throw new PhotoFrameError(404, "The selected album changed.");
      }
      return response;
    },
  };
}

function durationMs(value?: string) {
  return value && /^\d+(?:\.\d+)?s$/.test(value) ? Number(value.slice(0, -1)) * 1000 : undefined;
}

function pollingDelay(value?: string) {
  return Math.max(1000, durationMs(value) ?? 4000);
}

function pollDeadline(timeout: string | undefined, expiresAt: number, now: number) {
  const milliseconds = durationMs(timeout);
  return milliseconds === undefined ? expiresAt : Math.min(expiresAt, now + milliseconds);
}

export type PhotoFrameService = ReturnType<typeof createPhotoFrameService>;
