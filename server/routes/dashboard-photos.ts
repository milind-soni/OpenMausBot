import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { PHOTOS_CALLBACK_PATH, PHOTO_FRAME_PLUGIN_ID } from "../../shared/dashboard-photos.ts";
import { PhotoFrameError } from "../dashboard/google-photos-api.ts";
import type { PhotoFrameService } from "../dashboard/photo-frame-service.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { UiPluginRegistry } from "../ui-plugins/registry.ts";
import { rowRate } from "../chat-apps.ts";
import { PASS, type RouteHandler } from "./table.ts";

const route = /^\/api\/bots\/([\w-]{1,128})\/dashboard\/photos(?:\/(configuration|document|image))?$/;

export function createDashboardPhotoRoutes(deps: {
  service: PhotoFrameService;
  registry: UiPluginRegistry;
  authorizeMember: (auth: RequestAuth) => boolean;
  canAccessBot: (auth: RequestAuth, bot: string) => boolean;
  canConfigure: (auth: RequestAuth, bot: string) => boolean;
}): RouteHandler {
  const rates = rowRate(60, 60_000);
  return async ({ req, res, path, method, url, auth, json, readBody }) => {
    const match = route.exec(path);
    if (!match) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const bot = match[1]!;
    const part = match[2];
    if ((auth.kind === "loopback" ? auth.trust === "service" : auth.session.moveIn)
      || !deps.authorizeMember(auth) || !deps.canAccessBot(auth, bot)) {
      return json(res, 403, { error: "Dashboard access required." });
    }

    const canConfigure = deps.canConfigure(auth, bot);
    const actor = auth.kind === "loopback" ? "local-owner" : auth.session.id;
    try {
      if (method === "GET" && part === "document") {
        const outcome = deps.registry.buildBundledDocument(PHOTO_FRAME_PLUGIN_ID);
        return outcome.ok ? json(res, 200, outcome.document) : json(res, outcome.status, { error: outcome.error });
      }
      if (method === "GET" && part === "configuration") return json(res, 200, deps.service.status(bot, canConfigure));
      if (method === "GET" && !part) return json(res, 200, await deps.service.snapshot(bot));
      if (method === "POST" && part === "configuration") {
        if (!canConfigure) return json(res, 403, { error: "Editing access is required to configure the photo frame." });
        if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
          return json(res, 415, { error: "Send a JSON request." });
        }
        if (!rates.take(`${actor}:${bot}`)) return json(res, 429, { error: "Too many photo frame requests. Try again shortly." });
        let input: unknown;
        try {
          input = await readBody(req, 8192);
        } catch (error) {
          if (typeof error === "object" && error && "status" in error && error.status === 413) {
            return json(res, 413, { error: "The photo frame request is too large." });
          }
          return json(res, 400, { error: "Invalid photo frame request." });
        }
        return json(res, 200, await deps.service.configure(bot, actor, input));
      }
      if (method === "GET" && part === "image") {
        const album = url.searchParams.get("album") ?? "";
        const id = url.searchParams.get("id") ?? "";
        const preview = url.searchParams.get("preview") === "1";
        if (!album || album.length > 1024 || !id || id.length > 1024) return json(res, 400, { error: "Invalid photo request." });
        if (preview && !canConfigure) return json(res, 403, { error: "Editing access is required to preview an album." });
        const image = await deps.service.image(bot, id, album, preview ? actor : undefined);
        const type = image.headers.get("content-type")?.split(";")[0]?.trim();
        if (!type || !/^image\/(?:jpeg|png|webp|avif|gif)$/.test(type) || !image.body) {
          await image.body?.cancel();
          throw new PhotoFrameError(502, "Google Photos returned an unsupported display image.");
        }
        res.writeHead(200, { "content-type": type, "x-content-type-options": "nosniff" });
        await pipeline(Readable.fromWeb(image.body as Parameters<typeof Readable.fromWeb>[0]), res);
        return;
      }
      return json(res, 405, { error: "Method not allowed." });
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof PhotoFrameError) return json(res, error.status, { error: error.message, code: error.code });
      return json(res, 502, { error: "Google Photos is unavailable. Try again shortly." });
    }
  };
}

export function photoFrameOAuthCallback(service: PhotoFrameService, path: string, method: string, query: URLSearchParams) {
  if (path !== PHOTOS_CALLBACK_PATH) return null;
  const accepted = method === "GET" && service.callback(query);
  return {
    status: accepted ? 200 : 400,
    text: accepted
      ? "Return to the HausMaus dashboard to finish connecting Google Photos."
      : "This Google Photos sign-in has expired. Start again from the dashboard.",
  };
}
