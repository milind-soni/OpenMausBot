// Where the person is comes from where the turn came from, never from asking them: a send one of the owner's phones made
// is the phone's, the person at the computer works the usual way, and a run nobody typed is unattended. Shared servers
// and other people's sessions get no phone.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { CloudLendingTurn } from "../cloud-lending.ts";
import { splitSessionPrompt, type PromptSplitReceipt } from "../drivers/prompt-split.ts";
import { PHONE_PLACE_PROMPT } from "../phones/instructions.ts";
import { NotificationInbox } from "../phones/notifications.ts";
import type { PhoneToolsList } from "../phones/rpc.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { BotRecord } from "../store.ts";
import { buildSystemPrompt } from "../system-prompt.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ownWindowSendStarting, settingsSendStarting } from "../own-window-sends.ts";
import { personKey } from "../person-key.ts";
import { createPhones, type PhonesDeps } from "./phones.ts";

const THREAD = "thread-1";
const TURN = { botId: "chief", threadId: THREAD, generation: "gen-1" };
const PHONE_SESSION = { id: "phone-session", label: "Omkar's iPhone" } as SessionRecord;
const DESK_SESSION = { id: "desk-session", label: "Laptop" } as SessionRecord;
const session = (record: SessionRecord): RequestAuth => ({ kind: "session", session: record, via: "bearer", scopes: ["admin", "client"] });
const loopback: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const chief = { id: "chief", name: "MausBot", color: "teal", chiefOfStaff: true } as BotRecord;

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

function world(overrides: Partial<PhonesDeps> = {}) {
  const dir = overrides.dataDir ?? mkdtempSync(join(tmpdir(), "omb-phones-host-"));
  dirs.push(dir);
  // The owner's iPhone, paired as a session, allowing Calendar.
  writeFileSync(join(dir, "phones.json"), JSON.stringify({ version: 1, phones: [{
    key: `session:${PHONE_SESSION.id}`, owner: "owner", registeredAt: 1, seen: Date.now(), lastUsedAt: null,
    registration: { installId: "install-0001", name: "Omkar's iPhone", platform: "ios", appVersion: "1.6.0", timeZone: "Asia/Kolkata", capabilities: { calendar: "full" } },
  }] }));
  const lines: Array<{ id: string; role: string; sendId?: string; sender?: { id: string } }> = [];
  const requests = new Map<string, { messageId?: string; automation?: unknown; origin?: { kind: string } }>();
  const phones = createPhones({
    dataDir: dir, shared: false, cloudHome: false, cloudOwnerKey: null, loopbackTrust: "owner", sharedMembership: () => false,
    store: { messagesFor: () => lines, bot: () => chief, groupByThread: () => undefined, appendMessage: () => {} } as unknown as PhonesDeps["store"],
    sessions: { list: () => [], isLive: () => true, onSessionRevoked: () => () => {} }, routines: () => null, ownerOrAdmin: (auth) => auth.scopes.includes("admin"), cloudOwnerSession: () => false,
    cloudLendingRefusal: () => null,
    cloudLendingTurn: () => ({ thread: lines, request: { ...requests.get(THREAD), generations: new Set([TURN.generation]) }, generation: TURN.generation, starters: [], reportsFromOthers: false,
      ownerPerson: () => true, cardAnswerer: () => undefined, routineRun: () => null }) as unknown as CloudLendingTurn,
    originIsUser: () => true, request: (threadId) => requests.get(threadId), nudge: () => {}, mint: () => "turn-token",
    harnessUrl: "http://127.0.0.1:1", active: () => true,
    ...overrides,
  });
  /** A person's line in the thread and the direct request it starts. */
  const send = (sendId: string, request: { automation?: unknown; origin?: { kind: string } } = { origin: { kind: "user" } }, sender?: string) => {
    const id = `line-${lines.length + 1}`;
    lines.push({ id, role: "user", sendId, ...(sender ? { sender: { id: sender } } : {}) });
    requests.set(THREAD, { messageId: id, ...request });
  };
  return { phones, send, lines, dir };
}

it("an unpaired phone takes the notifications it shared with it", () => {
  const { phones, dir } = world();
  const file = join(dir, "phone-notifications.json");
  new NotificationInbox(file).add("companion:d1", "owner", "Pixel", []);
  const again = world({ dataDir: dir }).phones;
  again.forgetShared("companion:d1");
  expect(new NotificationInbox(file).enabled("owner")).toBe(false);
  phones.close(); again.close();
});

