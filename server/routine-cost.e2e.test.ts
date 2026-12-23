import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("lists what each routine run cost and the routine's average and month", async () => {
  const fixture = await launchVerificationServer();
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    return value;
  };
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Cost fixture", "--url", fixture.info.url]) as any;
    const { routine } = await api("POST", "/api/routines", {
      name: "Priced report", prompt: "Report.", botId: bot.id, enabled: true,
      schedule: { type: "cron", expression: "0 9 * * 1-5", timeZone: "UTC" },
    }, 201);
    expect(await api("GET", "/api/routine-costs")).toEqual({ runs: {}, routines: {} });
    expect(await api("GET", "/api/routines")).not.toHaveProperty("costs");

    const { run } = await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
    await expect.poll(async () => (await api("GET", "/api/routine-costs")).runs[run.id], { timeout: 15_000 }).toBeDefined();
    const costs = await api("GET", "/api/routine-costs");
    expect(costs.runs[run.id]).toEqual({ tokens: expect.any(Number), costUsd: expect.any(Number) });
    expect(costs.runs[run.id].costUsd).toBeGreaterThan(0);
    const summary = costs.routines[routine.id];
    expect(summary).toMatchObject({ runs: 1, perRunUsd: costs.runs[run.id].costUsd });
    expect(summary.monthlyUsd / summary.perRunUsd).toBeGreaterThanOrEqual(20);
    expect(summary.monthlyUsd / summary.perRunUsd).toBeLessThanOrEqual(23);

    await api("PUT", "/api/usage/caps", { server: { monthlyUsd: summary.monthlyUsd / 2 } });
    expect((await api("GET", "/api/routine-costs")).routines[routine.id].overCap).toBe(true);
  } finally {
    await fixture.close();
  }
}, 60_000);
