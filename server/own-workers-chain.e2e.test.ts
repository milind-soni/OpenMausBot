// Main, a coordinator and its worker on one bot with features.ownWorkers, end to end on the scripted engine.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

const SETTLED = "Your downstream room requests have settled.";

async function fixture() {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (method: string, path: string, body?: unknown) =>
    request(path, body === undefined ? { method } : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  const planPath = join(session.info.dataDir, "room-plan.json");
  const evidence = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const turn = (key: string) => evidence().find((entry) => entry.planKey === key);
  const tools = (key: string): string[] => turn(key)?.evidence[0]?.result?.tools?.map((tool: { name: string }) => tool.name) ?? [];
  const node = (text: string) => readHandoffs(session.info.dataDir).find((entry) => entry.text === text);
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as Array<{ kind: string; text?: string; roomRequest?: { id: string; phase: string }; tool?: { output?: string } }>;
  return { session, cli, api, planPath, evidence, turn, tools, node, messages };
}

const open = (title: string, message: string, expectError = false) => ({ tool: "start_thread", arguments: { title, message, report_back: true }, expectError });

it("hands work from Main to a coordinator, whose own worker asks it back in place and reports up the chain", async () => {
  const { session, cli, api, planPath, turn, tools, node, messages, evidence } = await fixture();
  try {
    await api("PATCH", "/api/config", { features: { ownWorkers: true } });
    const bot = (await cli("new-bot", "--name", "Books")).bot;
    const rootText = "Reconcile the receipts and flag any unresolved rates.";
    const coordText = "Check the settlement dates and commission an independent rate check.";
    const leafText = "Check which rate applies to direct sales.";
    const question = "Which country does the sales ledger cover?";
    const answer = "The sales ledger covers the United States.";
    const leafReport = "Direct sales use the US rate of 7.25%.";
    const coordReport = "Settlement dates match; direct sales use the US rate of 7.25%.";
    const final = "Reconciled: settlement dates match and direct sales use the US rate of 7.25%.";
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "root-report", match: [SETTLED, rootText], reply: final },
      { key: "coord-report", match: [SETTLED, leafReport], reply: coordReport },
      { key: "coord-answers", match: [question, "answers \""], captureTurn: { leaf: "answers \"([^\"]+)\"" },
        steps: [{ tool: "coordinate_bots", arguments: { bot_ids: ["Books"], message: answer, answers: "{{leaf}}" } }], reply: "Answered the rate check." },
      { key: "leaf-resumed", match: [answer], reply: leafReport },
      { key: "leaf", match: [leafText], steps: [open("Deeper", "Open one more.", true), { tool: "coordinate_bots", arguments: { bot_ids: [bot.id], message: "x" }, expectError: true }],
        reply: `The ledger has no country column, so I can't pick the rate.\n\nNEEDS INPUT: ${question}\n\nWhat I found:\n- The ledger lists amounts in USD only.\n\nDefault: United Kingdom.` },
      { key: "coord", match: [coordText], steps: [open("Rate check", leafText)], reply: "Commissioned the rate check." },
      { key: "root", match: [rootText], steps: [open("Settlement dates", coordText)], reply: "Settlement dates are being checked." },
    ] } }));

    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", rootText);
    await expect.poll(() => node(rootText)?.status, { timeout: 60_000 }).toBe("completed");
    const root = node(rootText)!, coordinator = node(coordText)!, leaf = node(leafText)!;
    expect(coordinator).toMatchObject({ parentId: root.id, rootId: root.id, botId: bot.id, status: "completed", result: coordReport });
    expect(leaf).toMatchObject({ parentId: coordinator.id, rootId: root.id, botId: bot.id, status: "completed", result: leafReport, executions: 2 });
    expect(new Set([root.threadId, coordinator.threadId, leaf.threadId]).size).toBe(3);
    expect(turn("coord-answers")?.threadId).toBe(coordinator.threadId);
    expect(turn("leaf-resumed")?.threadId).toBe(leaf.threadId);

    expect(tools("root")).toContain("start_thread");
    expect(tools("coord")).toEqual(expect.arrayContaining(["start_thread", "coordinate_bots"]));
    expect(tools("leaf")).not.toContain("start_thread");
    expect(tools("leaf")).not.toContain("coordinate_bots");

    const rootMessages = await messages(root.threadId);
    expect(rootMessages.filter((row) => row.text === final)).toHaveLength(1);
    expect(rootMessages.some((row) => row.roomRequest?.id === leaf.id)).toBe(false);
    expect(rootMessages.some((row) => row.text?.includes(question))).toBe(false);
    const asked = (await messages(leaf.threadId)).filter((row) => row.kind === "options") as Array<{ text?: string; card?: Record<string, unknown> }>;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ text: question, card: { answered: "answer", answeredBy: { kind: "bot", name: "Books" }, answeredText: answer } });
    expect((await messages(coordinator.threadId)).filter((row) => row.roomRequest?.id === leaf.id && row.roomRequest.phase === "result")).toHaveLength(1);
    expect(evidence().some((entry) => entry.unplanned)).toBe(false);
  } finally {
    await session.close();
  }
}, 120_000);

