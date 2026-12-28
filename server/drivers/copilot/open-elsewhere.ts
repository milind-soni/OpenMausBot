// Whether another Copilot client has a conversation open.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { copilotHome } from "./home.ts";

const CHECKS = 6;
const EVERY_MS = 500;
const CLOCK_TICKS_PER_S = 100;

/** When the process that has this number now started, in ms and never too late; undefined where that cannot be told. */
function startedAt(pid: number): number | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const booted = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return (booted + ticks / CLOCK_TICKS_PER_S) * 1_000;
    }
    if (process.platform !== "darwin") return undefined;
    const started = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { windowsHide: true, encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    return Date.parse(started);
  } catch {
    return undefined;
  }
}

/** Copilot marks an open conversation with nothing but its process number (CLI 1.0.129), and takes any process with that
 * number for itself. After a crash the mark stays, and in a container, where numbers start again, another program soon
 * has it. One that started after the mark was made did not make it. */
function leftBehind(home: string, id: string): boolean {
  try {
    const folder = join(home, "session-state", id);
    const marks = readdirSync(folder).flatMap((name) => {
      const pid = /^inuse\.(\d+)\.lock$/.exec(name)?.[1];
      return pid ? [{ pid: Number(pid), madeAt: statSync(join(folder, name)).mtimeMs }] : [];
    });
    return marks.length > 0 && marks.every(({ pid, madeAt }) => (startedAt(pid) ?? 0) > madeAt);
  } catch {
    return false;
  }
}

/** Waits a moment for one that is just closing it. */
export async function openElsewhere(client: CopilotClient, env: NodeJS.ProcessEnv, id: string): Promise<boolean> {
  for (let check = 1; ; check++) {
    const { inUse } = await client.rpc.sessions.checkInUse({ sessionIds: [id] });
    if (!inUse.includes(id) || leftBehind(copilotHome(env), id)) return false;
    if (check === CHECKS) return true;
    await new Promise((resolve) => { setTimeout(resolve, EVERY_MS); });
  }
}
