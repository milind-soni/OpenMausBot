// EXPERIMENT (test support): step executors that do nothing but say what they were asked, in memory and, when given a
// file, as one JSON line per call, so a run resumed in another process still adds to the same count.
import { appendFileSync } from "node:fs";

import type { ExecResult, StepExecutors } from "../runner.ts";

export interface FakeCall { kind: string; what: string; input: unknown }

export function fakeExecutors(options: { log?: string; appDelayMs?: number; failTool?: string } = {}): { exec: StepExecutors; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const note = (call: FakeCall) => {
    calls.push(call);
    if (options.log) appendFileSync(options.log, `${JSON.stringify(call)}\n`);
  };
  const exec: StepExecutors = {
    async app({ app, tool, args, signal }): Promise<ExecResult> {
      note({ kind: "app", what: `${app}/${tool}`, input: args });
      if (options.appDelayMs) await new Promise((resolve, reject) => { const timer = setTimeout(resolve, options.appDelayMs); signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }); });
      if (tool === options.failTool) return { ok: false, error: "the app said no" };
      if (tool === "GMAIL_FETCH_EMAILS") {
        return { ok: true, output: { messages: [
          { id: "m1", subject: "Export crashes on save", body: "Every export since Tuesday crashes.", label: "support" },
          { id: "m2", subject: "Charged twice", body: "My card was charged twice in November.", label: "billing" },
          { id: "m3", subject: "Dark mode resets", body: "Dark mode turns itself off after a restart.", label: "support" },
        ] } };
      }
      if (tool === "LINEAR_CREATE_ISSUE") return { ok: true, output: JSON.stringify({ id: `LIN-${calls.filter((one) => one.what.endsWith("LINEAR_CREATE_ISSUE")).length}`, url: "https://linear.example/issue" }) };
      return { ok: true, output: { ok: true } };
    },
    async shell({ command, env }) { note({ kind: "shell", what: command, input: env }); return { ok: true, output: "invoice INV-7 found" }; },
    async browser({ url }) { note({ kind: "browser", what: url, input: null }); return { ok: true, output: "<html>" }; },
    async file({ path, content }) { note({ kind: "file", what: path, input: content }); return { ok: true, output: `saved ${path}` }; },
  };
  return { exec, calls };
}
