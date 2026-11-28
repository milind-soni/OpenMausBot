import { z } from "zod";
import { PHOTOS_CALLBACK_PATH } from "../../shared/dashboard-photos.ts";

const googleAuth = "https://accounts.google.com/o/oauth2/v2/auth";
const googleToken = "https://oauth2.googleapis.com/token";
const library = "https://photoslibrary.googleapis.com/v1";
const picker = "https://photospicker.googleapis.com/v1";
const scopes = [
  "openid",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
  "https://www.googleapis.com/auth/photoslibrary.appendonly",
  "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata",
];

export class PhotoFrameError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = "photo_frame_unavailable") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface PhotosOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function photosOAuthConfig(env = process.env): PhotosOAuthConfig | null {
  const clientId = env.OMB_GOOGLE_PHOTOS_CLIENT_ID?.trim();
  const clientSecret = env.OMB_GOOGLE_PHOTOS_CLIENT_SECRET?.trim();
  const redirectUri = env.OMB_GOOGLE_PHOTOS_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  try {
    const url = new URL(redirectUri);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.username || url.password
      || url.search || url.hash || url.pathname !== PHOTOS_CALLBACK_PATH) return null;
    return { clientId, clientSecret, redirectUri };
  } catch {
    return null;
  }
}

const albumSchema = z.object({ id: z.string().min(1), title: z.string().min(1) });
const libraryItemSchema = z.object({ id: z.string().min(1), baseUrl: z.string(), mimeType: z.string() });
const pickerSessionSchema = z.object({
  id: z.string().min(1),
  pickerUri: z.string().optional(),
  expireTime: z.string().optional(),
  mediaItemsSet: z.boolean().default(false),
  pollingConfig: z.object({ pollInterval: z.string().optional(), timeoutIn: z.string().optional() }).optional(),
});
const pickedItemSchema = z.object({
  id: z.string().min(1), type: z.string(),
  mediaFile: z.object({ baseUrl: z.string(), mimeType: z.string(), filename: z.string().optional() }),
});
const tokenSchema = z.object({
  access_token: z.string().min(1), expires_in: z.number().positive(), refresh_token: z.string().min(1).optional(), scope: z.string().optional(),
});

export type LibraryPhoto = z.infer<typeof libraryItemSchema>;
export type PickedPhoto = z.infer<typeof pickedItemSchema>;

function providerError(status: number) {
  if (status === 401) return new PhotoFrameError(409, "Reconnect Google Photos to continue.", "reconnect_required");
  if (status === 403) return new PhotoFrameError(409, "Google Photos refused access. Check the account and its permissions.", "access_denied");
  if (status === 404) return new PhotoFrameError(404, "Google Photos could not find this album or selection.", "not_found");
  if (status === 429) return new PhotoFrameError(503, "Google Photos is busy. Try again shortly.");
  return new PhotoFrameError(502, "Google Photos could not complete the request. Try again.");
}

function googleMediaUrl(base: string, suffix: string): string {
  const url = new URL(base);
  // Media returned by Google is the only destination allowed to receive a Picker bearer token.
  if (url.protocol !== "https:" || !/^lh\d+\.googleusercontent\.com$/.test(url.hostname)
    || url.username || url.password || url.port || url.search || url.hash) {
    throw new PhotoFrameError(502, "Google Photos returned an unsupported image address.");
  }
  return url.href + suffix;
}

async function boundedImage(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) throw new PhotoFrameError(502, "Google Photos returned an empty photo.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > limit) throw new PhotoFrameError(413, "This photo is too large to import.");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (!size) throw new PhotoFrameError(502, "Google Photos returned an empty photo.");
  return bytes;
}

const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/heic", "image/heif", "image/tiff", "image/bmp"]);
export const supportsPhotoImport = (photo: PickedPhoto) => photo.type === "PHOTO" && imageTypes.has(photo.mediaFile.mimeType);