describe("where the person is", () => {
  it("a send from the owner's phone is the phone's; the same words typed at the computer stay at the computer", () => {
    const { phones, send } = world();
    // The phone's send: its id was noted when the phone made it.
    send(phones.sendIdFor(session(PHONE_SESSION)));
    expect(phones.place(THREAD, true)).toBe("phone");
    // At the computer (this machine, or a paired laptop that is no phone): the usual way, never the phone's place.
    send(phones.sendIdFor(loopback));
    expect(phones.place(THREAD, true)).toBe("computer");
    send(phones.sendIdFor(session(DESK_SESSION)));
    expect(phones.place(THREAD, true)).toBe("computer");
    // A send id the computer chose itself is not the phone's, though a phone made one before.
    send("desk-send-000000000001");
    expect(phones.place(THREAD, true)).toBe("computer");
    phones.noteSend("phone-send-00000000001");
    send("phone-send-00000000001");
    expect(phones.place(THREAD, true)).toBe("phone");
  });

  it("a turn nobody typed is unattended, whatever line it answers", () => {
    const { phones, send } = world();
    send("desk-send-000000000002", { automation: { routineId: "r1" }, origin: { kind: "user" } });
    expect(phones.place(THREAD, true)).toBe("unattended");
    send("desk-send-000000000003", { origin: { kind: "outside" } });
    expect(phones.place(THREAD, true)).toBe("unattended");
    send("desk-send-000000000004");
    expect(phones.place(THREAD, false)).toBe("unattended");
    expect(phones.place("no-such-thread", true)).toBe("unattended");
  });

  it("a mounted turn is told where the person is, and no place asks them to choose", () => {
    const { phones, send } = world();
    send(phones.sendIdFor(loopback));
    for (const place of ["phone", "computer", "unattended"] as const) {
      const [device, where] = phones.promptParts(chief, { mounted: true, offered: true, turn: TURN, place });
      expect(device).toMatchObject({ id: "device", label: "Phone", text: expect.stringContaining("Omkar's iPhone is an iPhone; this bot may use: Calendar.") });
      expect(where).toEqual({ id: "device-place", label: "Where the person is", text: PHONE_PLACE_PROMPT[place] });
    }
    for (const text of Object.values(PHONE_PLACE_PROMPT)) {
      expect(text).not.toMatch(/here or on (their|your) phone|ask (once|them|the person|whether)|\?/iu);
    }
    expect(PHONE_PLACE_PROMPT.computer).toContain("only when they name the phone; otherwise do it here.");
    expect(PHONE_PLACE_PROMPT.phone).toContain("do it on the phone with the PHONE tools");
    // Unmounted: why the owner's phone is not here, and no place at all.
    expect(phones.promptParts(chief, { mounted: false, offered: true, turn: TURN, place: "phone" })).toEqual([
      { id: "device", label: "Phone", text: expect.stringContaining("Paired: Omkar's iPhone.") },
    ]);
    expect(phones.promptParts(chief, { mounted: false, offered: false, turn: TURN, place: "phone" })).toEqual([{ id: "device", label: "Phone", text: "" }]);
  });

  it("suggests native reports only on phone turns with widgets, independently of phone app access", () => {
    const { phones, send } = world();
    send(phones.sendIdFor(loopback));
    const prompt = (place: "phone" | "computer" | "unattended", widgets: boolean, mounted = false) =>
      buildSystemPrompt("You are Kiwi.", "", phones.promptParts(chief, {
        mounted, offered: mounted, turn: TURN, place, widgets,
      }));
    const mobile = prompt("phone", true);
    expect(mobile.volatile).toContain("show_widget");
    expect(mobile.volatile).toContain("Caption then Title");
    expect(mobile.volatile).toContain("Table.Row");
    expect(mobile.volatile).toContain("show_html");
    expect(mobile.volatile).not.toContain("PHONE tools");
    expect(prompt("phone", true, true).volatile).toContain("show_widget");
    expect(prompt("phone", false).text).not.toContain("show_widget");
    for (const place of ["computer", "unattended"] as const) {
      const other = prompt(place, true);
      expect(other.stable).toBe(mobile.stable);
      expect(other.text).not.toContain("show_widget");
    }
  });

  it("keeps the phone section's sender-dependent text out of the stable half, so alternating senders do not resend the prompt", () => {
    const { phones, send } = world();
    let hook = 0;
    // What index.ts hands buildSystemPrompt for one turn: the device server is mounted on both, and the "device" part
    // carries phoneSystemPrompt on the owner's own turn and phoneWithheldPrompt on a webhook's.
    const promptFor = (sender: "person" | "webhook") => {
      if (sender === "person") send(phones.sendIdFor(loopback));
      else send(`webhook-send-${++hook}`, { automation: "webhook", origin: { kind: "outside" } });
      const mounted = Boolean(phones.integration(chief, TURN));
      return buildSystemPrompt("You are Kiwi.", "", phones.promptParts(chief, {
        mounted, offered: true, turn: TURN, place: phones.place(THREAD, sender === "person"),
      }));
    };
    let receipt: PromptSplitReceipt | null = null;
    const full: boolean[] = [];
    const firstTwo: { stable: string; volatile: string }[] = [];
    for (let turn = 0; turn < 12; turn++) {
      const built = promptFor(turn % 2 === 0 ? "person" : "webhook");
      if (turn < 2) firstTwo.push({ stable: built.stable, volatile: built.volatile });
      const split = splitSessionPrompt(built.stable, built.volatile, receipt, built.text, `turn ${turn}`, false, 8);
      receipt = split.receipt;
      full.push(split.text.startsWith(built.text));
    }
    expect(full.map((sent) => (sent ? "F" : ".")).join("")).toBe("F........F..");
    expect(firstTwo[0]!.volatile).not.toBe(firstTwo[1]!.volatile);
    expect(firstTwo[0]!.stable).toBe(firstTwo[1]!.stable);
  });
});

