import type { ThreadWaitTarget } from "../wait-thread.ts";
import type { ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";

import { WAIT_HOURS, WAIT_KINDS, type WaitKind } from "../../shared/waits.ts";
import type { Surface } from "../../shared/wire.ts";
import type { json as sendJson } from "../harness/http.ts";
import { expandHome } from "../wait-probes.ts";
import { WAIT_WAKE_MS, waitList, type NewWaitCondition, type WaitManager, type WaitSetBy } from "../waits.ts";
import { PASS } from "./table.ts";

const WAITS = "/api/internal/waits";
const CANCEL = "/api/internal/waits/cancel";

export const WAIT_MESSAGES = {
  notYours: "This conversation is not yours.",
  room: "Waits are made in a one-to-one chat with the person, not in a room.",
  notPerson: "A wait needs the person's own request in this chat or a verified continuation of its completed wait. Scheduled routines and outside events cannot set one. Work handed on by a bot needs the person's original request and can only create a wait.",
  handedStop: "Work handed to you by a bot can set one wait but not stop one: it ends on its own, or the person stops it.",
  serverHost: "File and program waits look at the computer MausBot runs on, and here that is a server, not the computer you work on. Use url_contains, url_missing, bot_idle or thread_idle.",
  guest: "File and program waits are only for the owner of this computer. Use url_contains, url_missing, bot_idle or thread_idle.",
  guestFollowUp: "Guests can be told when something happens, but can't set a follow-up. Make the wait without follow_up.",
  otherComputer: "You work on another computer this turn (a private desktop or a cloud desktop), and file and program waits look at the one MausBot runs on. Use url_contains, url_missing, bot_idle or thread_idle.",
  noPeer: "No bot you can reach goes by that name. Use a name or id from list_bots.",
  self: "You cannot wait for yourself to finish. Tell the person yourself when you are done.",
  noThread: "No thread you can see has that id. Use a thread id from list_threads.",
  selfThread: "You cannot wait for this chat to settle: it is busy until your turn ends. Tell the person yourself when you are done.",
  noWait: "None of your waits in this chat has that id. Use list_waits.",
  none: "You are not waiting for anything in this chat.",
  noneToCancel: "You are not waiting for anything in this chat, so there is nothing to cancel.",
} as const;

export interface WaitRequest {
  label: string; kind: WaitKind; url?: string; text?: string; path?: string; process?: string; bot?: string; thread?: string; request?: string; others?: Array<{thread: string; request?: string}>; match?: "all" | "any"; outcome?: "settled" | "succeeded"; automationId?: string; followUp?: string; hours: number;
}

const FIELD_KINDS = {
  url: ["url_contains", "url_missing"],
  text: ["url_contains", "url_missing"],
  path: ["file_exists", "file_missing", "file_changed"],
  process: ["process_running", "process_gone"],
  bot: ["bot_idle"],
  thread: ["thread_idle", "thread_settled"],
} as const satisfies Record<string, readonly WaitKind[]>;
type WaitField = keyof typeof FIELD_KINDS;
const FIELDS = Object.keys(FIELD_KINDS) as WaitField[];

/**
 * `\\host\share` or `//host/share`, with either slash, mixed or percent-encoded (`%5C`, `%2F`, `%255C`): a network path.
 * Windows would sign in to that host to check it, sending it the person's password hash.
 */
export function isNetworkPath(path: string): boolean {
  let plain = path.trim();
  for (let round = 0; round < 4 && /%(?:25|5c|2f)/i.test(plain); round++) {
    plain = plain.replace(/%(25|5c|2f)/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return /^[\\/]{2}/.test(plain);
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const absent = (value: unknown) => value === undefined || value === null;
const joinWords = (words: readonly string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const iso = (ms: number) => new Date(ms).toISOString();

export function parseWaitRequest(body: unknown, home: string): { ok: true; request: WaitRequest } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false, error }) as const;
  if (!isRecord(body)) return fail("Send a JSON object.");
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!label || label.length > 120) return fail("label: the person's words for what you wait for, up to 120 characters.");
  if (/\p{Cc}/u.test(label)) return fail("label must be a single line of plain text.");
  const kind = WAIT_KINDS.find((candidate) => candidate === body.kind);
  if (!kind) return fail(`kind is one of: ${WAIT_KINDS.join(", ")}.`);

  const needed = FIELDS.filter((field) => (FIELD_KINDS[field] as readonly WaitKind[]).includes(kind));
  if (needed.some((field) => absent(body[field]))) return fail(`${kind} needs ${needed.join(" and ")}.`);
  const stray = FIELDS.find((field) => !needed.includes(field) && !absent(body[field]));
  if (stray) return fail(`${stray} applies only to ${joinWords(FIELD_KINDS[stray])}.`);

  const request: WaitRequest = { label, kind, hours: WAIT_HOURS.default };
  const size = (field: WaitField | "follow_up", max: number, trim = false) => {
    const raw = body[field];
    const value = typeof raw === "string" ? (trim ? raw.trim() : raw) : "";
    return value.length >= 1 && value.length <= max && value.trim() ? value : null;
  };
  const lengthError = (field: string, max: number) => fail(`${field} must be 1 to ${max} characters.`);

  if (needed.includes("url")) {
    const raw = body.url;
    let parsed: URL | null = null;
    try { parsed = typeof raw === "string" && raw.length <= 2048 ? new URL(raw) : null; } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return fail("url must be an http or https address.");
    if (parsed.username || parsed.password) return fail("Put no sign-in details in the address.");
    request.url = parsed.href;
    const text = size("text", 500);
    if (text === null) return lengthError("text", 500);
    request.text = text;
  }
  if (needed.includes("path")) {
    const raw = body.path;
    if (typeof raw === "string" && isNetworkPath(raw)) return fail("path must be on this computer: a network path (\\\\server\\share or //server/share) is never checked.");
    const path = typeof raw === "string" && raw.length >= 1 && raw.length <= 1024 ? expandHome(raw, home) : "";
    if (!path || !isAbsolute(path)) return fail("path must be a full path or start with ~.");
    request.path = path;
  }
  if (needed.includes("process")) {
    const process = size("process", 256);
    if (process === null) return lengthError("process", 256);
    request.process = process;
  }
  if (needed.includes("bot")) {
    const bot = size("bot", 128, true);
    if (bot === null) return lengthError("bot", 128);
    request.bot = bot;
  }
  if (needed.includes("thread")) {
    const thread = size("thread", 128, true);
    if (thread === null) return lengthError("thread", 128);
    request.thread = thread;
  }
  if (kind === "thread_settled") {
    if (body.others !== undefined || body.match !== undefined) {
      if (!Array.isArray(body.others) || !body.others.length || body.others.length > 9) return fail("Include one to nine additional requests.");
      if (body.match !== undefined && body.match !== "any" && body.match !== "all") return fail("match must be any or all.");
      request.match = body.match === "any" ? "any" : "all";
      request.others = [];
      for (const item of body.others) {
        if (!isRecord(item) || typeof item.thread !== "string" || !/^[\w-]{1,128}$/.test(item.thread) ||
          (item.request !== undefined && (typeof item.request !== "string" || !/^[\w-]{1,128}$/.test(item.request)))) return fail("Each additional target needs a thread and optionally an exact request.");
        request.others.push({ thread: item.thread, ...(typeof item.request === "string" ? { request: item.request } : {}) });
      }
    }
    if (!absent(body.request)) {
      if (typeof body.request !== "string" || !/^[\w-]{1,128}$/.test(body.request)) return fail("request must be an exact request message id.");
      request.request = body.request;
    }
    if (!absent(body.outcome) && body.outcome !== "settled" && body.outcome !== "succeeded") return fail("outcome must be settled or succeeded.");
    request.outcome = body.outcome === "succeeded" ? "succeeded" : "settled";
  } else if (!absent(body.others) || !absent(body.match) || !absent(body.request) || !absent(body.outcome)) return fail("request and outcome apply only to thread_settled.");
  if (!absent(body.follow_up)) {
    const followUp = size("follow_up", 2000, true);
    if (followUp === null) return lengthError("follow_up", 2000);
    request.followUp = followUp;
  }
  if (!absent(body.automation_id)) {
    if (request.followUp) return fail("Choose automation_id or follow_up, not both.");
    if (typeof body.automation_id !== "string" || !/^[\w-]{1,128}$/.test(body.automation_id)) return fail("automation_id must be a saved event automation id.");
    request.automationId = body.automation_id;
  }
  if (!absent(body.hours)) {
    const hours = body.hours;
    if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > WAIT_HOURS.max) return fail(`hours is a whole number from 1 to ${WAIT_HOURS.max}.`);
    request.hours = hours;
  }
  return { ok: true, request };
}

