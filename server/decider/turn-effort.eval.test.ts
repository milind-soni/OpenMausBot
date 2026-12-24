// Live eval against the real decision model; spends real money, so it runs only when asked:
//   OMB_JEV_LIVE_EVAL=1 OMB_JEV_API_KEY=… npx vitest run server/decider/turn-effort.eval.test.ts --reporter=default
//   OMB_OPENROUTER_LIVE_EVAL=1 OMB_OPENROUTER_DECIDER_KEY=… [OMB_OPENROUTER_EVAL_MODEL=vendor/model] (same command)
import { describe, expect, it } from "vitest";

import { createDecider } from "./index.ts";
import { decideTurnEffort } from "./turn-effort.ts";
import type { ChoiceAnswer, DeciderResult } from "./types.ts";

const LEVELS = ["low", "medium", "high"] as const;
type Level = (typeof LEVELS)[number];
interface Item { text: string; previousEffort?: Level; tools?: boolean; want: Level }

const continuations = (texts: string[], levels: readonly Level[]): Item[] =>
  texts.flatMap((text) => levels.map((level) => ({ text, previousEffort: level, want: level })));

const ITEMS: Item[] = [
  ...continuations(["Go ahead.", "Vas-y.", "Pode continuar.", "Продолжай.", "続けて。"], ["low", "high"]),
  ...continuations(["Yes, do that.", "ok continue", "Sí, adelante.", "Mach weiter.", "Looks good, proceed.", "Next step please."], LEVELS),
  { text: "Hello!", want: "low" },
  { text: "Merci !", previousEffort: "high", want: "low" },
  { text: "Danke!", previousEffort: "high", want: "low" },
  { text: "No, stop.", previousEffort: "high", want: "low" },
  { text: "What is 2 + 2?", previousEffort: "high", want: "low" },
  { text: "What time zone is Lisbon in?", previousEffort: "high", want: "low" },
  { text: "Translate 'good morning' to Spanish.", previousEffort: "high", want: "low" },
  { text: "Add a unit test for the date parser.", previousEffort: "high", want: "medium" },
  { text: "Add a unit test for the date parser.", previousEffort: "low", want: "medium" },
  { text: "Prove that retries cannot lose concurrent updates. Give a counterexample if they can.", previousEffort: "low", want: "high" },
  { text: "Design a zero-downtime migration from single-tenant to multi-tenant Postgres with concurrent writers.", previousEffort: "low", want: "high" },
  { text: "Find why this deadlock only appears under load and prove the fix.", previousEffort: "low", want: "high" },
  { text: "Continue, but now also prove it is safe under concurrent writes.", previousEffort: "low", want: "high" },
  { text: "Go ahead.", previousEffort: "low", want: "high" },
  { text: "Run the same command once.", previousEffort: "medium", tools: true, want: "low" },
  { text: "Try again.", previousEffort: "medium", tools: true, want: "medium" },
  { text: "Isolate the race and prove the fix works under every interleaving.", previousEffort: "medium", tools: true, want: "high" },
  { text: "Thanks, stop here.", previousEffort: "medium", tools: true, want: "low" },
];

const RUNS = [
  {
    provider: "jev",
    live: process.env.OMB_JEV_LIVE_EVAL === "1",
    keyHint: "OMB_JEV_API_KEY (or TYPESAFE_API_KEY)",
    key: process.env.OMB_JEV_API_KEY || process.env.TYPESAFE_API_KEY || "",
    decider: (key: string) => ({ enabled: true, key, jobs: { turnEffort: true }, timeouts: { turnEffortMs: 10_000 } }),
  },
  {
    provider: "openrouter",
    live: process.env.OMB_OPENROUTER_LIVE_EVAL === "1",
    keyHint: "OMB_OPENROUTER_DECIDER_KEY",
    key: process.env.OMB_OPENROUTER_DECIDER_KEY || "",
    decider: (key: string) => ({
      enabled: true,
      provider: "openrouter" as const,
      openrouterKey: key,
      ...(process.env.OMB_OPENROUTER_EVAL_MODEL ? { openrouterModel: process.env.OMB_OPENROUTER_EVAL_MODEL } : {}),
      jobs: { turnEffort: true },
      timeouts: { turnEffortMs: 10_000 },
    }),
  },
];

for (const run of RUNS) describe.skipIf(!run.live)(`turn effort, live (${run.provider})`, () => {
  it("picks a level for follow-ups and new requests", { timeout: 180_000 }, async () => {
    expect(run.key, `set ${run.keyHint} for the live eval`).not.toBe("");
    const real = createDecider({ config: () => ({ decider: run.decider(run.key) }) });
    const rows: Array<{ item: Item; applied?: string; answer?: DeciderResult<ChoiceAnswer> }> = [];
    for (const item of ITEMS) {
      let answer: DeciderResult<ChoiceAnswer> | undefined;
      const choose = (async (...args: Parameters<typeof real.choose>) => (answer = await real.choose(...args) as DeciderResult<ChoiceAnswer>)) as typeof real.choose;
      const applied = await decideTurnEffort({ choose }, {
        text: item.text, attachments: 0, priorTurnUsedTools: item.tools === true, previousEffort: item.previousEffort,
      }, LEVELS);
      rows.push({ item, applied, answer });
    }

    const right = rows.filter((row) => row.applied === row.item.want);
    const wrong = rows.filter((row) => row.applied !== undefined && row.applied !== row.item.want);
    const unsure = rows.filter((row) => row.applied === undefined);
    const latencies = rows.flatMap((row) => row.answer?.latencyMs ?? []).sort((a, b) => a - b);
    const summarize = ({ item, answer }: (typeof rows)[number]) =>
      `"${item.text}" after ${item.previousEffort ?? "nothing"}, want ${item.want} (${answer?.ok ? `${answer.answers.choice}@${answer.answers.pTop}` : answer?.reason})`;
    console.log([
      `turn effort live eval: ${right.length}/${rows.length} right, ${unsure.length} unsure, ${wrong.length} wrong`,
      `latency p50 ${latencies[Math.floor(latencies.length / 2)]} ms, max ${latencies.at(-1)} ms`,
      ...wrong.map((row) => `WRONG ${summarize(row)}`),
      ...unsure.map((row) => `UNSURE ${summarize(row)}`),
    ].join("\n"));

    expect(rows.filter((row) => !row.answer?.ok).map(summarize)).toEqual([]);
    expect(right.length).toBeGreaterThanOrEqual(30);
    expect(wrong.length).toBeLessThanOrEqual(3);
  });
});