describe("whose phones", () => {
  it("only the owner's own requests and turns may use the desktop owner's phones", async () => {
    const { phones, send } = world();
    expect(phones.fromPhone(session(PHONE_SESSION))).toBe(true);
    expect(phones.fromPhone(session(DESK_SESSION))).toBe(false);
    expect(phones.fromPhone(loopback)).toBe(false);
    // No request this turn can prove: the server is mounted, but this turn may not call it.
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.turnOwnerRefusal(TURN)).toBe("unproven");
    expect(phones.integration(chief, TURN)).not.toBeNull();
    expect(await phones.handle({ method: "tools/call", params: { name: "PHONE_GET_LOCATION", arguments: {} } }, TURN, () => {}))
      .toMatchObject({ isError: true, structuredContent: { error: "This conversation can't use a phone: only the owner's own turns can." } });
    send(phones.sendIdFor(loopback));
    expect(phones.turnOwner(TURN)).toBe("owner");
    expect(phones.turnOwnerRefusal(TURN)).toBeNull();
    expect(phones.integration(chief, TURN)).toMatchObject({ env: { OMB_MCP_TOKEN_DEVICE: "turn-token", OMB_HARNESS_URL: "http://127.0.0.1:1" } });
    // A line from a person who holds no admin session here is not the owner's, nor is anything after it.
    send("guest-send-0000000001", { origin: { kind: "user" } }, "p_guest");
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.turnOwnerRefusal(TURN)).not.toBeNull();
    expect(phones.integration(chief, TURN)).not.toBeNull();
  });

  it("keeps the device server and tool list when a following turn may not use the phone", async () => {
    const { phones, send } = world();
    const listed = async () => (await phones.handle({ method: "tools/list" }, TURN, () => {}) as PhoneToolsList).tools.map((tool) => tool.name);
    send(phones.sendIdFor(loopback));
    const person = phones.integration(chief, TURN);
    const ownerTools = await listed();
    expect(person).not.toBeNull();
    expect(ownerTools.length).toBeGreaterThan(0);
    send("webhook-send-0000000001", { automation: "webhook", origin: { kind: "outside" } });
    expect(phones.turnOwner(TURN)).toBeNull();
    // One command, args and env for both turns: the engine stays warm. What the non-owner turn may do is per call.
    expect(phones.integration(chief, TURN)).toEqual(person);
    expect(await listed()).toEqual(ownerTools);
    expect(await phones.handle({ method: "tools/call", params: { name: "PHONE_GET_LOCATION", arguments: {} } }, TURN, () => {}))
      .toMatchObject({ isError: true, structuredContent: { error: "This conversation can't use a phone: only the owner's own turns can." } });
  });

  it("names a chat-only paired device as the only other writer, for the refusal's words only", () => {
    const chatPhone = { id: "chat-phone", email: null, scopes: ["client"] } as unknown as SessionRecord;
    const { phones, send } = world({ sessions: { list: () => [chatPhone], isLive: () => true, onSessionRevoked: () => () => {} } });
    send(phones.sendIdFor(loopback));
    expect(phones.turnOwnerRefusalWords(TURN)).toBeNull();
    // A line from the chat-only phone, then the owner asks at the computer: still refused, and the words say why.
    send("phone-send-0000000001", { origin: { kind: "user" } }, personKey(chatPhone));
    send(phones.sendIdFor(loopback));
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.turnOwnerRefusal(TURN)).toBe("someone-else");
    expect(phones.turnOwnerRefusalWords(TURN)).toBe("chat-only-device");
    // Anyone else in the thread keeps the general words.
    send("guest-send-0000000001", { origin: { kind: "user" } }, "p_guest");
    send(phones.sendIdFor(loopback));
    expect(phones.turnOwnerRefusalWords(TURN)).toBe("someone-else");
  });

  it("never tells a guest, a team member or someone signed in by email to pair again with full access", () => {
    const others = [
      { id: "guest-link", email: null, scopes: ["client"], audience: "guest" },
      { id: "member-phone", email: null, scopes: ["client"], teamRole: "member" },
      { id: "by-email", email: "ben@example.com", scopes: ["client"] },
    ] as unknown as SessionRecord[];
    for (const other of others) {
      const { phones, send } = world({ sessions: { list: () => [other], isLive: () => true, onSessionRevoked: () => () => {} } });
      // They wrote, then the owner asks at the computer.
      send("other-send-0000000001", { origin: { kind: "user" } }, personKey(other));
      send(phones.sendIdFor(loopback));
      expect(phones.turnOwnerRefusalWords(TURN), `${other.id}, then the owner`).toBe("someone-else");
      // They ask themselves.
      send("other-send-0000000002", { origin: { kind: "user" } }, personKey(other));
      expect(phones.turnOwnerRefusalWords(TURN), `${other.id} asking`).not.toBe("chat-only-device");
    }
  });

  it("a Team Cloud or hosted workspace, a server several people sign in to, and a service-trust machine get no phone", () => {
    for (const [overrides, why] of [[{ shared: true }, "shared"], [{ sharedMembership: () => true }, "shared"], [{ loopbackTrust: "service" as const }, "service"]] as const) {
      const { phones, send } = world(overrides);
      send(phones.sendIdFor(loopback));
      expect(phones.fromPhone(session(PHONE_SESSION))).toBe(true);
      expect(phones.turnOwner(TURN)).toBeNull();
      expect(phones.turnOwnerRefusal(TURN)).toBe(why);
      expect(phones.integration(chief, TURN)).toBeNull();
      expect(phones.previewParts(chief, true)).toEqual([]);
      expect(phones.promptParts(chief, { mounted: false, offered: true, turn: TURN, place: "computer" })).toEqual([{ id: "device", label: "Phone", text: "" }]);
    }
  });

  it("on a Cloud home only the owner's session holds a phone, and the lent Mac decides which turns may call it", () => {
    let refusal: ReturnType<PhonesDeps["cloudLendingRefusal"]> = null;
    const { phones } = world({ cloudHome: true, cloudOwnerKey: "owner", cloudOwnerSession: (auth) => auth.kind === "session" && auth.session.id === PHONE_SESSION.id, cloudLendingRefusal: () => refusal });
    expect(phones.turnOwner(TURN)).toBe("owner");
    refusal = "someone-else";
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.turnOwnerRefusal(TURN)).toBe("someone-else");
    // Mounted; the refused turn is told the phone is not its to use.
    expect(phones.integration(chief, TURN)).not.toBeNull();
    expect(phones.promptParts(chief, { mounted: true, offered: true, turn: TURN, place: "unattended" })).toEqual([
      { id: "device", label: "Phone", text: expect.stringContaining("Paired: Omkar's iPhone.") },
    ]);
  });
});