export function waitSourceRefusal(turn: {
  owned: boolean; room: boolean; depth: number; handedOff: boolean; routineRun: boolean; outsideDriven: boolean; personStarted: boolean; guest: boolean;
  op?: "create" | "cancel"; assignmentId?: string; waitContinuation?: boolean;
  cloudHome?: boolean;
}): string | null {
  if (!turn.owned) return WAIT_MESSAGES.notYours;
  if (turn.room) return WAIT_MESSAGES.room;
  if (turn.waitContinuation && turn.routineRun && turn.depth === 0 && !turn.handedOff && !turn.guest && turn.op === "create") return null;
  // Off a Cloud a person's own request stands, whatever outside event's work runs alongside it.
  const outside = turn.outsideDriven && (turn.cloudHome !== false || !turn.personStarted);
  if (turn.routineRun || outside) return WAIT_MESSAGES.notPerson;
  if (turn.depth > 0 || turn.handedOff) {
    if (!turn.personStarted || turn.guest || !turn.assignmentId) return WAIT_MESSAGES.notPerson;
    return turn.op === "create" ? null : WAIT_MESSAGES.handedStop;
  }
  if (!(turn.personStarted || turn.guest)) return WAIT_MESSAGES.notPerson;
  return null;
}

export function handedAssignment(id: string | undefined, node: (id: string) => { id: string; parentId?: string; status: string } | undefined): string | undefined {
  const found = id ? node(id) : undefined;
  return found?.parentId !== undefined && found.status === "running" ? found.id : undefined;
}

