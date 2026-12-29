import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { listenerFor } from "./sift.ts";
import { createWatchState, type WatchData } from "./state.ts";
import type { Followed, Happening, Watch, WatchedApp } from "./types.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const watch = (more: Partial<Watch> = {}): Watch => ({ id: "w1", botId: "mail-bot", threadId: "m1", app: "gmail", accountId: "ca_1", state: "on", rules: [], ...more });
const followed = (more: Partial<Followed> = {}): Followed => ({ id: "f1", botId: "scout", threadId: "s1", app: "gmail", accountId: "ca_1", subjectId: "t1", to: ["ana@x.com"], title: "Offer", startedAt: NOW - 1000, ...more });
const happening = (more: Partial<Happening> = {}): Happening => ({ eventId: "e1", app: "gmail", accountId: "ca_1", itemId: "m9", subjectId: "t1", from: "Ana <Ana@x.com>", title: "Re: Offer", preview: "Yes", at: NOW, bulk: false, ...more });
const data = (watches: Watch[], rows: Followed[]): WatchData => ({ version: 1, watches, followed: rows, items: [], checks: [], cards: [], offers: [], sent: [], botSent: [], lost: [], seen: [], gone: [], arriving: [], took: [], counts: {} });

describe("listenerFor", () => {
  it("a reply goes to the bot that sent the email, not the email bot", () => {
    expect(listenerFor(data([watch()], [followed()]), happening())).toEqual({ followed: followed() });
  });

  it("gives a reply to one listener only: the bot that wrote last", () => {
    const later = followed({ id: "f2", botId: "nova", startedAt: NOW - 10 });
    expect(listenerFor(data([watch()], [later, followed()]), happening())).toEqual({ followed: later });
  });

  it("with no conversation id, a reply is matched by sender and subject without Re: and Fwd:", () => {
    const sent = followed({ subjectId: undefined, app: "outlook", title: "Offer  for May" });
    const reply = happening({ app: "outlook", subjectId: "c9", title: "AW: Fwd: RE:  offer for may " });
    expect(listenerFor(data([], [sent]), reply)).toEqual({ followed: sent });
    const newer = { ...sent, id: "f2", startedAt: NOW - 1 };
    expect(listenerFor(data([], [sent, newer]), reply)).toEqual({ followed: newer });
    expect(listenerFor(data([], [sent]), { ...reply, from: "eve@x.com" })).toBeNull();
    expect(listenerFor(data([], [sent]), { ...reply, title: "Something else" })).toBeNull();
    expect(listenerFor(data([], [sent]), { ...reply, accountId: "ca_2" })).toBeNull();
  });

  it("without a conversation id, mail older than the bot's email is not its answer", () => {
    const sent = followed({ subjectId: undefined });
    expect(listenerFor(data([], [sent]), happening({ at: sent.startedAt - 1 }))).toBeNull();
    expect(listenerFor(data([], [sent]), happening({ at: sent.startedAt }))).toEqual({ followed: sent });
    expect(listenerFor(data([], [followed()]), happening({ at: 0 }))).toEqual({ followed: followed() });
  });

  it("blank subjects do not match each other", () => {
    expect(listenerFor(data([], [followed({ subjectId: undefined, title: "" })]), happening({ title: "Re: " }))).toBeNull();
  });

  it("does not guess by subject when the conversation is known to be another", () => {
    expect(listenerFor(data([], [followed()]), happening({ subjectId: "t2" }))).toBeNull();
  });

  it("something outside any watch has no listener", () => {
    expect(listenerFor(data([watch({ accountId: "ca_2" })], [followed({ closed: true })]), happening())).toBeNull();
    expect(listenerFor(data([], [followed({ startedAt: NOW - 31 * 24 * 60 * 60_000 })]), happening())).toBeNull();
    expect(listenerFor(data([watch({ state: "stopped" })], []), happening())).toBeNull();
    expect(listenerFor(data([watch()], []), happening())).toEqual({ watch: watch() });
  });

  it("a made-up second app works with no change to the base", () => {
    const github: WatchedApp = {
      apps: ["github"],
      tools: () => ["GITHUB_GET_A_PULL_REQUEST"],
      events: () => [{ event: "GITHUB_PULL_REQUEST_EVENT", config: {} }],
      newItem: () => "GITHUB_PULL_REQUEST_EVENT",
      happening: (event, app, accountId) => ({ eventId: event.id, app, accountId, itemId: String(event.data.id), subjectId: String(event.data.pr), from: "octo", title: "New pull request", preview: "", at: event.receivedAt, bulk: false }),
      neverNews: (one, own) => own.includes(one.from),
      sender: () => null,
      redraft: () => "a comment",
      matters: { now: "review asked", roundup: "new issues", never: "bot noise" },
      words: ["github"],
      name: () => "GitHub",
      who: (from) => from,
      line: () => "watch.card.new",
      own: async () => ({ own: [], whole: true }),
      mine: () => false,
      read: async () => ({ body: "" }),
      conversation: async () => ({ said: [], whole: true }),
      since: async () => ({ happenings: [], more: false }),
    };
    const dir = mkdtempSync(join(tmpdir(), "app-watch-"));
    const state = createWatchState(join(dir, "app-watch.json"), () => NOW);
    const row = watch({ app: "github", accountId: "gh_1", botId: "coder" });
    state.set({ ...state.get(), watches: [row] });
    const event = github.happening({ id: "e1", receivedAt: NOW, data: { id: 7, pr: 3 } }, "github", "gh_1")!;
    expect(github.neverNews(event, ["me"])).toBe(false);
    expect(listenerFor(state.get(), event)).toEqual({ watch: row });
    state.forgetBot("coder");
    expect(listenerFor(state.get(), event)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});