it("keeps a coordinator's role through a restart that cuts its turn: the rerun opens its worker, which opens none", async () => {
  const server = await launchRestartableServer({ scripted: true });
  const cli = (...args: string[]) => runControlOmb([...args, "--url", server.url]) as Promise<any>;
  const api = (method: string, path: string, body?: unknown) =>
    request(path, body === undefined ? { method } : { method, body: JSON.stringify(body) }, server.url) as Promise<any>;
  const node = (text: string) => readHandoffs(server.dataDir).find((entry) => entry.text === text);
  const evidence = (): any[] => existsSync(`${server.planPath}.evidence.jsonl`)
    ? readFileSync(`${server.planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const tools = (key: string): string[] => evidence().find((entry) => entry.planKey === key)?.evidence[0]?.result?.tools?.map((tool: { name: string }) => tool.name) ?? [];
  try {
    await api("PATCH", "/api/config", { features: { ownWorkers: true } });
    const bot = (await cli("new-bot", "--name", "Books")).bot;
    const rootText = "Reconcile the receipts.", coordText = "Check the settlement dates and commission a rate check.", leafText = "Check the rate.";
    const leafReport = "The rate is 7.25%.";
    writeFileSync(server.planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "root-report", match: [SETTLED, rootText], reply: "Reconciled at 7.25%." },
      { key: "coord-report", match: [SETTLED, leafReport], reply: "Dates match; the rate is 7.25%." },
      { key: "leaf", match: [leafText], steps: [open("Deeper", "Open one more.", true)], reply: leafReport },
      { key: "coord-rerun", match: [coordText, "OpenMausBot restarted while your previous turn here was running"], steps: [open("Rate check", leafText)], reply: "Commissioned the rate check." },
      { key: "coord", match: [coordText], gateFile: join(server.dataDir, "never"), reply: "unreachable" },
      { key: "root", match: [rootText], steps: [open("Settlement dates", coordText)], reply: "Checking." },
    ] } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", rootText);
    await expect.poll(() => node(coordText)?.status, { timeout: 30_000 }).toBe("running");
    await expect.poll(() => node(rootText)?.status, { timeout: 30_000 }).toBe("waiting");

    await server.stop();
    await server.start();
    await expect.poll(() => node(rootText)?.status, { timeout: 60_000 }).toBe("completed");
    expect(node(coordText)).toMatchObject({ status: "completed", result: "Dates match; the rate is 7.25%." });
    expect(node(leafText)).toMatchObject({ parentId: node(coordText)!.id, status: "completed", result: leafReport });
    expect(tools("coord-rerun")).toContain("start_thread");
    expect(tools("leaf")).not.toContain("start_thread");
  } finally {
    await server.close();
  }
}, 150_000);

it("lets a coordinator retry a worker that failed, and the retry's report flows up", async () => {
  const { session, cli, api, planPath, node, evidence } = await fixture();
  try {
    await api("PATCH", "/api/config", { features: { ownWorkers: true } });
    const bot = (await cli("new-bot", "--name", "Books")).bot;
    const rootText = "Reconcile the receipts.", coordText = "Commission a rate check.", leafText = "Check the rate.", leafReport = "The rate is 7.25%.";
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "root-report", match: [SETTLED, rootText], reply: "Reconciled at 7.25%." },
      { key: "coord-report", match: [SETTLED, leafReport], reply: "The rate is 7.25%, on the second try." },
      { key: "coord-retry", match: [SETTLED, "failed (provider_error)"], steps: [open("Rate check, again", leafText)], reply: "Retrying the rate check." },
      { key: "leaf-1", match: [leafText], fail: true },
      { key: "leaf-2", match: [leafText], reply: leafReport },
      { key: "coord", match: [coordText], steps: [open("Rate check", leafText)], reply: "Commissioned the rate check." },
      { key: "root", match: [rootText], steps: [open("Settlement dates", coordText)], reply: "Checking." },
    ] } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", rootText);
    await expect.poll(() => node(rootText)?.status, { timeout: 60_000 }).toBe("completed");
    const coordinator = node(coordText)!;
    const tries = readHandoffs(session.info.dataDir).filter((entry) => entry.text === leafText);
    expect(tries.map((entry) => [entry.parentId, entry.status])).toEqual([[coordinator.id, "failed"], [coordinator.id, "completed"]]);
    expect(new Set(tries.map((entry) => entry.threadId)).size).toBe(2);
    expect(coordinator).toMatchObject({ status: "completed", result: "The rate is 7.25%, on the second try." });
    expect(evidence().some((entry) => entry.unplanned)).toBe(false);
  } finally {
    await session.close();
  }
}, 120_000);

it("keeps a job from opening jobs of its own with ownWorkers off", async () => {
  const { session, cli, api, planPath, node } = await fixture();
  try {
    await api("PATCH", "/api/config", { features: { ownWorkers: false } });
    const bot = (await cli("new-bot", "--name", "Books")).bot;
    const rootText = "Reconcile the receipts.", coordText = "Check the settlement dates.", leafText = "Check the rate.";
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "root-report", match: [SETTLED, rootText], reply: "Reconciled." },
      { key: "coord", match: [coordText], steps: [open("Rate check", leafText, true)], reply: "I could not commission the rate check." },
      { key: "root", match: [rootText], steps: [open("Settlement dates", coordText)], reply: "Checking." },
    ] } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", rootText);
    await expect.poll(() => node(rootText)?.status, { timeout: 30_000 }).toBe("completed");
    expect(node(coordText)).toMatchObject({ status: "completed", result: "I could not commission the rate check." });
    expect(node(leafText)).toBeUndefined();
  } finally {
    await session.close();
  }
}, 90_000);

it("keeps Main responsive while workers run, and stops only the chosen coordinator's subtree", async () => {
  const { session, cli, api, planPath, node } = await fixture();
  try {
    await api("PATCH", "/api/config", { features: { ownWorkers: true }, threads: { maxConcurrentPerBot: 2 } });
    const bot = (await cli("new-bot", "--name", "Ledger")).bot;
    const rootText = "Check the sales and returns ledgers independently.";
    const salesText = "Commission a separate check of the sales dates.";
    const datesText = "Check the sales dates.";
    const returnsText = "Check the returns ledger.";
    const mainText = "What is the name of the report?";
    const mainAnswer = "It is the quarterly ledger review.";
    const returnsGate = join(session.info.dataDir, "returns-release");
    const datesGate = join(session.info.dataDir, "dates-release");
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "root-report", match: [SETTLED, rootText], reply: "The returns ledger was checked. The sales check was stopped." },
      { key: "main", match: [mainText], reply: mainAnswer },
      { key: "dates", match: [datesText], gateFile: datesGate, reply: "The dates match." },
      { key: "returns", match: [returnsText], gateFile: returnsGate, reply: "The returns ledger balances." },
      { key: "sales", match: [salesText], steps: [open("Sales dates", datesText)], reply: "The sales dates are being checked." },
      { key: "root", match: [rootText], steps: [open("Sales", salesText), open("Returns", returnsText)], reply: "The ledger checks are running." },
    ] } }));
    const workers = () => [node(datesText)?.status, node(returnsText)?.status];
    const send = (text: string) => cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text);
    await send(rootText);
    await expect.poll(workers, { timeout: 30_000 }).toEqual(["running", "running"]);
    const root = node(rootText)!, sales = node(salesText)!;
    expect(node(datesText)).toMatchObject({ rootId: root.id, parentId: sales.id, botId: bot.id });

    await send(mainText);
    await expect.poll(() => node(mainText), { timeout: 20_000 }).toMatchObject({ status: "completed", result: mainAnswer });
    expect(workers()).toEqual(["running", "running"]);

    expect(await api("POST", `/api/threads/${root.threadId}/job/${sales.id}/stop`, {})).toMatchObject({ outcome: "stopped" });
    expect(node(salesText)?.status).toBe("cancelled");
    expect(workers()).toEqual(["cancelled", "running"]);
    writeFileSync(returnsGate, "finish");
    await expect.poll(() => node(returnsText)?.status, { timeout: 20_000 }).toBe("completed");
  } finally {
    await session.close();
  }
}, 90_000);

it("lets a coordinator send a follow-up to its worker after that worker reported", async () => {
  const { session, cli, api, planPath, node, evidence } = await fixture();
  try {
    await api("PATCH", "/api/config", { features: { ownWorkers: true } });
    const bot = (await cli("new-bot", "--name", "Books")).bot;
    const rootText = "Reconcile the receipts.", coordText = "Commission a rate check.", leafText = "Check the rate.", leafReport = "The rate is 7.25%.";
    const followText = "Now check the rate for returns.", followReport = "Returns use 7.25% too.", leafGate = join(session.info.dataDir, "leaf-release");
    const plan = (leafThread: string) => JSON.stringify({ [bot.id]: { script: [
      { key: "root-report", match: [SETTLED, rootText], reply: "Reconciled at 7.25%." },
      { key: "coord-final", match: [SETTLED, followReport], reply: "Sales and returns use 7.25%." },
      { key: "coord-follow", match: [SETTLED, leafReport], steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [bot.id], thread: leafThread, message: followText } }], reply: "Asked about returns." },
      { key: "follow", match: [followText], reply: followReport },
      { key: "leaf", match: [leafText], gateFile: leafGate, reply: leafReport },
      { key: "coord", match: [coordText], steps: [open("Rate check", leafText)], reply: "Commissioned the rate check." },
      { key: "root", match: [rootText], steps: [open("Settlement dates", coordText)], reply: "Checking." },
    ] } });
    writeFileSync(planPath, plan("unknown"));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", rootText);
    await expect.poll(() => node(leafText)?.status, { timeout: 30_000 }).toBe("running");
    writeFileSync(planPath, plan(node(leafText)!.threadId));
    writeFileSync(leafGate, "finish");
    await expect.poll(() => node(rootText)?.status, { timeout: 60_000 }).toBe("completed");
    const coordinator = node(coordText)!;
    expect(node(followText)).toMatchObject({ parentId: coordinator.id, threadId: node(leafText)!.threadId, status: "completed", result: followReport });
    expect(coordinator).toMatchObject({ status: "completed", result: "Sales and returns use 7.25%." });
    expect(evidence().some((entry) => entry.unplanned)).toBe(false);
  } finally {
    await session.close();
  }
}, 120_000);