export function hostWaitRefusal(turn: { cloudHome: boolean; hosted: boolean; guest: boolean; place: Surface | null }): string | null {
  if (turn.cloudHome || turn.hosted) return WAIT_MESSAGES.serverHost;
  if (turn.guest) return WAIT_MESSAGES.guest;
  if (turn.place === "vm" || turn.place === "cloud") return WAIT_MESSAGES.otherComputer;
  return null;
}

export function findWaitPeer(
  peers: readonly { id: string; name: string; hidden?: boolean }[],
  selfId: string,
  nameOrId: string,
): { id: string; name: string } | "self" | null {
  const wanted = nameOrId.toLowerCase();
  const match = peers.find((peer) => !peer.hidden && (peer.id === nameOrId || peer.name.toLowerCase() === wanted));
  if (!match) return null;
  return match.id === selfId ? "self" : { id: match.id, name: match.name };
}

export interface WaitRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof sendJson;
  botId: string;
  threadId: string;
  readBody: () => Promise<unknown>;
  sourceRefusal: (op: "create" | "cancel", assignmentId: string | undefined) => string | null;
  assignmentId?: () => string | undefined;
  continuationAllowed?: () => boolean;
  hostRefusal: () => string | null;
  /** A Cloud guest's turn: its follow-up would run later as the owner's, so a guest's wait only tells. */
  guest: () => boolean;
  /** Whose turn this provably is, kept on the wait it sets (wait-host.ts waitSetBy); absent or undefined, nobody's. */
  setBy?: () => WaitSetBy | undefined;
  lends?: () => boolean;
  /** The SDK tenant this turn works for. */
  tenant?: () => string | undefined;
  automationAllowed?: (id: string) => boolean;
  threadTarget?: (threadId: string, messageId?: string) => Omit<ThreadWaitTarget, "kind" | "outcome"> | null;
  peer: (nameOrId: string) => { id: string; name: string } | "self" | null;
  /** A thread this turn's bot may see, by id; "self" for the chat this turn runs in. */
  thread: (id: string) => { threadId: string; title: string } | "self" | null;
  /** Why no bot here has that name: where it lives among the person's other places, or that bots work as one place. */
  elsewhere?: (name: string) => { where: string } | { hint: string } | null;
}

