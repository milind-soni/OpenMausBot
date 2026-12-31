import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { createWorkflowStore } from "../workflows/store.ts";
import { readOutcomes, reconcile } from "../workflows/outcomes.ts";
import { recoverReplies, workflowState } from "./workflows.ts";

it("counts exact replies to linked messages separately, never guesses from other chat turns",()=>{
  const dir=mkdtempSync(join(tmpdir(),"workflows-"));
  const host=workflowState(dir,false);
  const store=createWorkflowStore(join(dir,"workflows.sqlite"));
  const scope={tenant:"personal",actor:"local",audience:{kind:"private",personKey:"local"}} as const;
  try {
    const binding=store.bind(scope,{kind:"message",threadId:"thread",botId:"bot",messageId:"original"},{owner:"local"});
    const at=Date.now();
    reconcile(store,scope,binding,{kind:"message",at});
    const reply={role:"user",kind:"text",id:"reply",at,replyToId:"original"} as const;
    host.reply("other",reply);
    host.reply("thread",{...reply,role:"bot"});
    expect(readOutcomes(store,scope,binding).results[0].downstream).toBeUndefined();
    recoverReplies(store,scope,binding,id=>id==="thread" ? [reply] : []);
    expect(readOutcomes(store,scope,binding).results[0].downstream).toBe("replied");
    host.reply("thread",reply);
    const history=readOutcomes(store,scope,binding);
    expect(history.results[0].downstream).toBe("replied");
    expect(history.summary.reviewed).toBe(0);
    expect(store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()?.n).toBe(1);
  } finally {store.close();host.close();rmSync(dir,{recursive:true,force:true});}
});

import { workflowReviewCases, type WorkflowOrigin } from "../../shared/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import type { Message } from "../store.ts";
import type { BoardItem } from "../../shared/board.ts";

