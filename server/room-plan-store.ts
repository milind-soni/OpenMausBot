import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

const PAGE_LIMIT = 4_096;
const HANDOFF_LIMIT = 2_048;
const SUMMARY_LIMIT = 600;
const MAX_PAGES = 24;
const PROMPT_LIMIT = 1_200;
const PROMPT_SUMMARY_LIMIT = 300;
const PAGE_INDEX_FALLBACK = "Use room_plan action=list for the complete page index.";

type Actor = { id: string; name: string };
type UpdatedBy = { bot_id: string; name: string };
type PageKind = "plan" | "handoff";

export type RoomPlanPage = {
  slug: string;
  title: string;
  kind: PageKind;
  revision: string;
  bytes: number;
  updated_at: string;
  updated_by: UpdatedBy;
  continues_from?: string;
  continued_by?: string;
};

type Manifest = {
  version: 1;
  summary: string;
  summary_revision: string;
  summary_updated_by?: UpdatedBy;
  pages: RoomPlanPage[];
};

export type RoomPlanResult = { status: number; body: Record<string, unknown> };

const emptyManifest = (): Manifest => ({ version: 1, summary: "", summary_revision: "", pages: [] });
const validSlug = (slug: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug);
const text = (value: unknown) => typeof value === "string" ? value : "";
const characters = (value: string) => [...value].length;
const byteClip = (value: string, limit: number) => {
  if (limit <= 0) return "";
  if (Buffer.byteLength(value) <= limit) return value;
  let out = "";
  for (const char of value) {
    if (Buffer.byteLength(out + char) > limit - Buffer.byteLength("…")) break;
    out += char;
  }
  return `${out}…`;
};

