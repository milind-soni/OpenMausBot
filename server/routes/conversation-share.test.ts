// The routes refuse anything but a team member's own signed-in session: the server itself (a bot's loopback call, a
// service), a session the team's Admin never signed and any server that is not a team's reach nothing here.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { memberAudience, threadAudienceFrom } from "../audience.ts";
import { CONVERSATION_SHARES_FILE, createConversationShares } from "../host/conversation-shares.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { ThreadStarters } from "../thread-starters.ts";
import { createConversationSharing, type ConversationShareDeps } from "./conversation-share.ts";
import { PASS, type RouteContext } from "./table.ts";

const share = vi.fn(), add = vi.fn();
const changed = vi.fn();
const deps = (team: boolean): ConversationShareDeps => ({
  team: team ? { id: "acme", name: "Acme" } : null,
  store: () => ({ bot: () => ({ id: "scout", name: "Scout" }), taskByThread: () => ({ threadId: "t1", title: "Plan" }), messagesFor: () => [{ id: "m1" }], onChange: () => () => {} }) as never,
  shares: { get: () => undefined, share, readers: () => null, endingWith: () => [], forget: () => {} } as never,
  saves: { add, list: () => [], remove: () => "gone", personLeft: () => {} } as never,
  starter: () => undefined, audienceOf: () => "team", sees: () => true, levelOf: () => "edit", levelFor: () => "edit",
  people: () => [], nameOf: (email) => email, language: () => undefined, busy: () => false, routinesIn: () => 0, outside: () => false,
  audienceChanged: vi.fn(), changed, inbox: () => ({ keepOne: () => null }), looking: () => false, notify: vi.fn(),
  botOf: () => "scout", handTo: vi.fn(),
});

async function call(team: boolean, auth: RequestAuth, method: string, path: string, body: unknown = {}, own: Partial<ConversationShareDeps> = {}) {
  let status = 0;
  const answered = await createConversationSharing({ ...deps(team), ...own }).routes({
    req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method, auth,
    json: ((_res: unknown, code: number) => { status = code; }) as never, readBody: (async () => body) as never,
  } as RouteContext);
  return answered === PASS ? "pass" : status;
}

const member = (extra: Partial<SessionRecord> = {}): RequestAuth => ({ kind: "session", via: "bearer", scopes: ["client"],
  session: { id: "s1", email: "rui@acme.test", membershipAuthority: "team", ...extra } as SessionRecord });

