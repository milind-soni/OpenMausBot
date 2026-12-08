import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe.skipIf(process.platform === "win32")("Stop through the isolated server", () => {
  // Stop interrupts Claude Code's turn and keeps its process for the next message; a CLI that does not end the turn
  // within INTERRUPT_SETTLE_MS is stopped, with every process it started.
  it.each([false, true])("ends the turn on Stop, keeping the process unless it ignores the interrupt (ignores: %s)", async (ignoresInterrupt) => {
    const fixture = await launchVerificationServer();
    const evidence: unknown[] = [{ fixture: fixture.info, ignoresInterrupt }];
    const pids: number[] = [];
    const control = async (args: string[]) => {
      const command = [...args, "--url", fixture.info.url];
      const result = await runControlOmb(command) as any;
      evidence.push({ command, result });
      return result;
    };
    try {
      const wrapper = join(fixture.info.dataDir, "stubborn-claude.mjs");
      const pidFile = join(fixture.info.dataDir, "owned-pids.json");
      const gate = join(fixture.info.dataDir, "finish.gate");
      const fake = pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href;
      const helper = "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);";
      writeFileSync(wrapper, [
        "#!/usr/bin/env node",
        "import { spawn } from 'node:child_process';",
        "import { once } from 'node:events';",
        "import { writeFileSync } from 'node:fs';",
        // A turn's process only: the account read and one-shot calls start Claude Code too.
        "if (process.argv.includes('--permission-prompt-tool') && !process.argv.includes('--no-session-persistence')) {",
        ignoresInterrupt ? "process.on('SIGTERM', () => {}); process.env.FAKE_CLAUDE_IGNORE_INTERRUPT = '1';" : "",
        `const child = spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: ['ignore', 'pipe', 'ignore'] });`,
        "await once(child.stdout, 'data');",
        `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));`,
        "}",
        "process.env.FAKE_CLAUDE_MODE = 'slow';",
        `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(gate)};`,
        `await import(${JSON.stringify(fake)});`,
      ].join("\n"), { mode: 0o700 });
      const configured = await fetch(`${fixture.info.url}/api/instances/claude`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ cli: wrapper }),
      });
      evidence.push({ method: "PATCH", path: "/api/instances/claude", body: { cli: wrapper }, status: configured.status });
      expect(configured.status).toBe(200);
      const created = await control(["new-bot", "--name", "Stop fixture"]);
      const botId = created.bot.id;
      const taskId = created.bot.activeTaskId;
      const target = ["--bot", botId, "--task", taskId];
      await control(["send", ...target, "--text", "Keep working until Stop"]);
      await expect.poll(() => existsSync(pidFile), { timeout: 10_000 }).toBe(true);
      pids.push(...JSON.parse(readFileSync(pidFile, "utf8")) as number[]);
      expect(pids.every(alive)).toBe(true);
      expect((await control(["wait", ...target, "--timeout", "1"])).status).toBe("timed-out");

      const started = Date.now();
      await control(["interrupt", ...target]);
      if (ignoresInterrupt) {
        // Still working: the CLI has not ended its turn, and its helper still owns work.
        expect((await control(["wait", ...target, "--timeout", "1"])).status).toBe("timed-out");
        expect(alive(pids[1]!)).toBe(true);
        expect((await control(["wait", ...target, "--timeout", "25"])).status).toBe("settled");
        expect(Date.now() - started).toBeLessThan(25_000);
        await expect.poll(() => pids.some(alive), { timeout: 10_000 }).toBe(false);
      } else {
        expect((await control(["wait", ...target, "--timeout", "5"])).status).toBe("settled");
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(alive(pids[0]!), "the process is kept for the next message").toBe(true);
      }
      evidence.push({ stoppedPids: [...pids], alive: pids.map(alive), elapsedMs: Date.now() - started });
      await control(["messages", ...target, "--limit", "10"]);

      rmSync(pidFile, { force: true });
      writeFileSync(gate, "finish");
      await control(["send", ...target, "--text", "Reply after Stop"]);
      expect((await control(["wait", ...target, "--timeout", "10"])).status).toBe("settled");
      // The next turn starts a process of its own either way: after a Stop its tool servers get new credentials.
      expect(existsSync(pidFile)).toBe(true);
      pids.push(...JSON.parse(readFileSync(pidFile, "utf8")) as number[]);
      const messages = await control(["messages", ...target, "--limit", "10"]);
      expect(messages.messages.some((message: any) => message.role === "bot" && message.text?.includes("Reply after Stop"))).toBe(true);
    } finally {
      // These are only the exact PIDs recorded by this fixture's wrapper.
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      const evidencePath = `${fixture.info.logPath}.json`;
      writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
      console.info(JSON.stringify({ ...fixture.info, evidencePath }));
      await fixture.close();
    }
  }, 60_000);
});