it("limits voice memos to personal desktop pairings or the personal Cloud owner", () => {
  const paired = { ...loopback, companionDevice: "phone" };
  const desk = world().phones;
  expect(desk.canTranscribeMemo(paired)).toBe(true);
  expect(desk.canTranscribeMemo(loopback)).toBe(false);
  expect(desk.canTranscribeMemo(session(PHONE_SESSION))).toBe(false);
  expect(world({ sharedMembership: () => true }).phones.canTranscribeMemo(paired)).toBe(false);
  expect(world({ shared: true }).phones.canTranscribeMemo(paired)).toBe(false);
  const cloud = { cloudHome: true, cloudOwnerKey: "owner", cloudOwnerSession: (a: RequestAuth) => a.kind === "session" && a.session.id === PHONE_SESSION.id };
  const home = world(cloud).phones;
  expect(home.canTranscribeMemo(session(PHONE_SESSION))).toBe(true);
  expect(home.canTranscribeMemo(session(DESK_SESSION))).toBe(false);
  expect(home.canTranscribeMemo(session({ ...PHONE_SESSION, cookieOnly: true }))).toBe(false);
  expect(home.canTranscribeMemo(paired)).toBe(false);
  expect(world({ ...cloud, shared: true }).phones.canTranscribeMemo(session(PHONE_SESSION))).toBe(false);
});

