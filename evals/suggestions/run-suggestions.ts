// Plays each case through the suggestions engine with a real model and scores the cards it would post.
//
//   OMB_EVAL_LIVE=1 node --experimental-strip-types evals/suggestions/run-suggestions.ts --engine claudeAgent --model claude-opus-5-6 [--cli /path/to/claude] [--only id,id]
//   OMB_EVAL_LIVE=1 node --experimental-strip-types evals/suggestions/run-suggestions.ts --engine claudeAgent --again evals/reports/runs/suggestions-….json
//   node --experimental-strip-types evals/suggestions/run-suggestions.ts --again evals/reports/runs/suggestions-….json
//
// One look for each case and one more call for each card, about 66 calls on your account: never in CI, closed unless
// OMB_EVAL_LIVE=1. The report is saved after every case. `--again` alone scores the answers of a report and calls nothing;
// with OMB_EVAL_LIVE=1 and the engine it also plays the cases that report is missing, and adds them to it, unless the
// prompts or the cases changed since. The server's data folder is a temporary one, so nothing reads or writes ~/.openmausbot.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { AskedOfAll, Generate, LiveRow } from "./live.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The app's own way to this call, so the model, effort and tools are what a bot's suggestion gets. */
async function engineOf(engine: string, model: string, cli: string | undefined): Promise<{ generate: Generate; dispose(): Promise<void> }> {
  const { BUILT_IN_DRIVERS } = await import("../../server/drivers/builtIn.ts");
  const { createSideJobs } = await import("../../server/side-jobs.ts");
  const driver = BUILT_IN_DRIVERS.find((candidate) => candidate.driverKind === engine);
  if (!driver) throw new Error(`no engine ${engine}; known: ${BUILT_IN_DRIVERS.map((candidate) => candidate.driverKind).join(", ")}`);
  const environment = Object.fromEntries(["HOME", "USER", "PATH"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
  const instance = await driver.create({ instanceId: "eval", displayName: undefined, environment, enabled: true, config: driver.decodeConfig(cli ? { cli } : {}) });
  let usage: { input?: number; output?: number; costUsd?: number } = {};
  const writer = createSideJobs({
    bot: (id) => ({ id, name: "Eval", threadId: "eval", modelSelection: { instanceId: "eval", model } }),
    instance: () => instance, refusal: () => undefined, helper: () => null, assertWithinBudget: () => undefined,
    smallModels: { refused: () => new Set(), remember: () => undefined },
    book: ({ input, output, costUsd }, reported) => { usage = { ...(reported ? { input, output } : {}), ...(costUsd === null ? {} : { costUsd }) }; },
  }).text("suggestion", "eval");
  if (!writer) {
    await instance.dispose();
    throw new Error(`${engine} cannot make a background text call on ${model}`);
  }
  return {
    generate: async (prompt, { signal, timeoutMs }) => {
      usage = {};
      const text = await writer.generateText(prompt, { signal, timeoutMs });
      return { text, ...usage };
    },
    dispose: async () => { await instance.dispose(); },
  };
}

async function main(): Promise<void> {
  const text = { type: "string" } as const;
  const { again, only, cli, ...named } = parseArgs({ options: { engine: text, model: text, cli: text, only: text, again: text } }).values;
  const live = process.env.OMB_EVAL_LIVE === "1";
  if (!again && !live) {
    console.log("suggestions eval: skipped (set OMB_EVAL_LIVE=1; about 66 real model calls)");
    return;
  }
  const earlier = again ? JSON.parse(readFileSync(again, "utf8")) as { engine: string; model: string; cases: string[]; asked?: AskedOfAll; rows: LiveRow[] } : undefined;
  const { engine, model } = { ...named, ...(earlier && { engine: earlier.engine, model: earlier.model }) };
  if (!engine || !model) throw new Error("name the engine and its model: --engine claudeAgent --model claude-opus-5-6");
  const play = live && (!earlier || Boolean(named.engine));
  if (earlier && play && (named.engine !== engine || (named.model ?? model) !== model)) throw new Error(`that report is from ${engine}, ${model}: one report holds one model`);
  const dataDir = mkdtempSync(join(tmpdir(), "omb-suggestions-eval-"));
  process.env.OMB_DATA_DIR = dataDir;
  try {
    const { askedOf, changedSince, reportText, rowLine, runCases, totalLines } = await import("./live.ts");
    const all = (await import("./cases.ts")).loadCases();
    const cases = (earlier?.cases ?? only?.split(",") ?? all.map((testCase) => testCase.id)).map((id) => {
      const found = all.find((testCase) => testCase.id === id);
      if (!found) throw new Error(`no such case: ${id}`);
      return found;
    });
    const asked = await askedOf(cases);
    const source = play ? await engineOf(engine, model, cli) : undefined;
    try {
      console.log(`suggestions eval on ${engine}, ${model}${!earlier ? "" : play ? ", its missing cases played" : ", its earlier answers scored again"}`);
      const changed = earlier && !play && changedSince(earlier.asked ?? {}, asked), note = changed ? `these are answers to an older version: ${changed}` : undefined;
      if (note) console.log(note);
      const out = join(HERE, "..", "reports", "runs");
      const file = again?.replace(/\.json$/, "") ?? join(out, `suggestions-${model.replace(/[^\w.-]+/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      // The answers were paid for: scoring them again writes only a page of its own.
      const page = `${file}${play ? "" : "-again"}.md`;
      if (!again) mkdirSync(out, { recursive: true });
      const save = (rows: readonly LiveRow[], ended = false) => {
        if (play) {
          writeFileSync(`${file}.json.part`, JSON.stringify({ engine, model, cases: cases.map((testCase) => testCase.id), asked, rows }, null, 2));
          renameSync(`${file}.json.part`, `${file}.json`);
        }
        writeFileSync(page, reportText(rows, cases, ended, `Suggestions on ${engine}, ${model}`, note));
      };
      const { rows, ended } = await runCases(cases, source?.generate, { earlier, done: (row, sofar) => { console.log(rowLine(row)); save(sofar); } });
      save(rows, ended);
      for (const line of totalLines(rows, cases, ended)) console.log(line);
      console.log(`report: ${page}${play ? ", with every answer in the .json beside it" : ""}`);
    } finally {
      await source?.dispose();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
