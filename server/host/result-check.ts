import type { RoutineRun } from "../routines.ts";
import type { Message } from "../store.ts";
import { toolResult } from "../tool-result-receipt.ts";
import { previewIsPartial } from "../tool-summary.ts";

export function toolReceipt(tool?: Message["tool"]) {
  const receipt = tool?.resultReceipt ?? toolResult(tool?.output, tool?.ok === false);
  if (tool?.ok === false && (receipt === "partial" || receipt === "verified")) return "failed";
  return !tool?.resultReceipt && receipt === "verified" && previewIsPartial(tool?.output ?? "") ? undefined : receipt;
}

export function routineResultCheck(settings: string | undefined, path: (thread: string) => Message[], enabled = true) {
  if (!enabled) return;
  const tools = new Map<string, string>();
  for (const entry of settings?.split(",") ?? []) {
    const match = /^routine:([^=]+)=(.+)$/.exec(entry.trim());
    if (match) tools.set(match[1]!, match[2]!);
  }
  if (!tools.size) return;
  return (run: RoutineRun, turnId = run.resultTurnId) => {
    const tool = tools.get(run.routineId);
    if (!tool || run.target !== "bot" || run.manual || (run.triggerSource ?? "schedule") !== "schedule") return;
    try {
      const last = turnId && run.threadId ? path(run.threadId).findLast(row =>
        row.turnId === turnId && row.at >= (run.startedAt ?? run.createdAt) &&
        row.role === "bot" && row.kind === "activity" && row.tool?.itemId)?.tool : undefined;
      if (last?.name !== tool) return { status: "failed" as const, text: "The scheduled work is missing its final verification tool call." };
      const receipt = toolReceipt(last);
      if (last.ok === true && receipt === "verified") { run.businessResult = "verified"; return; }
      if (receipt === "uncertain" || receipt === "pending" || receipt === "blocked" || receipt === "partial") return {
        status: receipt === "uncertain" ? "unknown" as const : receipt === "blocked" ? "needs_input" as const : receipt,
        text: "The outcome is unfinished. Reconcile the previous attempt or required input before repeating any action.",
      };
      if (receipt === "failed") return { status: "failed" as const, text: "The verification tool reported a problem with the scheduled work." };
    } catch { return { status: "failed" as const, text: "Could not read the scheduled work's result. Check it before repeating any action." }; }
    return { status: "failed" as const, text: "The final tool did not confirm the scheduled work. Check the result before repeating any action." };
  };
}
