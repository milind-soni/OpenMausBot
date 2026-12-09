import { announcementStore } from "../announcements/feed.ts";
import { promptsFlagStore } from "../announcements/prompts.ts";
import { releaseNotesStore } from "../announcements/release-notes.ts";
import { threadRowsFlagStore } from "../thread-rows/flag.ts";
import { threadRowsEnvOff } from "../thread-rows-switch.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const ANNOUNCEMENTS_PATH = "/api/announcements";

/** GET /api/announcements: the project's announcement cards whose time has not passed, and when their file last changed
 * (`updatedAt`, the date Announcements gives a card without `starts`), with the notes of the latest releases
 * (`releases`, newest first), for every signed-in page alike (request-auth.ts lets a Team Cloud's members read it). Each
 * page decides for itself which card, if any, it shows. `prompts` says which upgrade prompts this server lets its pages show
 * (announcements/prompts.ts; its copy is the one file this ask waits a moment for when it is past its hour). Asking refreshes this server's copies when they are an hour old;
 * it never fails for want of the network. */
export const announcementRoutes: RouteHandler = async ({ res, path, method, json }) => {
  if (path !== ANNOUNCEMENTS_PATH) return PASS;
  if (method !== "GET") return json(res, 405, { error: "Use GET." });
  const store = announcementStore();
  const notes = releaseNotesStore();
  // The thread-rows flag rides on the same ask (besides its own hourly one); never with OMB_THREAD_ROWS=off, which it
  // cannot change.
  const prompts = promptsFlagStore();
  const [cards] = await Promise.all([store.cardsForPage(), notes.ready(), prompts.ready(), threadRowsEnvOff() ? undefined : threadRowsFlagStore().ready()]);
  return json(res, 200, store.disabled ? { cards, disabled: true } : { cards, updatedAt: store.current().updatedAt, releases: notes.releases(), prompts: prompts.switches() });
};