describe("settings after teammate reports", () => {
  const request = { generation: TURN.generation, kind: "person", personLine: true as const, messageId: "line-2" };
  const peer = { id: "peer", role: "user", peerAsk: { botId: "helper", name: "Helper" } };
  function setup(overrides: Partial<PhonesDeps> = {}) {
    const { phones, lines, send } = world({ request: () => request, ...overrides });
    lines.push(peer);
    const sendId = crypto.randomUUID();
    send(sendId);
    Object.assign(lines[1], { kind: "text", text: "change language" });
    return { phones, lines, sendId };
  }

  it("accepts only the desktop window's exact send and leaves phone access denied", () => {
    const { phones, lines, sendId } = setup();
    expect(phones.ownerAfterPeer(TURN)).toBe(false);
    ownWindowSendStarting(THREAD, sendId, "change language")(true);
    expect(phones.ownerAfterPeer(TURN)).toBe(true);
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.ownerAfterPeer({ ...TURN, generation: "old" })).toBe(false);
    Object.assign(lines[1], { text: "different" });
    expect(phones.ownerAfterPeer(TURN)).toBe(false);
  });

  it("checks the Cloud owner again and keeps unrelated denials", () => {
    const { phones, lines, sendId } = setup({ cloudHome: true, cloudOwnerKey: "owner", cloudLendingRefusal: () => "someone-else",
      cloudLendingTurn: () => ({ thread: lines, request: { ...request, generations: new Set([TURN.generation]) },
        generation: TURN.generation, ownerPerson: person => person === "owner", cardAnswerer: () => undefined, routineRun: () => null }) });
    lines[1].sender = { id: "owner" };
    settingsSendStarting(THREAD, sendId, "change language", "other")(true);
    expect(phones.ownerAfterPeer(TURN)).toBe(false);
    settingsSendStarting(THREAD, sendId, "change language", "owner")(true);
    expect(phones.ownerAfterPeer(TURN)).toBe(true);
    lines.push({ id: "third", role: "user", sender: { id: "other" } });
    expect(phones.ownerAfterPeer(TURN)).toBe(false);
  });

  it.each([{ kind: "handoff" }, { kind: "continuation" }, { automation: "schedule" }, { personLine: undefined }])("rejects %j", extra => {
    const { phones, sendId } = setup({ request: () => ({ ...request, ...extra }) });
    ownWindowSendStarting(THREAD, sendId, "change language")(true);
    expect(phones.ownerAfterPeer(TURN)).toBe(false);
  });

  it.each([{ ...peer, id: "later" }, { id: "guest", role: "user", sender: { id: "guest" } },
    { id: "card", role: "bot", card: { requestId: "q", answered: "yes", answeredBy: { kind: "session", person: "other" } } },
    { id: "outside", role: "bot", webhookPost: true }])("does not overlook %j", other => {
    const { phones, lines, sendId } = setup();
    ownWindowSendStarting(THREAD, sendId, "change language")(true);
    lines.push(other);
    expect(phones.ownerAfterPeer(TURN)).toBe(false);
  });

  it("allows verified single-owner signed-in sessions on a service-trust server (clean 1:1 and after teammate reports) while keeping phone tools off", () => {
    const adminSession = { id: "owner-browser", label: "Owner Chrome", scopes: ["admin", "client"] } as unknown as SessionRecord;
    const ownerId = personKey(adminSession);
    const sessions = { list: () => [adminSession], isLive: () => true, onSessionRevoked: () => () => {} };

    // Clean 1:1 conversation (no earlier peer lines) on a single-owner service-trust server.
    const cleanReq = { generation: TURN.generation, kind: "person", personLine: true as const, messageId: "line-1" };
    const clean = world({
      loopbackTrust: "service", ownServer: () => ({ admin: null }), sessions,
      request: () => cleanReq,
    });
    const cleanSendId = crypto.randomUUID();
    clean.send(cleanSendId, { origin: { kind: "user" } }, ownerId);
    Object.assign(clean.lines[0]!, { kind: "text", text: "set team avatars" });
    expect(clean.phones.ownerAfterPeer(TURN), "unverified send is rejected").toBe(false);
    settingsSendStarting(THREAD, cleanSendId, "set team avatars", ownerId)(true);
    expect(clean.phones.ownerAfterPeer(TURN)).toBe(true);
    expect(clean.phones.turnOwner(TURN), "phone tools remain off on service-trust").toBeNull();
    expect(clean.phones.integration(chief, TURN)).toBeNull();

    // Ongoing 1:1 Chief of Staff conversation after earlier teammate reports, plus sole listed admin email.
    const emailSession = { id: "email-s1", email: "owner@example.test", label: "Owner", scopes: ["admin", "client"] } as unknown as SessionRecord;
    const emailKey = personKey({ id: "", email: "owner@example.test" });
    const afterPeers = setup({
      loopbackTrust: "service", ownServer: () => ({ admin: "owner@example.test" }),
      sessions: { list: () => [emailSession], isLive: () => true, onSessionRevoked: () => () => {} },
    });
    afterPeers.lines[1]!.sender = { id: emailKey };
    settingsSendStarting(THREAD, afterPeers.sendId, "change language", emailKey)(true);
    expect(afterPeers.phones.ownerAfterPeer(TURN)).toBe(true);

    // Unsigned loopback, script tokens, chat-only sessions, wrong email, and multi-owner/shared servers stay denied.
    const loopbackService = world({ loopbackTrust: "service", ownServer: () => ({ admin: null }), sessions, request: () => cleanReq });
    const loopSendId = crypto.randomUUID();
    loopbackService.send(loopSendId, { origin: { kind: "user" } });
    Object.assign(loopbackService.lines[0]!, { kind: "text", text: "set team avatars" });
    ownWindowSendStarting(THREAD, loopSendId, "set team avatars")(true);
    expect(loopbackService.phones.ownerAfterPeer(TURN)).toBe(false);
    expect(loopbackService.phones.turnOwnerRefusalWords(TURN)).toBe("not-owner");

    const tokenSession = { id: "cli-tok", label: "CLI", scopes: ["admin", "client"], token: true } as unknown as SessionRecord;
    const tokenKey = personKey(tokenSession);
    const scripted = world({
      loopbackTrust: "service", ownServer: () => ({ admin: null }),
      sessions: { list: () => [tokenSession], isLive: () => true, onSessionRevoked: () => () => {} },
      request: () => cleanReq,
    });
    const tokSendId = crypto.randomUUID();
    scripted.send(tokSendId, { origin: { kind: "user" } }, tokenKey);
    Object.assign(scripted.lines[0]!, { kind: "text", text: "set team avatars" });
    settingsSendStarting(THREAD, tokSendId, "set team avatars", tokenKey)(true);
    expect(scripted.phones.ownerAfterPeer(TURN)).toBe(false);

    const sharedService = world({ loopbackTrust: "service", ownServer: () => null, sessions, request: () => cleanReq });
    sharedService.send(cleanSendId, { origin: { kind: "user" } }, ownerId);
    Object.assign(sharedService.lines[0]!, { kind: "text", text: "set team avatars" });
    expect(sharedService.phones.ownerAfterPeer(TURN)).toBe(false);
    expect(sharedService.phones.turnOwnerRefusalWords(TURN)).toBe("service");
  });
});
