import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import { PHOTOS_CALLBACK_PATH, supportsPhotoFrameLayout } from "../../shared/dashboard-photos.ts";
import { createGooglePhotosApi } from "./google-photos-api.ts";
import { createPhotoFrameService } from "./photo-frame-service.ts";
import { createDashboardPhotoRoutes, photoFrameOAuthCallback } from "../routes/dashboard-photos.ts";
import { UiPluginRegistry } from "../ui-plugins/registry.ts";
import { json, readBody } from "../harness/http.ts";

const synthetic = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rqEAAAAASUVORK5CYII=", "base64");

it("allows photo access only for the dashboard and Google Photos layouts", () => {
  expect(supportsPhotoFrameLayout("dashboard")).toBe(true);
  expect(supportsPhotoFrameLayout("plugin:google-photos")).toBe(true);
  expect(supportsPhotoFrameLayout("plugin:notion")).toBe(false);
  expect(supportsPhotoFrameLayout(undefined)).toBe(false);
});

it("imports through OAuth and Picker, then serves only the saved album to its dashboard audience", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-photo-frame-"));
  const path = join(root, "settings.json");
  const config = { clientId: "fixture-client", clientSecret: "fixture-secret", redirectUri: `https://fixture.invalid${PHOTOS_CALLBACK_PATH}` };
  let now = Date.now();
  let hasAlbum = false;
  let hasPhoto = false;
  let failNextDisplay = false;
  const calls: string[] = [];
  const mockGoogle: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.host}${url.pathname}`);
    const headers = new Headers(init?.headers);
    if (url.host === "oauth2.googleapis.com" && url.pathname === "/token") {
      const grant = new URLSearchParams(String(init?.body));
      expect(grant.get("client_secret")).toBe("fixture-secret");
      if (grant.get("grant_type") === "authorization_code") {
        expect(grant.get("code")).toBe("fixture-code");
        expect(grant.get("code_verifier")).toMatch(/^[\w-]+$/);
      }
      return Response.json({
        access_token: "fixture-access", expires_in: 3600, refresh_token: "fixture-refresh",
        scope: ["photospicker.mediaitems.readonly", "photoslibrary.appendonly", "photoslibrary.readonly.appcreateddata"]
          .map((scope) => `https://www.googleapis.com/auth/${scope}`).join(" "),
      });
    }
    if (url.pathname === "/v1/userinfo") {
      expect(headers.get("authorization")).toBe("Bearer fixture-access");
      return Response.json({ sub: "fixture-subject" });
    }
    if (url.host === "photospicker.googleapis.com") {
      expect(headers.get("authorization")).toBe("Bearer fixture-access");
      if (url.pathname === "/v1/sessions") {
        return Response.json({
          id: "google-selection", pickerUri: "https://photos.google.com/picker/fixture",
          expireTime: new Date(now + 60_000).toISOString(), pollingConfig: { pollInterval: "2s" },
        });
      }
      if (url.pathname === "/v1/sessions/google-selection") return Response.json({ id: "google-selection", mediaItemsSet: true });
      if (url.pathname === "/v1/mediaItems") return Response.json({ mediaItems: [
        { id: "picked", type: "PHOTO", mediaFile: { filename: "fixture.png", mimeType: "image/png", baseUrl: "https://lh3.googleusercontent.com/p/picked" } },
      ] });
    }
    if (url.host === "lh3.googleusercontent.com") {
      if (url.pathname === "/p/picked=d") expect(headers.get("authorization")).toBe("Bearer fixture-access");
      else expect(url.pathname).toMatch(/^\/p\/created=w\d+-h\d+$/);
      if (failNextDisplay) {
        failNextDisplay = false;
        return new Response(new ReadableStream({
          pull(controller) { controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")); },
        }), { headers: { "content-type": "image/png" } });
      }
      return new Response(new Uint8Array(synthetic), { headers: { "content-type": "image/png" } });
    }
    if (url.host === "photoslibrary.googleapis.com") {
      expect(headers.get("authorization")).toBe("Bearer fixture-access");
      const album = { id: "album", title: "Frame" };
      if (url.pathname === "/v1/albums" && method === "POST") {
        expect(JSON.parse(String(init?.body))).toEqual({ album: { title: "Frame" } });
        hasAlbum = true;
        return Response.json(album);
      }
      if (url.pathname === "/v1/albums") return Response.json({ albums: hasAlbum ? [album] : [] });
      if (url.pathname === "/v1/albums/album" && hasAlbum) return Response.json(album);
      if (url.pathname === "/v1/uploads") {
        expect(headers.get("x-goog-upload-content-type")).toBe("image/png");
        expect(Buffer.from(init?.body as Uint8Array)).toEqual(synthetic);
        return new Response("upload-token");
      }
      if (url.pathname === "/v1/mediaItems:batchCreate") {
        expect(JSON.parse(String(init?.body))).toEqual({ albumId: "album", newMediaItems: [{ simpleMediaItem: { uploadToken: "upload-token", fileName: "fixture.png" } }] });
        hasPhoto = true;
        return Response.json({ newMediaItemResults: [{ mediaItem: { id: "created" }, status: { code: 0 } }] });
      }
      if (url.pathname === "/v1/mediaItems:search") {
        if (!hasAlbum || JSON.parse(String(init?.body)).albumId !== "album") return new Response(null, { status: 404 });
        return Response.json({ mediaItems: hasPhoto ? [{ id: "created", mimeType: "image/png", baseUrl: "https://lh3.googleusercontent.com/p/created" }] : [] });
      }
    }
    throw new Error(`Unexpected isolated provider call: ${method} ${url.origin}${url.pathname}`);
  };

  const registry = new UiPluginRegistry({ sourceRoot: fileURLToPath(new URL("../../plugins", import.meta.url)), installRoot: join(root, "plugins") });
  const create = () => createPhotoFrameService({ config, path, api: createGooglePhotosApi(mockGoogle), now: () => now });
  let service = create();
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const method = req.method!;
    const callback = photoFrameOAuthCallback(service, url.pathname, method, url.searchParams);
    if (callback) {
      res.writeHead(callback.status).end(callback.text);
      return;
    }
    const routes = createDashboardPhotoRoutes({
      service, registry,
      authorizeMember: () => req.headers["x-fixture-role"] !== "stranger",
      canAccessBot: (_, bot) => bot === "family",
      canConfigure: () => req.headers["x-fixture-role"] === "editor",
    });
    void routes({ req, res, url, path: url.pathname, method, auth: { kind: "loopback", scopes: ["admin"] }, json, readBody }).catch(() => res.writeHead(500).end());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Fixture did not open a TCP port");
    const origin = `http://127.0.0.1:${addr.port}`;
    const frame = `${origin}/api/bots/family/dashboard/photos`;
    const operation = (action: string, params: Record<string, unknown> = {}, role = "editor") => fetch(`${frame}/configuration`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-role": role }, body: JSON.stringify({ action, ...params }),
    });
    const perform = async (action: string, params?: Record<string, unknown>) => {
      const result = await operation(action, params);
      const body = await result.json();
      expect(result.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    const status = async () => (await fetch(`${frame}/configuration`)).json();
    expect(await status()).toEqual({ available: true, connected: false, canConfigure: false, albumId: null });
    expect((await operation("connect", {}, "viewer")).status).toBe(403);
    const link = z.object({ id: z.string(), url: z.string() });
    const auth = link.parse(await perform("connect"));
    expect(new URL(auth.url).searchParams.get("state")).toBe(auth.id);
    expect((await fetch(`${origin}${PHOTOS_CALLBACK_PATH}?state=wrong&code=fixture-code`)).status).toBe(400);
    expect((await fetch(`${origin}${PHOTOS_CALLBACK_PATH}?state=${auth.id}&code=fixture-code`)).status).toBe(200);
    expect(await perform("finish", { id: auth.id })).toEqual({ connected: true });
    expect((await fetch(`${origin}${PHOTOS_CALLBACK_PATH}?state=${auth.id}&code=fixture-code`)).status).toBe(400);
    expect(await perform("albums")).toEqual({ albums: [] });
    expect(await perform("create", { title: "Frame" })).toMatchObject({ id: "album" });
    const picker = link.parse(await perform("pick", { albumId: "album" }));
    expect(await perform("selection", { id: picker.id })).toMatchObject({ stage: "picking" });
    now += 2000;
    expect(await perform("selection", { id: picker.id })).toMatchObject({ stage: "ready", photos: [{ status: "pending" }] });
    expect(hasPhoto).toBe(false);
    expect(await perform("import", { id: picker.id })).toMatchObject({ stage: "importing" });
    await expect.poll(() => perform("selection", { id: picker.id })).toMatchObject({ stage: "complete", photos: [{ status: "added" }] });
    expect((await fetch(`${frame}/image?album=album&id=created&preview=1`, { headers: { "x-fixture-role": "editor" } })).status).toBe(404);
    expect(await perform("preview", { albumId: "album" })).toEqual({ albumId: "album", photos: ["created"] });
    expect((await fetch(`${frame}/image?album=album&id=created&preview=1`)).status).toBe(403);
    const preview = await fetch(`${frame}/image?album=album&id=created&preview=1`, { headers: { "x-fixture-role": "editor" } });
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(synthetic);

    expect(await perform("save", { albumId: "album" })).toEqual({ albumId: "album" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    service = create();
    expect(await (await fetch(frame)).json()).toEqual({ albumId: "album", photos: ["created"] });
    const image = await fetch(`${frame}/image?album=album&id=created`);
    expect(image.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(synthetic);
    failNextDisplay = true;
    expect((await fetch(`${frame}/image?album=album&id=created`)).status).toBe(502);
    const recovered = await fetch(`${frame}/image?album=album&id=created`);
    expect(Buffer.from(await recovered.arrayBuffer())).toEqual(synthetic);
    expect((await fetch(`${frame}/image?album=other&id=created`)).status).toBe(404);
    expect((await fetch(`${frame}/image?album=album&id=picked`)).status).toBe(404);
    expect((await fetch(`${frame}/image?album=album&id=created`, { headers: { "x-fixture-role": "stranger" } })).status).toBe(403);

    expect(await perform("save", { albumId: null })).toEqual({ albumId: null });
    expect((await fetch(`${frame}/image?album=album&id=created`)).status).toBe(404);
    expect(hasPhoto).toBe(true);
    expect(calls.filter((call) => /^DELETE|remove/i.test(call))).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
