import { FixtureServer } from "../server/browser/cdp/testing/fixtures.ts";
import { forbiddenCommands, startChrome } from "../server/browser/cdp/testing/real-chrome.ts";
import { controlCases, exerciseTarget, mutationCases, recordCases, targetCases } from "../server/browser/cdp/testing/target-cases.ts";

const rounds = Number(process.argv[2] ?? 3);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) throw new Error("Pass a round count from 1 to 100.");
const timeoutMs = Number(process.argv[3] ?? 1_500);
if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error("Pass a timeout in ms from 100 to 30,000.");
const suite = process.argv[4] ?? "all";
if (!["targets", "controls", "mutations", "records", "all"].includes(suite)) throw new Error("Choose targets, controls, mutations, records or all.");
const scenarios = suite === "records" ? recordCases : suite === "mutations" ? mutationCases : suite === "controls" ? controlCases : suite === "targets" ? targetCases : [...targetCases, ...controlCases, ...mutationCases, ...recordCases];
const run = await startChrome("target-benchmark");
try {
  const fx = await FixtureServer.start();
  try {
    const page = await run.browser.waitForPage();
    await page.emulateSize({ width: 1280, height: 720 });
    const { product } = await run.browser.version();
    const samples = [];
    await exerciseTarget(fx, page, run.trace, targetCases[0]!, timeoutMs);
    for (let round = 0; round < rounds; round++) {
      const cases = round % 2 ? [...scenarios].reverse() : scenarios;
      for (const scenario of cases) {
        const result = await exerciseTarget(fx, page, run.trace, scenario, timeoutMs);
        samples.push({ round, ...result });
      }
    }
    const forbidden = forbiddenCommands(run.trace);
    if (forbidden.length) throw new Error(forbidden.join("\n"));
    const passed = samples.filter((sample) => sample.passed).length;
    const wrong = samples.filter((sample) => sample.wrong).length;
    console.log(JSON.stringify({ product, os: process.platform, arch: process.arch, node: process.version, suite, rounds, timeoutMs, passed, wrong, total: samples.length, samples }, null, 2));
    if (passed !== samples.length) process.exitCode = 1;
  } finally {
    await fx.close();
  }
} finally {
  await run.close();
}