export function createGooglePhotosApi(send = fetch) {
  const request = async (url: string, init?: RequestInit) => {
    const response = await send(url, { ...init, redirect: "error", signal: AbortSignal.timeout(25_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw providerError(response.status);
    }
    return response;
  };
  const json = async <T>(schema: z.ZodType<T>, url: string, token: string, body?: unknown): Promise<T> =>
    schema.parse(await (await request(url, {
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    })).json());
  async function token(config: PhotosOAuthConfig, fields: Record<string, string>) {
    const response = await send(googleToken, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...fields }),
    });
    const payload: unknown = await response.json();
    if (!response.ok) {
      if (z.object({ error: z.literal("invalid_grant") }).safeParse(payload).success) {
        throw new PhotoFrameError(409, "Reconnect Google Photos to continue.", "reconnect_required");
      }
      throw providerError(response.status);
    }
    const result = tokenSchema.parse(payload);
    if ((fields.grant_type === "authorization_code" || result.scope)
      && !scopes.slice(1).every((scope) => result.scope?.split(/\s+/).includes(scope))) {
      throw new PhotoFrameError(409, "Connect Google Photos again and grant all photo frame permissions.", "reconnect_required");
    }
    return result;
  }
  async function all<T>(load: (page?: string) => Promise<{ items: T[]; nextPageToken?: string }>): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let page: string | undefined;
    do {
      const result = await load(page);
      items.push(...result.items);
      page = result.nextPageToken;
      if (!page) return items;
      if (seen.has(page) || seen.size >= 19) throw new PhotoFrameError(422, "This Google Photos collection is too large for the frame.");
      seen.add(page);
    } while (page);
    return items;
  }
  return {
    authorization(config: PhotosOAuthConfig, state: string, challenge: string) {
      const url = new URL(googleAuth);
      url.search = new URLSearchParams({
        client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code",
        scope: scopes.join(" "), access_type: "offline", prompt: "consent select_account",
        state, code_challenge: challenge, code_challenge_method: "S256",
      }).toString();
      return url.href;
    },
    exchange(config: PhotosOAuthConfig, code: string, verifier: string) {
      return token(config, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: config.redirectUri });
    },
    refresh(config: PhotosOAuthConfig, refreshToken: string) {
      return token(config, { grant_type: "refresh_token", refresh_token: refreshToken });
    },
    identity(token: string) {
      return json(z.object({ sub: z.string().min(1) }), "https://openidconnect.googleapis.com/v1/userinfo", token);
    },
    albums(token: string) {
      return all(async (pageToken) => {
        const query = new URLSearchParams({ pageSize: "50", ...(pageToken ? { pageToken } : {}) });
        const answer = await json(z.object({ albums: z.array(albumSchema).default([]), nextPageToken: z.string().optional() }), `${library}/albums?${query}`, token);
        return { items: answer.albums, nextPageToken: answer.nextPageToken };
      });
    },
    album(token: string, id: string) {
      return json(albumSchema, `${library}/albums/${encodeURIComponent(id)}`, token);
    },
    createAlbum(token: string, title: string) {
      return json(albumSchema, `${library}/albums`, token, { album: { title } });
    },
    async photos(token: string, albumId: string) {
      const photos = await all(async (pageToken) => {
        const answer = await json(z.object({ mediaItems: z.array(libraryItemSchema).default([]), nextPageToken: z.string().optional() }),
          `${library}/mediaItems:search`, token, { albumId, pageSize: 100, ...(pageToken ? { pageToken } : {}) });
        return { items: answer.mediaItems, nextPageToken: answer.nextPageToken };
      });
      return photos.filter((photo) => imageTypes.has(photo.mimeType));
    },
    startPicker(token: string) {
      return json(pickerSessionSchema, `${picker}/sessions`, token, { pickingConfig: { maxItemCount: "20" } });
    },
    pickerStatus(token: string, id: string) {
      return json(pickerSessionSchema, `${picker}/sessions/${encodeURIComponent(id)}`, token);
    },
    selection(token: string, sessionId: string) {
      return all(async (pageToken) => {
        const query = new URLSearchParams({ sessionId, pageSize: "50", ...(pageToken ? { pageToken } : {}) });
        return json(z.object({ mediaItems: z.array(pickedItemSchema).default([]), nextPageToken: z.string().optional() }), `${picker}/mediaItems?${query}`, token)
          .then((answer) => ({ items: answer.mediaItems, nextPageToken: answer.nextPageToken }));
      });
    },
    async display(photo: LibraryPhoto, preview: boolean) {
      const response = await request(googleMediaUrl(photo.baseUrl, preview ? "=w640-h360" : "=w1920-h1080"));
      const bytes = await boundedImage(response, 24 * 1024 * 1024);
      const type = response.headers.get("content-type");
      return new Response(bytes, { headers: type ? { "content-type": type } : {} });
    },
    async importPhoto(token: string, photo: PickedPhoto, albumId: string) {
      const source = await request(googleMediaUrl(photo.mediaFile.baseUrl, "=d"), { headers: { authorization: `Bearer ${token}` } });
      const bytes = await boundedImage(source, 24 * 1024 * 1024);
      const upload = await request(`${library}/uploads`, {
        method: "POST", body: bytes,
        headers: {
          authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
          "x-goog-upload-content-type": photo.mediaFile.mimeType, "x-goog-upload-protocol": "raw",
        },
      });
      const uploadToken = (await upload.text()).trim();
      if (!uploadToken) throw new PhotoFrameError(502, "Google Photos did not accept the upload.");
      try {
        const result = await json(z.object({
          newMediaItemResults: z.array(z.object({ mediaItem: z.object({ id: z.string().min(1) }).optional(), status: z.object({ code: z.number().optional() }).optional() })).length(1),
        }), `${library}/mediaItems:batchCreate`, token, {
          albumId, newMediaItems: [{ simpleMediaItem: { uploadToken, ...(photo.mediaFile.filename ? { fileName: photo.mediaFile.filename } : {}) } }],
        });
        const item = result.newMediaItemResults[0]!;
        if (item.mediaItem) return "added" as const;
        if (item.status?.code) return "failed" as const;
      } catch (error) {
        if (error instanceof PhotoFrameError && error.status < 500) throw error;
        return "unconfirmed" as const;
      }
      return "unconfirmed" as const;
    },
  };
}

export type GooglePhotosApi = ReturnType<typeof createGooglePhotosApi>;
