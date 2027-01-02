// With `wait` and the `version` a previous read returned, the request is held until the job changes or the wait runs out.
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { Viewer, VisibleSet } from "../bot-visibility.ts";
import { queuedChannelSends } from "../channel-queue.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import { jobView, type ConversationState, type JobScope, type JobView } from "../job-view.ts";
import { hasQueuedSteeredMessages } from "../steer-queue.ts";
import type { Store } from "../store.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** Clients ask again with the version they got. */
export const JOB_WAIT_MAX_MS = 25_000;
const RECHECK_MS = 2_000;
const SETTLE_MS = 150;

export interface JobRouteDeps {
  store: Pick<Store, "bot" | "botByThread" | "groupByThread" | "taskByThread" | "groupTaskByThread" | "onChange">;
  coordinator: Pick<Coordinator, "job" | "node" | "stopHandoff">;
  /** Why this reader may not stop work `request` handed on from this conversation (where several people write it is its
   * asker's), or null. */
  workStopRefusal?(auth: RequestAuth, threadId: string, request: HandoffView | undefined): string | null;
  recoveryPending?(threadId: string): boolean;
  groupThreadIsWorking(groupId: string, threadId: string): boolean;
  viewerFor(auth: RequestAuth): Viewer;
  visibleTo(viewer: Viewer): VisibleSet;
  /** A held read outlives its start: the session is asked again before it answers. */
  sessions: Pick<SessionRegistry, "isLive">;
  now?: () => number;
  recheckMs?: number;
}

type JobReaderDeps = Pick<JobRouteDeps, "store" | "groupThreadIsWorking" | "recoveryPending" | "now"> & { coordinator: Pick<Coordinator, "job"> };

/** The job of one conversation, as `visible` may see it; null when there is no such conversation. */
export function createJobReader(deps: JobReaderDeps) {
  const { store, coordinator } = deps;
  const now = deps.now ?? Date.now;

  const conversationOf = (threadId: string): ConversationState | null => {
    const bot = store.botByThread(threadId);
    if (bot) {
      const task = store.taskByThread(bot.id, threadId);
      return {
        kind: "bot", busy: deps.recoveryPending?.(threadId) === true || task?.busy === true || task?.activity === "working" || task?.activity === "parked.computer",
        ...(task?.activity ? { activity: task.activity } : {}), queued: hasQueuedSteeredMessages(bot.id, threadId) ? 1 : 0,
      };
    }
    const group = store.groupByThread(threadId);
    return group ? { kind: "room", busy: deps.groupThreadIsWorking(group.id, threadId), queued: queuedChannelSends(threadId) } : null;
  };

  return (threadId: string, scope: JobScope, since: number, full: boolean, visible: Pick<VisibleSet, "thread">): JobView | null => {
    const conversation = conversationOf(threadId);
    if (!conversation) return null;
    const owner = store.botByThread(threadId);
    const { scopes, rows } = coordinator.job(threadId, since, owner?.id);
    return jobView({
      threadId, scope, since, now: now(), scopes, rows, conversation, full,
      activityOf: (row) => row.assignee.destination.groupId
        ? store.bot(row.assignee.botId)?.activity
        : store.taskByThread(row.assignee.botId, row.assignee.destination.threadId)?.activity,
      nameOf: (botId) => store.bot(botId)?.name,
      titleOf: (row) => row.assignee.destination.groupId
        ? store.groupTaskByThread(row.assignee.destination.groupId, row.assignee.destination.threadId)?.title
        : store.taskByThread(row.assignee.botId, row.assignee.destination.threadId)?.title,
      visible: (thread) => visible.thread(thread),
    });
  };
}

/** Holds until `read` gives a version other than `known`, the wait runs out, or the caller lets go (`abandoned`
 * hands over the stop and returns how to stop listening). No polling but the slow recheck. */
export function holdJob(store: Pick<Store, "onChange">, read: () => JobView | null, known: string, wait: number,
  options: { recheckMs?: number; abandoned?: (stop: () => void) => () => void } = {}): Promise<{ view: JobView | null } | { error: unknown }> {
  return new Promise((answer) => {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const finish = (next: { view: JobView | null } | { error: unknown }) => {
      if (done) return;
      done = true;
      clearTimeout(settleTimer);
      clearTimeout(deadline);
      clearInterval(recheck);
      unsubscribe();
      unwatch?.();
      answer(next);
    };
    const look = (always: boolean) => {
      if (done) return;
      let next: JobView | null;
      try { next = read(); } catch (error) { return finish({ error }); }
      if (always || !next || next.version !== known) finish({ view: next });
    };
    const unsubscribe = store.onChange(() => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => look(false), SETTLE_MS);
    });
    const recheck = setInterval(() => look(false), options.recheckMs ?? RECHECK_MS);
    recheck.unref?.();
    const deadline = setTimeout(() => look(true), wait);
    const unwatch = options.abandoned?.(() => finish({ view: null }));
  });
}

