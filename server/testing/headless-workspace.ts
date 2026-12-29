import { vi } from "vitest";

import type { HeadlessIo } from "../headless/output.ts";
import type { Depth } from "../terminal/style.ts";
import type { Terminal } from "../terminal/terminal.ts";
import { Screen } from "./screen.ts";

type Rec = Record<string, any>;

export const WORKSPACE_URL = "http://127.0.0.1:19999";

export const WORKSPACE_BOTS: Rec[] = [
  { id: "scout-0123456789", name: "Scout", title: "Research", section: "Growth", activity: "working", busy: true, computer: "cloud", threadId: "t1",
    modelSelection: { instanceId: "claude", model: "sonnet" },
    tasks: [{ threadId: "t1", title: "Pricing pages", busy: true }, { threadId: "t2", title: "", archivedAt: 5 }] },
  { id: "mochi", name: "Mochi", activity: "waiting-on-you", computer: "off", threadId: "t3", tasks: [{ threadId: "t3", title: "Main" }] },
];

export const WORKSPACE_ROOMS: Rec[] = [{ id: "launch", name: "Launch", memberIds: ["scout-0123456789", "mochi"], working: false, threadId: "r1", tasks: [{ threadId: "r1", title: "Main" }] }];

const ENGINES: Rec[] = [
  { instanceId: "claude", displayName: "Claude", snapshot: { state: "available" }, models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet 5.6" }, { id: "haiku", label: "Haiku 5.5" }] } },
];

export const jobView = (state: string, extra: Rec = {}): Rec =>
  ({ threadId: "t1", state, version: "v1", since: 1_000, now: 1_000, reason: `${state} now`, counts: { running: 1 }, nodes: [], needsInput: [], ...extra });

/** A small workspace that answers the command line without a server. `waited` changes how a job ends. */
export function workspaceCalls(waited: Rec = {}) {
  const callTool = async (name: string, args: Rec, _fetcher: unknown, _signal?: AbortSignal, hooks?: { onProgress?(job: Rec): void }) => {
    if (name === "interrupt_conversation") return { success: true, targetType: args.target_type, targetId: args.target_id, taskId: args.task_id };
    if (name === "create_task") return { success: true, task: { taskId: "t1" } };
    if (name === "send_bot_message") return { success: true, botId: "mochi", taskId: "t1", messageId: "m1", at: 5 };
    if (name === "create_bot") return { success: true, bot: { id: "new", name: args.name } };
    if (name === "list_bots") return { bots: WORKSPACE_BOTS };
    if (name === "list_channels") return { channels: WORKSPACE_ROOMS };
    if (name === "list_available_models") return { instances: ENGINES };
    if (name === "get_bot_messages") return { messages: [{ role: "user", kind: "text", text: "Who is\ncheapest?" }, { role: "bot", kind: "activity", tool: { name: "WebFetch", ok: false } }, { role: "bot", kind: "text", text: "**Acme**." }] };
    if (name === "wait_for_conversation") {
      const result = { status: "settled", state: "completed", targetType: "bot", targetId: "mochi", taskId: "t1", hasMore: false, job: jobView("completed"),
        messages: [{ role: "bot", kind: "text", text: "**Acme** is cheapest: [table](table.md)" }], ...waited };
      hooks?.onProgress?.(result.job);
      if (result.status === "timed-out") vi.setSystemTime(Date.now() + args.timeout_seconds * 1_000);
      return result;
    }
    throw new Error(`unexpected tool ${name}`);
  };
  const request = async (path: string) => {
    if (path === "/api/bots?messages=0") return { bots: WORKSPACE_BOTS, groups: WORKSPACE_ROOMS, sections: ["Growth"] };
    if (path === "/api/paused") return { heldBots: [] };
    if (path === "/.well-known/openmausbot/environment") return { label: "Studio", version: "0.1.217" };
    if (path === "/api/auth/session") return { kind: "loopback", scopes: ["admin", "client"] };
    if (path.startsWith("/api/threads/t1/job")) return jobView("idle");
    throw new Error(`unexpected path ${path}`);
  };
  return { callTool: callTool as any, request: request as any };
}

/** Someone at a terminal of this size, who sees both outputs on the one screen. */
export function person(columns = 80, rows = 40, depth: Depth = 24): { screen: Screen; terminal: Terminal; io: HeadlessIo } {
  const screen = new Screen(columns, rows);
  const terminal: Terminal = { depth, columns: () => screen.columns, rows: () => screen.rows, write: (text) => screen.write(text) };
  const print = (text: string) => screen.write(`${text}\n`);
  return { screen, terminal, io: { out: print, err: print, readStdin: async () => "", screen: { out: terminal, err: terminal } } };
}
