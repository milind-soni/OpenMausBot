import { api } from "@/state/store";
import { waitForLocalVmReady } from "./local-vm-readiness";

export async function restartLocalVm<T extends { ready: boolean; container: string; problem: string | null }>({ mode, botId, threadPath, signal }: {
  mode: string | undefined;
  botId: string;
  threadPath: (path: string) => string;
  signal: AbortSignal;
}): Promise<T> {
  const prefix = mode === "per-bot" ? `/api/bots/${botId}/local-computer` : "/api/local-computer";
  await api(`${prefix}/stop`, { method: "POST", body: "{}", signal });
  const started = await api(`${prefix}/start`, { method: "POST", body: "{}", signal }) as T;
  return waitForLocalVmReady(started, () => api(threadPath("local-computer"), { signal }), signal);
}
