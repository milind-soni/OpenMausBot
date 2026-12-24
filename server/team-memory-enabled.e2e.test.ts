import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";

const TEAM_FACT_DETAIL = "TEAM_MEMORY_SECRET_FACT_42";

async function readJsonWhenReady<T>(path: string, timeoutMs = 15_000): Promise<T> {
  let value: T | undefined;
  await expect.poll(() => {
    if (!existsSync(path)) return false;
    try {
      value = JSON.parse(readFileSync(path, "utf8")) as T;
      return true;
    } catch {
      return false;
    }
  }, { timeout: timeoutMs }).toBe(true);
  return value!;
}

it("enforces bot.memoryEnabled across team-memory prompt injection, writes, search, and live toggle", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-team-memory-enabled-"));
  const textFile = join(scratch, "fake-claude-text.txt");
  writeFileSync(textFile, "ok");

  const extraEnv: Record<string, string> = {
    FAKE_CLAUDE_MODE: "text",
    FAKE_CLAUDE_TEXT_FILE: textFile,
  };
  const fixture = await launchVerificationServer({ ...process.env, ...extraEnv });
  const dumpPath = join(fixture.info.dataDir, "fake-claude-dump.json");
  let child: ChildProcess | undefined;
  const capabilityKey = "team-memory-enabled-fixture";

  const api = async (path: string, method = "GET", body?: unknown, token?: string, status = 200): Promise<any> => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const value = await response.json();
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    return value;
  };

  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const log = openSync(fixture.info.logPath, "a", 0o600);
    const port = Number(new URL(fixture.info.url).port);
    child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      stdio: ["ignore", log, log],
      env: {
        ...verificationServerEnvironment(extraEnv, fixture.info.dataDir, port),
        OMB_TEST_INTERNAL_CAPABILITY_KEY: capabilityKey,
      },
    });
    closeSync(log);
    await expect.poll(async () => {
      try {
        return (await fetch(fixture.info.url + "/api/health")).ok;
      } catch {
        return false;
      }
    }, { timeout: 30_000 }).toBe(true);

    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
    const { bot: botOff } = await api("/api/bots", "POST", { name: "MemoryOff", section: "Shared", modelSelection }, undefined, 201);
    await api(`/api/bots/${botOff.id}`, "PATCH", { memoryEnabled: false });
    const { bot: botOn } = await api("/api/bots", "POST", { name: "MemoryOn", section: "Shared", modelSelection }, undefined, 201);
    await api(`/api/bots/${botOn.id}`, "PATCH", { memoryEnabled: true });
    const { bot: botDefault } = await api("/api/bots", "POST", { name: "MemoryDefault", section: "Shared", modelSelection }, undefined, 201);

    // Add a shared team memory entry in the Shared section.
    await api("/api/team-memory?section=Shared", "POST", {
      kind: "decision",
      name: "Shared Rule",
      detail: TEAM_FACT_DETAIL,
      key: "shared/rule",
    }, undefined, 201);

    // 1. Preview system prompt: team-memory section is empty for memoryEnabled=false, present for true and unset.
    const teamSectionText = async (botId: string): Promise<string> => {
      const preview = await api(`/api/bots/${botId}/system-prompt`) as { sections: Array<{ id: string; text: string }> };
      return preview.sections.find((s) => s.id === "team-memory")?.text ?? "";
    };
    expect(await teamSectionText(botOff.id)).toBe("");
    expect(await teamSectionText(botOn.id)).toContain(TEAM_FACT_DETAIL);
    expect(await teamSectionText(botOn.id)).toContain("propose_team_memory");
    expect(await teamSectionText(botDefault.id)).toContain(TEAM_FACT_DETAIL);
    expect(await teamSectionText(botDefault.id)).toContain("propose_team_memory");

    // 2. Direct turn & room turn system prompts omit team memory & TEAM_MEMORY_PROMPT when memoryEnabled=false.
    const runDirectTurnAndReadPrompt = async (botId: string, text: string): Promise<string> => {
      rmSync(dumpPath, { force: true });
      await api(`/api/bots/${botId}/messages`, "POST", { text }, undefined, 202);
      const dumped = await readJsonWhenReady<{ systemPrompt?: string }>(dumpPath);
      await expect.poll(async () => (await api("/api/bots")).bots.find((b: any) => b.id === botId)?.busy, { timeout: 15_000 }).toBe(false);
      return dumped.systemPrompt ?? "";
    };

    const offDirectPrompt = await runDirectTurnAndReadPrompt(botOff.id, "hello off");
    expect(offDirectPrompt).not.toContain(TEAM_FACT_DETAIL);
    expect(offDirectPrompt).not.toContain("propose_team_memory");

    const onDirectPrompt = await runDirectTurnAndReadPrompt(botOn.id, "hello on");
    expect(onDirectPrompt).toContain(TEAM_FACT_DETAIL);
    expect(onDirectPrompt).toContain("propose_team_memory");

    // Room turn prompt: create a room with botOff and botOn, address botOff first, then botOn.
    const { group } = await api("/api/groups", "POST", { name: "Memory Room", memberIds: [botOff.id, botOn.id] }, undefined, 201);
    rmSync(dumpPath, { force: true });
    await api(`/api/groups/${group.id}/messages`, "POST", { text: `@${botOff.name} check room` }, undefined, 202);
    const offRoomDumped = await readJsonWhenReady<{ systemPrompt?: string }>(dumpPath);
    await expect.poll(async () => (await api("/api/bots")).bots.find((b: any) => b.id === botOff.id)?.busy, { timeout: 15_000 }).toBe(false);
    expect(offRoomDumped.systemPrompt ?? "").not.toContain(TEAM_FACT_DETAIL);
    expect(offRoomDumped.systemPrompt ?? "").not.toContain("propose_team_memory");

    rmSync(dumpPath, { force: true });
    await api(`/api/groups/${group.id}/messages`, "POST", { text: `@${botOn.name} check room` }, undefined, 202);
    const onRoomDumped = await readJsonWhenReady<{ systemPrompt?: string }>(dumpPath);
    await expect.poll(async () => (await api("/api/bots")).bots.find((b: any) => b.id === botOn.id)?.busy, { timeout: 15_000 }).toBe(false);
    expect(onRoomDumped.systemPrompt ?? "").toContain(TEAM_FACT_DETAIL);
    expect(onRoomDumped.systemPrompt ?? "").toContain("propose_team_memory");

    // 3. POST /api/internal/team-memory (save & forget) returns 403 for memoryEnabled=false; team-memory.json unchanged.
    const mintToken = async (botId: string, threadId: string): Promise<string> => {
      const minted = await fetch(fixture.info.url + "/api/testing/internal-capability", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openmausbot-test-capability": capabilityKey },
        body: JSON.stringify({ botId, threadId, kind: "agents" }),
      });
      expect(minted.status).toBe(201);
      return ((await minted.json()) as { token: string }).token;
    };

    const offToken = await mintToken(botOff.id, botOff.threadId);
    const onToken = await mintToken(botOn.id, botOn.threadId);
    const teamMemoryFile = join(fixture.info.dataDir, "team-memory.json");
    const beforeFile = readFileSync(teamMemoryFile, "utf8");

    const saveRes = await api("/api/internal/team-memory", "POST", {
      fromBotId: botOff.id,
      fromThreadId: botOff.threadId,
      kind: "decision",
      name: "Blocked Save",
      detail: "Should not be saved",
    }, offToken, 403);
    expect(saveRes.error).toContain("memory is off");

    const forgetRes = await api("/api/internal/team-memory", "POST", {
      fromBotId: botOff.id,
      fromThreadId: botOff.threadId,
      action: "forget",
      key: "shared/rule",
    }, offToken, 403);
    expect(forgetRes.error).toContain("memory is off");
    expect(readFileSync(teamMemoryFile, "utf8")).toBe(beforeFile);

    // 4. session_search scope=team and default scope return empty teamHits for memoryEnabled=false.
    const offTeamSearch = await api(
      `/api/internal/session-search?fromBotId=${botOff.id}&fromThreadId=${botOff.threadId}&scope=team&q=${encodeURIComponent("Shared")}`,
      "GET",
      undefined,
      offToken,
    );
    expect(offTeamSearch.teamHits).toEqual([]);
    expect(offTeamSearch.teamMemoryDisabled).toBe(true);

    const offAllSearch = await api(
      `/api/internal/session-search?fromBotId=${botOff.id}&fromThreadId=${botOff.threadId}&q=${encodeURIComponent("Shared")}`,
      "GET",
      undefined,
      offToken,
    );
    expect(offAllSearch.teamHits).toEqual([]);

    const onTeamSearch = await api(
      `/api/internal/session-search?fromBotId=${botOn.id}&fromThreadId=${botOn.threadId}&scope=team&q=${encodeURIComponent("Shared")}`,
      "GET",
      undefined,
      onToken,
    );
    expect(onTeamSearch.teamHits.length).toBeGreaterThan(0);

    // 5. Live toggle: memoryEnabled true -> false -> true takes effect on the very next turn without restart.
    await api(`/api/bots/${botOn.id}`, "PATCH", { memoryEnabled: false });
    expect(await teamSectionText(botOn.id)).toBe("");
    const toggledOffPrompt = await runDirectTurnAndReadPrompt(botOn.id, "after disable");
    expect(toggledOffPrompt).not.toContain(TEAM_FACT_DETAIL);
    expect(toggledOffPrompt).not.toContain("propose_team_memory");

    await api(`/api/bots/${botOn.id}`, "PATCH", { memoryEnabled: true });
    expect(await teamSectionText(botOn.id)).toContain(TEAM_FACT_DETAIL);
    const toggledOnPrompt = await runDirectTurnAndReadPrompt(botOn.id, "after re-enable");
    expect(toggledOnPrompt).toContain(TEAM_FACT_DETAIL);
    expect(toggledOnPrompt).toContain("propose_team_memory");
  } finally {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
