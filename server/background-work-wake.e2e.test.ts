import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function runIndependentWorkerCallback(
  url: string,
  workId: string,
  completionToken: string,
  status: "completed" | "failed" | "cancelled",
  summary: string,
): Promise<{ status: number; body: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "-e",
      `const [url, workId, token, status, summary] = process.argv.slice(1);
       fetch(url + "/api/internal/background-work/" + workId + "/complete", {
         method: "POST",
         headers: { "content-type": "application/json", authorization: "Bearer " + token },
         body: JSON.stringify({ status, summary }),
       }).then(async (res) => {
         process.stdout.write(JSON.stringify({ status: res.status, body: await res.json() }));
       }).catch((err) => {
         console.error(err);
         process.exit(1);
       });`,
      url, workId, completionToken, status, summary,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`worker exited ${code}: ${stderr}`));
      resolve(JSON.parse(stdout) as { status: number; body: Record<string, any> });
    });
  });
}

it("wakes an idle-evicted DeepSeek ACP thread via survived worker callback and host restart, serializing multiple completions", async () => {
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  const dump = join(dataDir, "deepseek-dump");
  const rpcLog = join(dataDir, "deepseek-rpc.jsonl");
  const holdFile = join(dataDir, "prompt-hold");
  let restarted: ChildProcess | undefined;

  const api = async <T = any>(method: string, path: string, body?: unknown, expected = 200, token?: string): Promise<T> => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin: url,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json() as T;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(expected);
    return result;
  };

  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;

  const restart = async () => {
    await waitForExit(restarted ?? fixture.child, { signal: "SIGTERM" });
    const log = openSync(logPath, "a", 0o600);
    restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), OMB_IDLE_ENGINES_MAX: "1" },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 25_000 }).toBe(true);
  };

  const readRpcs = () => {
    if (!existsSync(rpcLog)) return [] as Array<{ pid: number; method: string; sessionId?: string }>;
    return readFileSync(rpcLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };

  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.deepseek = {
      driver: "deepseekAgent",
      displayName: "DeepSeek fixture",
      config: { cli: fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)) },
      environment: {
        DEEPSEEK_API_KEY: "fixture-only",
        DSH_HOME: join(dataDir, "dsh"),
        FAKE_ACP_MODELS: ["deepseek-v4-flash", "deepseek-v4-pro"].map((m) => JSON.stringify(["deepseek-official", m])).join("\n"),
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_RPC_APPEND_FILE: rpcLog,
        FAKE_ACP_HOLD_FILE: holdFile,
        FAKE_ACP_TEXT_REPLY: "Delivered from DeepSeek ACP.",
      },
    };
    writeFileSync(configPath, JSON.stringify(config));
    await restart();

    await api("POST", "/api/instances/deepseek/refresh-models", {});
    const mediaBot = (await control("new-bot", "--name", "MediaBot")).bot;
    const evictorBot = (await control("new-bot", "--name", "EvictorBot")).bot;
    const threadId = (mediaBot.activeTaskId ?? mediaBot.threadId) as string;
    const evictorThreadId = (evictorBot.activeTaskId ?? evictorBot.threadId) as string;
    const selection = { instanceId: "deepseek", model: "deepseek-official/deepseek-v4-flash" };
    await api("PATCH", `/api/bots/${mediaBot.id}/tasks/${threadId}`, { modelSelection: selection, updateBotDefault: true });
    await api("PATCH", `/api/bots/${evictorBot.id}/tasks/${evictorThreadId}`, { modelSelection: selection, updateBotDefault: true });

    // Hold the first turn open long enough to register two background work items using its live capability.
    writeFileSync(holdFile, "hold");
    await api("POST", `/api/bots/${mediaBot.id}/messages`, { text: "Queue two albums", threadId }, 202);

    let turnToken = "";
    await expect.poll(() => {
      try {
        const servers = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as Array<{ name: string; env: Array<{ name: string; value: string }> }>;
        turnToken = servers.find((s) => s.name === "agents")?.env.find((e) => e.name === "OMB_COMMS_TOKEN")?.value ?? "";
      } catch {
        return false;
      }
      return Boolean(turnToken);
    }, { timeout: 20_000 }).toBe(true);

    const work1 = await api<{ workId: string; completionToken: string; expiresAt: number }>(
      "POST",
      "/api/internal/background-work/register",
      { source: "deepseek", label: "album-1" },
      201,
      turnToken,
    );
    const work2 = await api<{ workId: string; completionToken: string; expiresAt: number }>(
      "POST",
      "/api/internal/background-work/register",
      { source: "deepseek", label: "album-2" },
      201,
      turnToken,
    );

    unlinkSync(holdFile);
    await expect.poll(async () => (await control("wait", "--bot", mediaBot.id, "--task", threadId, "--timeout", "15")).status, { timeout: 20_000 }).toBe("settled");

    // Live capability must be revoked once the turn completed.
    await api("POST", "/api/internal/background-work/register", { source: "deepseek", label: "late" }, 401, turnToken);

    const firstPromptRpc = readRpcs().find((entry) => entry.method === "session/prompt");
    expect(firstPromptRpc).toBeTruthy();
    const pid1 = firstPromptRpc!.pid;

    // Evict MediaBot's idle ACP process via OMB_IDLE_ENGINES_MAX=1 by running a quick turn on EvictorBot.
    await api("POST", `/api/bots/${evictorBot.id}/messages`, { text: "Evict idle engine", threadId: evictorThreadId }, 202);
    await expect.poll(async () => (await control("wait", "--bot", evictorBot.id, "--task", evictorThreadId, "--timeout", "15")).status, { timeout: 20_000 }).toBe("settled");
    await expect.poll(() => isPidAlive(pid1), { timeout: 15_000 }).toBe(false);

    // Restart host before callback to prove durable registration and token validation survive restarts.
    await restart();

    // Independent worker outside DSH process tree delivers work1, retries (simulating lost HTTP reply), and delivers work2.
    const cb1 = await runIndependentWorkerCallback(url, work1.workId, work1.completionToken, "completed", "Album 1 ready at /media/album-1");
    expect(cb1.status).toBe(200);
    expect(cb1.body).toMatchObject({ ok: true, workId: work1.workId, duplicate: false });

    const cb1Retry = await runIndependentWorkerCallback(url, work1.workId, work1.completionToken, "completed", "Album 1 ready at /media/album-1");
    expect(cb1Retry.status).toBe(200);
    expect(cb1Retry.body).toEqual({ ok: true, workId: work1.workId, runId: cb1.body.runId, duplicate: true });

    const cb2 = await runIndependentWorkerCallback(url, work2.workId, work2.completionToken, "completed", "Album 2 ready at /media/album-2");
    expect(cb2.status).toBe(200);
    expect(cb2.body).toMatchObject({ ok: true, workId: work2.workId, duplicate: false });
    expect(cb2.body.runId).not.toBe(cb1.body.runId);

    // Both completions must run and complete in MediaBot's original thread without opening a new task.
    await expect.poll(async () => {
      const state = await api<{ runs: Array<{ id: string; status: string; threadId?: string; error?: string }> }>("GET", "/api/routines");
      const r1 = state.runs.find((r) => r.id === cb1.body.runId);
      const r2 = state.runs.find((r) => r.id === cb2.body.runId);
      if (r1?.status === "failed" || r2?.status === "failed") {
        throw new Error(`Unexpected failed run: r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)} rpcs=${JSON.stringify(readRpcs())}`);
      }
      return [r1?.status, r1?.threadId, r2?.status, r2?.threadId];
    }, { timeout: 30_000 }).toEqual(["completed", threadId, "completed", threadId]);

    const bots = (await api<{ bots: Array<{ id: string; tasks: Array<{ threadId: string }> }> }>("GET", "/api/bots")).bots;
    expect(bots.find((b) => b.id === mediaBot.id)?.tasks).toHaveLength(1);

    // ACP driver respawned a fresh process and resumed the saved session cursor.
    const rpcs = readRpcs();
    const resumes = rpcs.filter((entry) => entry.method === "session/resume");
    expect(resumes.length).toBeGreaterThanOrEqual(1);
    expect(resumes[0]!.pid).not.toBe(pid1);

    const messages = (await api<{ messages: Array<{ role: string; text?: string; automated?: boolean }> }>(
      "GET",
      `/api/threads/${threadId}/messages?limit=50`,
    )).messages;
    expect(messages.filter((m) => m.role === "user" && m.automated && m.text?.includes("Album 1 ready"))).toHaveLength(1);
    expect(messages.filter((m) => m.role === "user" && m.automated && m.text?.includes("Album 2 ready"))).toHaveLength(1);
    expect(messages.filter((m) => m.role === "bot" && m.text === "Delivered from DeepSeek ACP.")).toHaveLength(3);

    // A regular user follow-up after background-work wakes continues cleanly in the same thread without routine tagging.
    await api("POST", `/api/bots/${mediaBot.id}/messages`, { text: "Normal user follow-up", threadId }, 202);
    await expect.poll(async () => (await control("wait", "--bot", mediaBot.id, "--task", threadId, "--timeout", "15")).status, { timeout: 20_000 }).toBe("settled");
    const afterFollowup = (await api<{ messages: Array<{ role: string; text?: string; automated?: boolean }> }>(
      "GET",
      `/api/threads/${threadId}/messages?limit=50`,
    )).messages;
    expect(afterFollowup.filter((m) => m.role === "bot" && m.text === "Delivered from DeepSeek ACP.")).toHaveLength(4);
    expect(afterFollowup.find((m) => m.role === "user" && m.text === "Normal user follow-up")?.automated).toBeUndefined();
  } finally {
    await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);