export function createRoomPlanStore(deps: {
  dataDir: string;
  redact(text: string, botId: string): string;
  now?: () => number;
}) {
  const queues = new Map<string, Promise<unknown>>();
  const pendingRemovals = new Set<string>();
  const pendingDiscards = new Set<string>();
  const root = (groupId: string) => join(deps.dataDir, "room-plans", encodeURIComponent(groupId));
  const manifestPath = (groupId: string) => join(root(groupId), "manifest.json");
  const pagePath = (groupId: string, slug: string, revision: string) => join(root(groupId), "pages", `${slug}.${revision}.md`);
  const readManifest = (groupId: string): Manifest => {
    const path = manifestPath(groupId);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Manifest : emptyManifest();
  };
  const discardFile = (path: string) => {
    try { rmSync(path, { force: true }); pendingDiscards.delete(path); } catch { pendingDiscards.add(path); }
  };
  const retryDiscards = () => { for (const path of pendingDiscards) discardFile(path); };
  const retryRemovals = () => {
    for (const groupId of pendingRemovals) {
      try { rmSync(root(groupId), { recursive: true, force: true }); pendingRemovals.delete(groupId); } catch {}
    }
  };
  const content = (groupId: string, page: RoomPlanPage) => readFileSync(pagePath(groupId, page.slug, page.revision), "utf8");
  const publicPage = (page: RoomPlanPage) => ({ ...page, updated_by: { ...page.updated_by } });
  const snapshot = (groupId: string) => {
    retryRemovals();
    retryDiscards();
    const manifest = readManifest(groupId);
    return {
      summary: manifest.summary,
      summary_revision: manifest.summary_revision,
      ...(manifest.summary_updated_by ? { summary_updated_by: { ...manifest.summary_updated_by } } : {}),
      pages: manifest.pages.map(publicPage),
    };
  };
  const saveManifest = (groupId: string, manifest: Manifest) => {
    mkdirSync(join(root(groupId), "pages"), { recursive: true, mode: 0o700 });
    writeFileAtomic(manifestPath(groupId), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  };
  const savePage = (groupId: string, slug: string, revision: string, value: string) => {
    mkdirSync(join(root(groupId), "pages"), { recursive: true, mode: 0o700 });
    writeFileAtomic(pagePath(groupId, slug, revision), value, { mode: 0o600 });
  };
  const discardPage = (groupId: string, slug: string, revision: string) => discardFile(pagePath(groupId, slug, revision));
  const discardUnpublished = (groupId: string, slug: string, revision: string) => {
    try { if (!readManifest(groupId).pages.some((page) => page.slug === slug && page.revision === revision)) discardPage(groupId, slug, revision); } catch {}
  };
  const commit = (groupId: string, manifest: Manifest, slug: string, revision: string) => {
    try { saveManifest(groupId, manifest); } catch (error) { discardUnpublished(groupId, slug, revision); throw error; }
  };
  const stamp = (actor: Actor) => ({ updated_at: new Date((deps.now ?? Date.now)()).toISOString(), updated_by: { bot_id: actor.id, name: actor.name } });
  const conflict = (page: RoomPlanPage, value: string): RoomPlanResult => ({
    status: 409,
    body: { error: "This page changed after you read it. Merge your changes into the returned content and retry with base_revision set to the returned current_revision.", conflict: true,
      current_revision: page.revision, content: value, updated_by: { ...page.updated_by } },
  });
  const execute = (groupId: string, actor: Actor, input: Record<string, unknown>): RoomPlanResult => {
    const action = text(input.action);
    const manifest = readManifest(groupId);
    if (action === "list") return { status: 200, body: snapshot(groupId) };
    if (action === "summary") {
      const summary = deps.redact(text(input.summary), actor.id).trim();
      if (characters(summary) > SUMMARY_LIMIT) return { status: 400, body: { error: `summary must be at most ${SUMMARY_LIMIT} characters.` } };
      const base = text(input.base_revision);
      if (base !== manifest.summary_revision) return { status: 409, body: { error: "The summary changed after you read it.", conflict: true,
        current_revision: manifest.summary_revision, summary: manifest.summary, ...(manifest.summary_updated_by ? { updated_by: manifest.summary_updated_by } : {}) } };
      manifest.summary = summary;
      manifest.summary_revision = randomUUID();
      manifest.summary_updated_by = stamp(actor).updated_by;
      saveManifest(groupId, manifest);
      return { status: 200, body: snapshot(groupId) };
    }
    const slug = text(input.slug).trim();
    if (!validSlug(slug)) return { status: 400, body: { error: "slug must be 1-64 lowercase letters, digits or hyphens and start with a letter or digit." } };
    if (deps.redact(slug, actor.id) !== slug) return { status: 400, body: { error: "slug must not contain a secret; name the page something else." } };
    const page = manifest.pages.find((candidate) => candidate.slug === slug);
    if (action === "read") {
      if (!page) return { status: 404, body: { error: `No plan page named ${slug}.` } };
      return { status: 200, body: { ...publicPage(page), content: content(groupId, page) } };
    }
    if (action === "append") {
      if (!page) return { status: 404, body: { error: `No plan page named ${slug}.` } };
      const addition = deps.redact(text(input.content), actor.id).trim();
      if (!addition) return { status: 400, body: { error: "append needs content." } };
      const current = content(groupId, page);
      const next = `${current}${current ? "\n\n" : ""}${addition}`;
      const limit = page.kind === "handoff" ? HANDOFF_LIMIT : PAGE_LIMIT;
      if (Buffer.byteLength(next) > limit) return { status: 400, body: { error: `${page.kind} pages are limited to ${limit} UTF-8 bytes; split it into a linked part 2.`, current_revision: page.revision, content: current } };
      const revision = randomUUID(), previous = { ...page };
      savePage(groupId, slug, revision, next);
      Object.assign(page, { revision, bytes: Buffer.byteLength(next), ...stamp(actor) });
      commit(groupId, manifest, slug, revision);
      discardPage(groupId, slug, previous.revision);
      return { status: 200, body: { ...publicPage(page), content: next } };
    }
    if (action !== "write") return { status: 400, body: { error: "room_plan action must be list, read, write, append or summary." } };
    const value = deps.redact(text(input.content), actor.id).trim();
    const title = deps.redact(text(input.title), actor.id).trim();
    const kind = input.kind === undefined ? "plan" : text(input.kind);
    if (!title || characters(title) > 120) return { status: 400, body: { error: "title must be 1-120 characters." } };
    if (kind !== "plan" && kind !== "handoff") return { status: 400, body: { error: "kind must be plan or handoff." } };
    if (!value) return { status: 400, body: { error: "write needs content." } };
    const limit = kind === "handoff" ? HANDOFF_LIMIT : PAGE_LIMIT;
    if (Buffer.byteLength(value) > limit) return { status: 400, body: { error: `${kind} pages are limited to ${limit} UTF-8 bytes; split it into a linked part 2.` } };
    const base = text(input.base_revision);
    if (page) {
      if (base !== page.revision) return conflict(page, content(groupId, page));
      if (text(input.continues_from).trim()) return { status: 400, body: { error: "continues_from is only valid when creating a page." } };
      if (kind !== page.kind) return { status: 400, body: { error: "A page's kind cannot change." } };
      const revision = randomUUID(), previous = { ...page };
      savePage(groupId, slug, revision, value);
      Object.assign(page, { title, revision, bytes: Buffer.byteLength(value), ...stamp(actor) });
      commit(groupId, manifest, slug, revision);
      discardPage(groupId, slug, previous.revision);
      return { status: 200, body: { ...publicPage(page), content: value } };
    }
    if (base) return conflict({ slug, title, kind, revision: "", bytes: 0, ...stamp(actor) }, "");
    const full = manifest.pages.length >= MAX_PAGES;
    if (full && kind !== "handoff") return { status: 409, body: { error: `A group can have at most ${MAX_PAGES} plan pages.` } };
    const continuesFrom = text(input.continues_from).trim();
    const previous = continuesFrom ? manifest.pages.find((candidate) => candidate.slug === continuesFrom) : undefined;
    if (continuesFrom && !previous) return { status: 404, body: { error: `No plan page named ${continuesFrom}.` } };
    if (previous?.continued_by) return { status: 409, body: { error: `${continuesFrom} already continues into ${previous.continued_by}.` } };
    const evicted = full ? manifest.pages.filter((candidate) => candidate.kind === "handoff" && candidate.slug !== continuesFrom)
      .reduce<RoomPlanPage | undefined>((oldest, candidate) => !oldest || candidate.updated_at < oldest.updated_at ? candidate : oldest, undefined) : undefined;
    const created: RoomPlanPage = { slug, title, kind, revision: randomUUID(), bytes: Buffer.byteLength(value), ...stamp(actor),
      ...(previous ? { continues_from: previous.slug } : {}) };
    savePage(groupId, slug, created.revision, value);
    if (previous) previous.continued_by = slug;
    if (evicted) {
      manifest.pages.splice(manifest.pages.indexOf(evicted), 1);
      for (const page of manifest.pages) {
        if (page.continues_from === evicted.slug) delete page.continues_from;
        if (page.continued_by === evicted.slug) delete page.continued_by;
      }
    }
    manifest.pages.push(created);
    commit(groupId, manifest, slug, created.revision);
    if (evicted) discardPage(groupId, evicted.slug, evicted.revision);
    return { status: 200, body: { ...publicPage(created), content: value } };
  };
  return {
    snapshot,
    call(groupId: string, actor: Actor, input: Record<string, unknown>): Promise<RoomPlanResult> {
      retryRemovals();
      retryDiscards();
      const previous = queues.get(groupId) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => execute(groupId, actor, input));
      queues.set(groupId, next);
      void next.finally(() => { if (queues.get(groupId) === next) queues.delete(groupId); }).catch(() => {});
      return next;
    },
    prompt(groupId: string, options: { tool: boolean; handoff: boolean }): string {
      const current = snapshot(groupId);
      if (!current.summary && !current.pages.length && !(options.tool && options.handoff)) return "";
      const pages = current.pages.map((page) => `${page.title} [${page.slug}]${page.kind === "handoff" ? " (handoff)" : ""}`).join("; ");
      const before = ["\n\nRoom plan (shared by every bot in this group):"];
      if (current.summary) before.push(`Summary: ${byteClip(current.summary, PROMPT_SUMMARY_LIMIT)}`);
      if (options.handoff && options.tool) before.push("Your room context is near compaction or was asked to reset. Before ending this turn, write a concise kind=handoff page with where you got to, what comes next and what must not be forgotten.");
      const after: string[] = [];
      if (options.tool) after.push("Use room_plan action=read for a page you need. Before changing one, pass the revision you read as base_revision; on conflict, merge into the returned current content. Use action=append for conflict-free additions and keep the one-paragraph summary current.");
      if (current.pages.some((page) => page.kind === "handoff") && options.tool) after.push("Read the latest handoff page when picking up work after a reset or model change.");
      const complete = [...before, ...(pages ? [`Pages: ${pages}`] : []), ...after];
      if (Buffer.byteLength(complete.join("\n")) <= PROMPT_LIMIT) return complete.join("\n");
      const pageBudget = PROMPT_LIMIT - Buffer.byteLength([...before, PAGE_INDEX_FALLBACK, ...after].join("\n")) - Buffer.byteLength("Pages: \n");
      const index = byteClip(pages, pageBudget);
      return [...before, ...(index ? [`Pages: ${index}`] : []), PAGE_INDEX_FALLBACK, ...after].join("\n");
    },
    removeGroup(groupId: string) { pendingRemovals.add(groupId); retryRemovals(); },
  };
}

export type RoomPlanStore = ReturnType<typeof createRoomPlanStore>;