async function exercise(origin: WorkflowOrigin, check: (f: {
  before: ReturnType<typeof workflowState>["beforeTurn"];
  state: { branch?: string; shared: string; owner: string | null; botIds?: string[]; actor: string };
  lines: Message[];
  item: BoardItem;
  read: (suffix?: string) => ReturnType<typeof callRoute>;
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-turn-"));
  const host = workflowState(dir, true);
  const state: { branch?: string; shared: string; owner: string | null; botIds?: string[]; actor: string } =
    { shared: "", owner: "me", actor: "me" };
  const lines: Message[] = [
    { id: "answer", role: "bot", kind: "text", at: Date.now() },
    { id: "question", role: "user", kind: "text", at: Date.now() },
  ];
  const item: BoardItem = { groupId: "room", threadId: "task", createdAt: 10, updatedAt: 20, state: "ready",
    title: "", needs: [], attempts: 1, labels: {}, createdBy: { kind: "person", id: "me", name: "" },
    handoff: { phase: "returned", review: true, target: { kind: "bot", id: "bot" },
      deliveries: [{ by: "bot", at: Date.now(), text: "raw answer", feedback: "raw feedback", reviewer: "reviewer" }] } };
  const run = { id: "run", threadId: "execution", status: "running", botId: "bot", target: "bot", routineId: "daily" };
  let calls = 0;
  const routes = host.routes({
    board: { get: () => item, onChange: () => () => {} },
    jobMemory: { enabled: () => false },
    store: { bot: () => ({id:"bot",name:"Scout"}), taskByThread: () => ({title:"Heron"}),
      activePath: () => state.branch ? lines.filter(line => line.id === "answer" || line.id === state.branch) : lines,
      messagesFor: () => lines, botByThread: () => ({ id: "bot" }),
      group: () => ({ id: "room", memberIds: ["bot"] }), groupTaskByThread: () => ({}) },
    routines: () => ({ listRoutines: () => [{ id: "daily", botId: "bot", target: "bot", resultsThreadId: "result",
      botIds: state.botIds }], listRuns: () => [run], runById: () => run }),
    privateTo: () => state.owner, home: () => state.owner, actor: () => state.actor,
    shared: (id: string) => state.shared === id, confined: () => false,
    visible: () => ({ everything: true, mayChangeRoutine: () => true, hides: () => false,
      thread: () => true, group: () => true, bot: () => true, level: () => state.actor === "viewer" ? "view" : "edit" }),
    lessonSkills: () => [],
    compareModel: () => ({ fingerprint: "fake", costUsd: null,
      generate: async () => JSON.stringify([calls++ ? "downrank" : "keep", "keep", "ask", "exclude"]) }),
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth = { kind: "loopback", scopes: ["admin"], desktopViewer: true } as const;
  try {
    const bind = () => callRoute(routes, { method: "POST", path: "/api/workflows", auth, body: { origin } });
    if (origin.kind === "work") {
      state.actor = "viewer";
      expect((await bind()).body.canEdit).toBe(false);
      host.forget({personKey: state.actor});
      state.actor = "me";
    }
    const bound = await bind();
    expect(bound.body.teaching).toBe("edit");
    const path = "/api/workflows/" + bound.body.id;
    const post = (action: string, input: unknown, requestId: string) => callRoute(routes, {
      method: "POST", path: path + "/" + action, auth, body: { expectedRevision: 1, requestId, input },
    });
    const input = { draft: { when: "agency recruiting", doThis: "downrank client jobs", reason: "direct hiring" },
      ...(origin.kind === "work" ? { shared: true, deliveryAt: item.handoff!.deliveries[0].at } : {}) };
    const preview = await post("lessons", { ...input, mode: "preview" }, "preview");
    const saved = await post("lessons", { ...input, mode: "save", previewToken: preview.body.previewToken }, "save");
    const lessonId = saved.body.id;
    const report = await post("compare", { lessonId, cases: workflowReviewCases }, "compare");
    expect((await post("apply-lesson", { lessonId, comparisonId: report.body.id }, "apply")).status).toBe(200);
    await check({ before: host.beforeTurn, state, lines, item, read: (suffix = "") => callRoute(routes, { method: "GET", path:path+suffix, auth }) });
  } finally { host.close(); rmSync(dir, { recursive: true, force: true }); }
}

it("loads a private correction for its owner only and stops before sending if the audience widens", () =>
  exercise({ kind: "message", threadId: "chat", messageId: "answer", botId: "bot" }, async ({ before, state, lines, read }) => {
    const turn = { threadId: "chat", botId: "bot", requestMessageId: "question", person: "me" };
    for (const change of [{ threadId: "other" }, { person: "admin" }, { botId: "other" }, { groupId: "room" }]) {
      expect(before({ ...turn, ...change }).prompt).toBe("");
    }
    const planned = before(turn);
    expect(planned.prompt).toContain("downrank client jobs");
    expect((await read("/context")).body).toMatchObject({
      title:"Heron",memoryOff:true,always:[],lessons:[{kind:"rule"}],
    });
    state.shared = "chat";
    expect((await read("/context")).status).toBe(404);
    expect(() => planned.dispatch()).toThrow();
    expect(before(turn).prompt).toBe("");
    expect((await read()).body.lessons).toBeUndefined();
    state.shared = "";
    before(turn).dispatch();
    lines.push({ id: "intermediate", requestMessageId: "question", role: "bot", kind: "text", at: Date.now(), turnTerminal: true });
    lines[1].requestPending = true;
    expect((await read()).body.results).toHaveLength(1);
    lines[1].requestPending = false;
    lines.push({ id: "reply", requestMessageId: "question", role: "bot", kind: "text", at: Date.now() + 1, turnTerminal: true });
    expect((await read()).body.results).toMatchObject([{ messageId: "reply", evidence: { status: "available" } }, {}]);
    state.branch = "other";
    expect((await read()).body.results).toMatchObject([{ messageId: "answer" }]);
    state.branch = undefined;
    expect((await read()).body.results).toMatchObject([{ messageId: "reply", evidence: { status: "available" } }, {}]);
    state.actor = "admin";
    expect((await read()).status).toBe(404);
  }));

it("matches a single authorized private routine and both of its threads", () =>
  exercise({ kind: "routine", routineId: "daily" }, async ({ before, state, read }) => {
    const turn = { threadId: "execution", botId: "bot", runId: "run" };
    expect(before(turn).prompt).toContain("downrank client jobs");
    expect(before({ ...turn, threadId: "report" }).prompt).toBe("");
    state.shared = "result";
    expect(before(turn).prompt).toBe("");
    expect((await read()).body.teaching).toBeUndefined();
    state.shared = "";
    state.botIds = ["bot", "other"];
    expect(before(turn).prompt).toBe("");
    state.botIds = undefined;
    state.owner = null;
    expect(before(turn).prompt).toBe("");
    expect((await read()).body.lessons).toBeUndefined();
  }));

it("pins an editor’s rule to the assigned bot holding the Work after its first viewer leaves", () =>
  exercise({ kind: "work", groupId: "room", threadId: "task" }, async ({ before, item, read }) => {
    const turn = { botId: "bot", threadId: "task", groupId: "room" };
    expect(before(turn).prompt).toBe("");
    item.state = "working";
    item.holder = { botId: "bot", since: Date.now() };
    expect(before({ ...turn, groupId: "elsewhere" }).prompt).toBe("");
    const first = before(turn);
    expect(first.prompt).toContain("downrank client jobs");
    item.holder.since++;
    expect(() => first.dispatch()).toThrow();
    before(turn).dispatch();
    item.holder = undefined;
    item.state = "done";
    item.handoff!.deliveries.push({ at: Date.now() + 1, by: "bot", text: "answer" });
    expect((await read()).body.results).toMatchObject([{ evidence: { status: "available", canUndo: true } }, {}]);
  }));