/**
 * Routes for listing, making and stopping a bot's waits. `sleeps`: the home is a personal My Cloud, whose plan
 * sleeps when idle; a Team Cloud never sleeps. Work a bot handed on is read once, before the body, and must still
 * be running after the body is read and again right before the wait is stored.
 */
export function createWaitRoutes(deps: { waits: Pick<WaitManager, "create" | "list" | "cancel">; home?: () => string; cloudHome?: boolean; sleeps?: boolean; enqueueEvent?: (id: string, event: unknown) => { id: string } }) {
  const home = deps.home ?? homedir;
  return async (ctx: WaitRouteContext): Promise<typeof PASS | void> => {
    const { res, json } = ctx;
    const here = () => deps.waits.list(ctx.botId).filter((wait) => wait.threadId === ctx.threadId);
    if (ctx.method === "POST" && ctx.path === "/api/internal/automations/events") {
      const refusal = ctx.sourceRefusal("create", undefined);
      if (refusal || ctx.guest()) return void json(res, 403, { error: refusal ?? WAIT_MESSAGES.guestFollowUp });
      const body = await ctx.readBody();
      if (!isRecord(body) || typeof body.automation_id !== "string" || !ctx.automationAllowed?.(body.automation_id) || !deps.enqueueEvent) return void json(res, 403, { error: "Choose an enabled event automation belonging to this bot." });
      const { automation_id, ...event } = body;
      const run = deps.enqueueEvent(automation_id, event);
      return void json(res, 202, { text: `Event accepted as run ${run.id}. Do not poll; results appear in the automation history.` });
    }
    if (ctx.method === "GET" && ctx.path === WAITS) {
      if (ctx.sourceRefusal("create", undefined) === WAIT_MESSAGES.notYours) return void json(res, 403, { error: WAIT_MESSAGES.notYours });
      const mine = here();
      return void json(res, 200, { text: mine.length ? waitList(mine) : WAIT_MESSAGES.none });
    }
    if (ctx.method !== "POST" || (ctx.path !== WAITS && ctx.path !== CANCEL)) return PASS;

    const assignmentId = ctx.assignmentId?.();
    const continuation = ctx.continuationAllowed?.() === true;
    const refusal = ctx.sourceRefusal(ctx.path === CANCEL ? "cancel" : "create", assignmentId);
    if (refusal) return void json(res, 403, { error: refusal });
    const body = await ctx.readBody();
    if (assignmentId !== undefined && ctx.assignmentId?.() !== assignmentId) return void json(res, 403, { error: WAIT_MESSAGES.notPerson });

    if (ctx.path === CANCEL) {
      if (!here().length) return void json(res, 404, { error: WAIT_MESSAGES.noneToCancel });
      const id = isRecord(body) ? body.id : undefined;
      if (typeof id !== "string" || !id) return void json(res, 400, { error: "id: the wait id from list_waits." });
      const stopped = here().some((wait) => wait.id === id) ? deps.waits.cancel(id, ctx.botId) : null;
      if (!stopped) return void json(res, 404, { error: WAIT_MESSAGES.noWait });
      return void json(res, 200, { text: `Stopped waiting for ${stopped.label}.` });
    }

    const parsed = parseWaitRequest(body, home());
    if (!parsed.ok) return void json(res, 400, { error: parsed.error });
    const { request } = parsed;
    if ((request.followUp || request.automationId) && ctx.guest()) return void json(res, 403, { error: WAIT_MESSAGES.guestFollowUp });
    if (request.kind.startsWith("file_") || request.kind.startsWith("process_")) {
      const away = ctx.hostRefusal();
      if (away) return void json(res, 403, { error: away });
    }

    if (request.automationId && !ctx.automationAllowed?.(request.automationId)) return void json(res, 403, { error: "Choose an enabled event automation with a script belonging to this bot." });
    let condition: NewWaitCondition;
    if (request.kind === "thread_settled") {
      if (request.thread === ctx.threadId) return void json(res, 400, { error: "Choose another thread; a thread cannot wait on itself." });
      const target = ctx.threadTarget?.(request.thread!, request.request);
      if (!target) return void json(res, 403, { error: "No readable direct thread with that request. Use an exact thread and request you can access." });
      const others = [];
      const seen = new Set([JSON.stringify([target.threadId, target.messageId])]);
      for (const item of request.others ?? []) {
        if (item.thread === ctx.threadId) return void json(res, 400, { error: "Cannot wait on this thread." });
        const pin = ctx.threadTarget?.(item.thread, item.request);
        if (!pin) return void json(res, 403, { error: "No readable direct thread with that request." });
        const key = JSON.stringify([pin.threadId, pin.messageId]);
        if (seen.has(key)) return void json(res, 400, { error: "Choose distinct requests." });
        seen.add(key);
        others.push(pin);
      }
      condition = { kind: "thread_settled", ...target, outcome: request.outcome!, ...(others.length ? { others, match: request.match } : {}) };
    } else if (request.kind === "bot_idle") {
      const peer = ctx.peer(request.bot!);
      if (peer === "self") return void json(res, 400, { error: WAIT_MESSAGES.self });
      if (!peer) {
        const away = ctx.elsewhere?.(request.bot!) ?? null;
        return void json(res, 400, { error: !away ? WAIT_MESSAGES.noPeer : "where" in away ? away.where : `${WAIT_MESSAGES.noPeer} ${away.hint}` });
      }
      condition = { kind: "bot_idle", botId: peer.id, botName: peer.name };
    } else if (request.kind === "thread_idle") {
      const thread = ctx.thread(request.thread!);
      if (thread === "self") return void json(res, 400, { error: WAIT_MESSAGES.selfThread });
      if (!thread) return void json(res, 400, { error: WAIT_MESSAGES.noThread });
      condition = { kind: "thread_idle", threadId: thread.threadId, title: thread.title };
    } else if (request.kind === "url_contains" || request.kind === "url_missing") {
      condition = { kind: request.kind, url: request.url!, text: request.text! };
    } else if (request.kind === "process_running" || request.kind === "process_gone") {
      condition = { kind: request.kind, process: request.process! };
    } else {
      condition = { kind: request.kind, path: request.path! };
    }

    const result = await deps.waits.create({
      botId: ctx.botId,
      threadId: ctx.threadId,
      label: request.label,
      condition,
      ...(request.followUp ? { followUp: request.followUp } : {}),
      ...(request.automationId ? { automationId: request.automationId } : {}),
      hours: request.hours,
      ...(assignmentId ? { assignmentId } : {}),
      ...(ctx.setBy ? { setBy: ctx.setBy } : {}),
      ...(ctx.lends ? { lends: ctx.lends } : {}),
      ...(ctx.tenant ? { tenant: ctx.tenant } : {}),
      ...(assignmentId || continuation ? {
        stillAllowed: () => {
          if (assignmentId && ctx.assignmentId?.() !== assignmentId) return WAIT_MESSAGES.notPerson;
          if (continuation && (!ctx.continuationAllowed?.() || ctx.sourceRefusal("create", assignmentId))) return WAIT_MESSAGES.notPerson;
          return null;
        },
      } : {}),
    });
    if (result.state === "refused") return void json(res, result.status, { error: result.error });
    if (result.state === "already") return void json(res, 200, { text: request.followUp
      ? `${result.text}\nCarry out follow_up now in this turn: ${request.followUp}`
      : result.text });
    const { wait, note } = result;
    const then = request.followUp ? `, and you will then do what you wrote in follow_up${deps.cloudHome ? " in a run that reports in its own results chat, not this one" : ""}` : "";
    const every = WAIT_WAKE_MS / 60_000;
    const sleeps = deps.sleeps ? ` While My Cloud sleeps it wakes to check every ${every} minutes, so the message can come up to ${every} minutes late: tell the person that too.` : "";
    const text = `Waiting for ${wait.label} (wait id ${wait.id}): plain checks, no AI, until ${iso(wait.expiresAt)}. When it happens a message lands in this chat${then}.${sleeps} Tell the person in one sentence; do not keep checking yourself.`;
    return void json(res, 201, { text: note ? `${text}\n\n${note}` : text });
  };
}