describe("who reaches sharing and team memory", () => {
  const routes: Array<[string, string, unknown]> = [
    ["POST", "/api/bots/scout/tasks/t1/share", { with: "team" }],
    ["GET", "/api/bots/scout/tasks/t1/share", undefined],
    ["POST", "/api/bots/scout/memory/team", { threadId: "t1", messageId: "m1", text: "x" }],
    ["DELETE", "/api/bots/scout/memory/team/e1", undefined],
  ];

  it("refuses the server itself, as a bot's own call would come, with every scope", async () => {
    for (const [method, path, body] of routes) expect(await call(true, { kind: "loopback", scopes: ["admin", "client"] }, method, path, body), `${method} ${path}`).toBe(404);
    expect(share).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("refuses a session no team membership vouches for, and everything off a team", async () => {
    for (const [method, path, body] of routes) {
      expect(await call(true, member({ membershipAuthority: undefined }), method, path, body)).toBe(404);
      expect(await call(false, member(), method, path, body)).toBe(404);
    }
    expect(share).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("announces a shared conversation by name, so the bot's others stay out of what is sent", async () => {
    const rui = member(), person = personKey({ id: "s1", email: "rui@acme.test" });
    const shares = { get: () => undefined, share: () => ({ with: "team", owner: person, at: 1 }), readers: () => null, personLeft: () => [] } as never;
    expect(await call(true, rui, "POST", "/api/bots/scout/tasks/t1/share", { with: "team" },
      { starter: () => person, audienceOf: () => memberAudience(person), shares })).toBe(200);
    expect(changed.mock.calls).toEqual([["scout", "t1"]]);
  });

  it("leaves every other path to the routes after it", async () => {
    expect(await call(true, member(), "GET", "/api/bots/scout/memory/mine", undefined)).toBe("pass");
  });
});

describe("someone leaving while a save fails", () => {
  const [ben, ana, rui] = ["ben", "ana", "rui"].map((name) => personKey({ id: "", email: `${name}@acme.test` })) as [string, string, string];
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "share-leave-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function started() {
    const shares = createConversationShares({ dataDir: dir, team: true }), starters = new ThreadStarters(join(dir, "thread-starters.json"));
    const audienceOf = (threadId: string) => shares.audienceOf(threadId) ?? threadAudienceFrom({ room: null, starter: starters.get(threadId), markers: new Set() });
    const audienceChanged = vi.fn();
    return {
      shares, starters, audienceOf, audienceChanged,
      leave: () => createConversationSharing({ ...deps(true), shares, audienceChanged, handTo: (threadId, person) => starters.handTo(threadId, person) }).personLeft(ben),
      privateChatsOf: (person: string) => starters.threadsOf(person, 100).filter((threadId) => audienceOf(threadId) === memberAudience(person)),
    };
  }
  /** Renaming a file onto a folder fails on every system, for root too. */
  const blocked = (file: string, during: () => void) => {
    const path = join(dir, file), content = readFileSync(path);
    rmSync(path);
    mkdirSync(path);
    try { during(); } finally { rmSync(path, { recursive: true }); writeFileSync(path, content); }
  };

  const failures: Array<[string, (team: ReturnType<typeof started>) => void]> = [
    ["the shares", (team) => blocked(CONVERSATION_SHARES_FILE, () => expect(team.leave).toThrow())],
    ["the first conversation's new person", (team) => blocked("thread-starters.json", () => expect(team.leave).toThrow())],
    ["the second conversation's new person", (team) => {
      const handTo = team.starters.handTo.bind(team.starters);
      const second = vi.spyOn(team.starters, "handTo").mockImplementationOnce(handTo).mockImplementationOnce((threadId, person) => blocked("thread-starters.json", () => handTo(threadId, person)));
      expect(team.leave).toThrow();
      second.mockRestore();
    }],
  ];
  it("ends nothing while the shares can't be read, also once new ones are saved, and goes on when they can", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE), unreadable = `${file}.unreadable`;
    const before = started();
    for (const threadId of ["plan", "budget"]) before.starters.set(threadId, ben);
    before.shares.share("plan", ben, ana);
    const good = readFileSync(file);
    writeFileSync(file, "{ not a shares file");
    expect(started().leave).toThrow("can't be read");
    const sharing = started();
    sharing.shares.share("budget", ben, "team");
    expect(readFileSync(unreadable, "utf8"), "kept, not overwritten").toBe("{ not a shares file");
    expect(sharing.leave).toThrow("can't be read");
    expect(started().leave).toThrow("can't be read");
    expect(started().starters.get("plan")).toBe(ben);
    rmSync(unreadable);
    writeFileSync(file, good);
    const again = started();
    again.leave();
    expect(again.audienceOf("plan")).toBe(memberAudience(ana));
  });

  it("takes back the copy it kept once that can be read, with what was shared since", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE), unreadable = `${file}.unreadable`;
    const before = started();
    for (const threadId of ["plan", "budget"]) before.starters.set(threadId, ben);
    before.shares.share("plan", ben, ana);
    const good = readFileSync(file);
    writeFileSync(file, "{ not a shares file");
    started().shares.share("budget", ben, ana);
    writeFileSync(unreadable, good);
    const again = started();
    expect([again.shares.readers("plan"), again.shares.readers("budget"), existsSync(unreadable)]).toEqual([[ben, ana], [ben, ana], false]);
    again.leave();
    expect([again.audienceOf("plan"), started().audienceOf("budget")]).toEqual([memberAudience(ana), memberAudience(ana)]);
  });

  it("keeps the later share of a conversation when the earlier copy is repaired first", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE), good: Buffer[] = [];
    for (const [at, to] of [[1, ana], [2, "team"]] as const) {
      const { starters, shares } = started();
      starters.set("plan", ben);
      shares.share("plan", ben, to, at);
      good.push(readFileSync(file));
      writeFileSync(file, `{ broken ${at}`);
      started().shares.share(`other-${at}`, rui, ana);
    }
    const kept = (words: string) => readdirSync(dir).map((name) => join(dir, name)).find((path) => path.includes(".unreadable") && readFileSync(path, "utf8") === words)!;
    for (const at of [1, 2]) { writeFileSync(kept(`{ broken ${at}`), good[at - 1]!); started(); }
    expect(started().shares.audienceOf("plan")).toBe("team");
    expect(readdirSync(dir).some((name) => name.includes(".unreadable"))).toBe(false);
  });

  it("keeps a second file that can't be read beside the first", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE);
    for (const broken of ["{ first", "{ second"]) {
      writeFileSync(file, broken);
      const { shares } = started();
      for (const threadId of ["plan", "budget"]) shares.share(threadId, ben, ana);
    }
    const kept = readdirSync(dir).filter((name) => name.includes(".unreadable")).map((name) => readFileSync(join(dir, name), "utf8"));
    expect(kept.sort()).toEqual(["{ first", "{ second"]);
  });

  it("shares nothing more when no further copy of an unreadable file can be kept", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE);
    for (let n = 0; n < 5; n++) writeFileSync(`${file}.unreadable-${n}`, "{ older");
    writeFileSync(`${file}.unreadable`, "{ first");
    writeFileSync(file, "{ last");
    expect(() => started().shares.share("notes", rui, ana)).toThrow("no copy of it could be kept");
    expect(readFileSync(file, "utf8")).toBe("{ last");
  });

  it("keeps a repaired copy that is too big to take back, and ends nothing until then", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE), at = 1;
    writeFileSync(`${file}.unreadable`, JSON.stringify(Object.fromEntries(Array.from({ length: 50_000 }, (_, n) => [`old-${n}`, { owner: ben, with: "team", at }]))));
    writeFileSync(file, JSON.stringify({ notes: { owner: rui, with: ana, at } }));
    const { shares, leave } = started();
    expect(shares.readers("notes")).toEqual([rui, ana]);
    expect(leave).toThrow("can't be read");
    expect(Object.keys(JSON.parse(readFileSync(`${file}.unreadable`, "utf8")) as object)).toHaveLength(50_000);
  });

  it("ends nothing until every file it kept can be read, and then takes them all back", () => {
    const file = join(dir, CONVERSATION_SHARES_FILE), good: Buffer[] = [];
    for (const threadId of ["plan", "budget"]) {
      const { starters, shares } = started();
      starters.set(threadId, ben);
      shares.share(threadId, ben, ana);
      good.push(readFileSync(file));
      writeFileSync(file, `{ broken with ${threadId}`);
    }
    started().shares.share("notes", rui, ana);
    const kept = readdirSync(dir).filter((name) => name.includes(".unreadable")).sort().map((name) => join(dir, name));
    expect(kept).toHaveLength(2);
    for (const [index, path] of kept.entries()) {
      expect(started().leave, `with ${2 - index} to repair`).toThrow("can't be read");
      expect(started().starters.get("budget")).toBe(ben);
      writeFileSync(path, good[index]!);
    }
    const again = started();
    again.leave();
    expect([again.audienceOf("plan"), again.audienceOf("budget")]).toEqual([memberAudience(ana), memberAudience(ana)]);
    expect(again.shares.readers("notes"), "shared since").toEqual([rui, ana]);
    expect(readdirSync(dir).some((name) => name.includes(".unreadable"))).toBe(false);
  });

  it("names nobody new for a conversation while its handover can't be saved", () => {
    const { starters } = started();
    starters.set("plan", ben);
    blocked("thread-starters.json", () => expect(() => starters.handTo("plan", ana)).toThrow());
    expect(starters.get("plan")).toBe(ben);
  });

  it("hands over a conversation nobody was recorded for, and ends no share it can't hand over", () => {
    const team = started();
    team.shares.share("plan", ben, ana);
    expect(() => team.starters.handTo("plan", "ana@acme.test")).toThrow();
    const handTo = vi.spyOn(team.starters, "handTo").mockImplementationOnce(() => { throw new Error("not a person key"); });
    expect(team.leave).toThrow("not a person key");
    expect(team.shares.readers("plan")).toEqual([ben, ana]);
    handTo.mockRestore();
    team.leave();
    for (const after of [team, started()]) expect(after.audienceOf("plan")).toBe(memberAudience(ana));
  });

  for (const restarts of [false, true]) {
    it.each(failures)(`%s: asked again${restarts ? " after a restart" : ""}, the conversations stay with the teammate`, (_what, fail) => {
      let team = started();
      for (const threadId of ["plan", "budget", "alone"]) team.starters.set(threadId, ben);
      team.starters.set("received", rui);
      team.shares.share("plan", ben, ana);
      team.shares.share("budget", ben, ana);
      team.shares.share("received", rui, ben);
      fail(team);
      if (restarts) team = started();
      expect(team.shares.readers("plan"), "still the two of them until it is saved").toEqual([ben, ana]);
      expect(team.shares.readers("budget")).toEqual([ben, ana]);
      expect(team.audienceChanged).not.toHaveBeenCalled();

      team.leave();
      expect(team.audienceChanged.mock.calls.map(([, threadId]) => threadId)).toEqual(["plan", "budget", "received"]);
      for (const after of [team, started()]) {
        expect(after.privateChatsOf(ben)).toEqual(["alone"]);
        expect([after.audienceOf("plan"), after.audienceOf("budget"), after.audienceOf("received")]).toEqual([memberAudience(ana), memberAudience(ana), memberAudience(rui)]);
      }
    });
  }
});