export function createJobRoutes(deps: JobRouteDeps): RouteHandler {
  const { store, coordinator } = deps;
  const now = deps.now ?? Date.now;
  const read = createJobReader(deps);

  /** A hand-off made under this conversation's own turns, deeper ones included; never a turn that runs in it. */
  const handedOutFrom = (threadId: string, id: string) => {
    const node = coordinator.node(id);
    if (!node?.parentId || node.groupId || node.threadId === threadId) return undefined;
    let parent = coordinator.node(node.parentId);
    for (let hops = 0; parent && hops < 64; hops++) {
      if (parent.threadId === threadId) return node;
      parent = parent.parentId ? coordinator.node(parent.parentId) : undefined;
    }
    return undefined;
  };

  const stop: RouteHandler = async ({ path, method, auth, res, json }) => {
    const m = /^\/api\/threads\/([\w-]+)\/job\/([\w-]+)\/stop$/.exec(path);
    if (!m || method !== "POST") return PASS;
    const [, threadId, id] = m as unknown as [string, string, string];
    const visible = deps.visibleTo(deps.viewerFor(auth));
    const node = visible.thread(threadId) ? handedOutFrom(threadId, id) : undefined;
    if (!node || !visible.thread(node.threadId)) return json(res, 404, { error: "no such hand-off in this conversation" });
    const notYours = deps.workStopRefusal?.(auth, threadId, coordinator.node(node.rootId));
    if (notYours) return json(res, 403, { error: notYours, code: "stop_not_yours" });
    const outcome = coordinator.stopHandoff(id);
    if (!outcome) return json(res, 404, { error: "no such hand-off in this conversation" });
    return json(res, 200, { ok: true, outcome: outcome === "ended" ? "already-ended" : "stopped" });
  };

  return async (ctx) => {
    const { res, url, path, method, auth, json } = ctx;
    if (path.endsWith("/stop")) return stop(ctx);
    const m = /^\/api\/threads\/([\w-]+)\/job$/.exec(path);
    if (!m || method !== "GET") return PASS;
    const threadId = m[1]!;
    const params = url.searchParams;
    const scope = params.get("scope") ?? "job";
    if (scope !== "job" && scope !== "turn") return json(res, 400, { error: "scope must be job or turn" });
    const number = (name: string, max: number) => {
      const raw = params.get(name);
      if (raw === null || raw === "") return 0;
      const value = Number(raw);
      return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
    };
    const sinceParam = number("since", Number.MAX_SAFE_INTEGER);
    const wait = number("wait", JOB_WAIT_MAX_MS);
    if (sinceParam === null) return json(res, 400, { error: "since must be a server time in milliseconds" });
    if (wait === null) return json(res, 400, { error: `wait must be 0 to ${JOB_WAIT_MAX_MS} milliseconds` });
    // No `since`: the work open now. A waiter passes back the since it got, so its job does not move under it.
    const since = params.has("since") ? sinceParam : now();
    const full = params.get("full") === "1";
    const known = params.get("version") ?? "";
    const visible = deps.visibleTo(deps.viewerFor(auth));
    if (!visible.thread(threadId)) return json(res, 404, { error: "no such conversation" });
    const view = read(threadId, scope, since, full, visible);
    if (!view) return json(res, 404, { error: "no such conversation" });
    if (!wait || view.version !== known) return json(res, 200, view);

    const held = await holdJob(store, () => read(threadId, scope, since, full, visible), known, wait, {
      recheckMs: deps.recheckMs,
      abandoned: (stop) => { res.on("close", stop); return () => res.off("close", stop); },
    });
    if (res.writableEnded || res.destroyed) return;
    if ("error" in held) throw held.error;
    if (!held.view) return json(res, 404, { error: "no such conversation" });
    // The hold may have outlived a sign-out or an audience change: authorize again.
    if (auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) {
      const refusal = userError("serverError.auth.sessionRevoked");
      return json(res, 401, { error: refusal.error, ...userErrorFields(refusal) });
    }
    const visibleNow = deps.visibleTo(deps.viewerFor(auth));
    const fresh = visibleNow.thread(threadId) ? read(threadId, scope, since, full, visibleNow) : null;
    if (!fresh) return json(res, 404, { error: "no such conversation" });
    return json(res, 200, fresh);
  };
}
