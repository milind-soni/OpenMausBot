import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { importGraph } from "./ci-import-graph.mjs";
import { versionOnlyPackageJson } from "./ci-version-bump.mjs";
import {
  ALL_OS, AREA_CHECKS, ciOutputs, codeOfLine, DRAFT_SCOPE, FULL_CI_LABEL, FULL_LANE_EVENTS, FULL_SCOPE, IMPORT_SCOPED_JOBS, JOB_TESTS, jobReach, laneOf, LINUX_OS,
  affectedShards, MAIN_SCOPE, moveLinuxIntoStatic, NARROW_ON_MAIN, narrowMainScope, PR_AFFECTED_MAX_FILES, prAffectedChecks, prAffectedTests, PR_CORE_TESTS, PR_DEFERRED_E2E, prDeferredE2e, QUEUED_SCOPE, RENDERER_TESTS_ELSEWHERE, SELECTABLE_JOBS, selectCiScope,
  selectPushScope, SOURCE_GUARD_SKIP, SRC_OUTSIDE_RENDERER, VITEST_INCLUDE, VITEST_SUBSETS, vitestMatrix, WEB_SHARED, WINDOWS_LABEL, WINDOWS_OS, windowsReason, skipsPointerHelper,
} from "./ci-scope.mjs";
import { HOST_E2E } from "./testing/host-e2e.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("./ci-scope.mjs", import.meta.url));
const ALL = ["macos-latest", "ubuntu-latest", "windows-latest"];
const PR = ["ubuntu-latest", "windows-latest"];
const LINUX = ["ubuntu-latest"];
const MAIN = ["ubuntu-latest", "windows-latest"];
const SERVER_JOBS = ["build", "vitest", "behavior-evals", "packaged-server", "electron-smokes", "foss", "browser-identity", "browser-driver"];
/** Every vitest entry leaves out the source guards, which static runs. */
const GUARDS = SOURCE_GUARD_SKIP.join(" ");
const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(source = "src/page.ts") {
  const directory = mkdtempSync(join(tmpdir(), "omb-ci-scope-"));
  temporaryDirectories.push(directory);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "CI fixture");
  git("config", "user.email", "ci@example.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(dirname(join(directory, source)), { recursive: true });
  mkdirSync(join(directory, "docs"), { recursive: true });
  writeFileSync(join(directory, source), "source\n");
  git("add", "--", source);
  git("commit", "--quiet", "-m", "base");
  return { directory, git, base: git("rev-parse", "HEAD") };
}

function run(directory: string, event: string, payload: unknown) {
  const eventPath = join(directory, "event.json");
  const outputPath = join(directory, "output.txt");
  writeFileSync(eventPath, JSON.stringify(payload));
  const result = spawnSync(process.execPath, [script], {
    cwd: directory,
    env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath },
    encoding: "utf8",
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return { output: outputs(readFileSync(outputPath, "utf8")), stderr: result.stderr };
}

/** The GITHUB_OUTPUT lines ci-scope wrote, each value parsed. */
function outputs(text: string) {
  return Object.fromEntries(text.trimEnd().split("\n").map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), JSON.parse(line.slice(at + 1))];
  }));
}

const packaged = (oses: string[]) => oses.filter((os) => os !== "macos-latest");
const everything = (oses: string[]) => ({ jobs: SELECTABLE_JOBS, vitest_os: oses, packaged_server_os: packaged(oses), vitest_matrix: vitestMatrix(oses) });
const staticOnly = (oses: string[], build: boolean) => ({ jobs: build ? ["build"] : [], vitest_os: oses, packaged_server_os: packaged(oses), vitest_matrix: vitestMatrix(oses) });
/** What a push to main and a merge group run: Linux's and Windows' shards, the macOS smokes and the short Linux checks. */
const MAIN_JOBS = ["build", "vitest", "behavior-evals", "packaged-server", "electron-smokes", "foss", "control-plane", "ui-smoke", "browser-identity"];
const mainLane = (oses = MAIN) => ({ jobs: MAIN_JOBS, vitest_os: oses, packaged_server_os: oses, vitest_matrix: vitestMatrix(oses) });
/** What a pull request runs in a fixture repository, which has no test files: a change that runs Linux runs only the
 * tests it reaches (none there) and the subsets its language packs add. */
function prRun(files: string[], oses: string[]) {
  const scope = selectCiScope(files);
  const pointer = scope.checks.includes("electron-smokes") && skipsPointerHelper(files, scope) ? { skip_pointer_helper: true } : {};
  if (!scope.checks.includes("linux-tests")) return { ...ciOutputs(scope, oses, { lane: "pr" }), ...pointer };
  return { ...ciOutputs({ ...scope, checks: [...new Set([...scope.checks, ...prAffectedChecks(files)])].sort() }, oses, { lane: "pr", only: [] }), ...pointer };
}
/** Main's lane for a push that changes nothing the control-plane checks or the broker deploy read. */
const mainLaneNoDeploy = (oses = MAIN) => ({ ...mainLane(oses), jobs: MAIN_JOBS.filter((job) => job !== "control-plane") });

describe("vitest matrix", () => {
  it("gives Linux and Windows eight shards each and macOS four, and only Linux every e2e file", () => {
    const { include } = vitestMatrix(["macos-latest", "ubuntu-latest", "windows-latest"]);
    const count = (os: string) => include.filter((entry) => entry.os === os).length;
    expect([count("ubuntu-latest"), count("windows-latest"), count("macos-latest")]).toEqual([8, 8, 5]);
    expect(include.find((entry) => entry.os === "windows-latest" && entry.shard === 8))
      .toEqual({ os: "windows-latest", part: "shard 8/8", shard: 8, shards: 8, files: "", skip: GUARDS, e2e: "host", node_tests: false, workers: 2 });
    expect(include.filter((entry) => entry.node_tests).map((entry) => [entry.os, entry.shard]))
      .toEqual([["macos-latest", 1], ["ubuntu-latest", 1], ["windows-latest", 1]]);
    expect(include.filter((entry) => entry.e2e === "all").every((entry) => entry.os === "ubuntu-latest")).toBe(true);
  });

  it("keeps a pull request's shards off macOS", () => {
    expect(vitestMatrix(["ubuntu-latest", "windows-latest"]).include.some((entry) => entry.os === "macos-latest")).toBe(false);
  });

  it("gives a pull request four Windows shards of four files at once, Linux's eight as main has, and its left-out files", () => {
    const { include } = vitestMatrix(["ubuntu-latest", "windows-latest"], { lane: "pr", skip: ["server/a.e2e.test.ts", "server/b.e2e.test.ts"] });
    const windows = include.filter((entry) => entry.os === "windows-latest");
    expect(windows.map((entry) => [entry.part, entry.workers])).toEqual([1, 2, 3, 4].map((shard) => [`shard ${shard}/4`, 4]));
    expect(include.filter((entry) => entry.os === "ubuntu-latest").map((entry) => [entry.part, entry.workers]))
      .toEqual(vitestMatrix(["ubuntu-latest"]).include.map((entry) => [entry.part, entry.workers]));
    expect(include.every((entry) => entry.skip === `${GUARDS} server/a.e2e.test.ts server/b.e2e.test.ts`)).toBe(true);
    expect(ciOutputs(MAIN_SCOPE, MAIN).vitest_matrix).toEqual(vitestMatrix(MAIN));
    expect(vitestMatrix(MAIN).include.filter((entry) => entry.os === "windows-latest")).toHaveLength(8);
  });
});

describe("slow e2e files on a pull request", () => {
  // test -> own module -> server/index.ts (which reaches a server module), and the harness -> its own module.
  const edges: Record<string, string[]> = {
    "server/slow.e2e.test.ts": ["server/feature.ts", "scripts/control-omb.ts"],
    "server/feature.ts": ["server/feature-helper.ts"],
    "scripts/control-omb.ts": ["server/index.ts", "server/headless/client.ts"],
    "server/index.ts": ["server/other.ts", "server/feature.ts"],
  };
  const graph = { closure: (entries: string[], { stop = new Set<string>() } = {}) => {
    const seen = new Set<string>();
    for (const pending = [...entries]; pending.length > 0;) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      if (!stop.has(file)) pending.push(...edges[file] ?? []);
    }
    return [...seen];
  } };
  it("runs one when the change reaches its own code, and leaves it to main otherwise", () => {
    const deferred = (files: string[]) => prDeferredE2e(files, graph, { "server/slow.e2e.test.ts": ["server/wired/"] }).length === 1;
    // The test, what it loads, a file named for it, a path listed with it, and anything but code beside its own files.
    for (const file of ["server/slow.e2e.test.ts", "server/feature.ts", "server/feature-helper.ts", "server/feature-fixture.json",
      "electron/slow-main.mjs", "server/wired/part.ts"]) expect(deferred([file]), file).toBe(false);
    // What only the server it starts loads, the server's entry itself, and the harness every e2e file shares.
    for (const file of ["server/other.ts", "server/index.ts", "scripts/control-omb.ts", "server/headless/client.ts", "src/App.tsx"]) expect(deferred([file]), file).toBe(true);
  });

  it("lists only e2e files there are, never one that caught a real break on a pull request", () => {
    const listed = Object.keys(PR_DEFERRED_E2E);
    for (const file of listed) expect(existsSync(join(ROOT, file)), file).toBe(true);
    expect(listed.every((file) => file.endsWith(".e2e.test.ts"))).toBe(true);
    for (const caught of ["server/cloud-team.e2e.test.ts", "server/delta-context.e2e.test.ts", "server/direct-coordination.e2e.test.ts",
      "server/context-compaction.e2e.test.ts"]) expect(listed, `${caught} caught a real break on a pull request`).not.toContain(caught);
    // On this repository a change to a file's own module keeps it, and a change only server/index.ts makes does not.
    const real = importGraph(ROOT);
    expect(prDeferredE2e(["server/host/outside-fence.ts"], real)).not.toContain("server/outside-lineage.e2e.test.ts");
    expect(prDeferredE2e(["server/index.ts"], real)).toEqual(listed);
    // The code each one exercises through its fixture or the server, not its imports: the move's main-process side, the
    // retries an incident reports, the lent Mac's memory lock, the coordination store.
    for (const [changed, test] of [["electron/own-home-main.mjs", "server/own-home.e2e.test.ts"], ["server/move-freeze.ts", "server/own-home.e2e.test.ts"],
      ["server/incidents.ts", "server/incidents.e2e.test.ts"], ["server/routine-recovery.ts", "server/incidents.e2e.test.ts"],
      ["server/lending-memory.ts", "server/cloud-lending-memory.e2e.test.ts"], ["server/runtime/store.ts", "server/room-coordination.e2e.test.ts"]])
      expect(prDeferredE2e([changed], real), changed).not.toContain(test);
  });
});

describe("a pull request's own Linux tests", () => {
  // test -> its module; the e2e test -> its module and the harness; the harness -> the server's entry -> everything.
  const edges: Record<string, string[]> = {
    "server/feature.test.ts": ["server/feature.ts"],
    "server/other.test.ts": ["server/other.ts"],
    "server/feature.ts": ["shared/wire.ts"],
    "server/flow.e2e.test.ts": ["server/flow-helper.ts", "scripts/control-omb.ts"],
    "scripts/control-omb.ts": ["server/index.ts", "server/config.ts"],
    "server/index.ts": ["server/feature.ts", "server/other.ts"],
    "server/testing/setup.ts": [],
    "src/testing/all-locales.ts": ["src/locales/en.json", "src/locales/de.json"],
  };
  const graph = { closure: (entries: string[], { stop = new Set<string>() } = {}) => {
    const seen = new Set<string>();
    for (const pending = [...entries]; pending.length > 0;) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      if (!stop.has(file)) pending.push(...edges[file] ?? []);
    }
    return [...seen];
  } };
  const tracked = ["server/feature.test.ts", "server/other.test.ts", "server/flow.e2e.test.ts", "server/limit-reset.e2e.test.ts", ...PR_CORE_TESTS,
    "server/feature.ts", "server/other.ts", "README.md"];
  const core = [...PR_CORE_TESTS].sort();
  const affected = (files: string[]) => prAffectedTests(files, graph, tracked)?.filter((test) => !PR_CORE_TESTS.includes(test)).sort() ?? null;

  it("runs the tests whose own code changed, and the core e2e files always", () => {
    expect(affected(["server/feature.ts"])).toEqual(["server/feature.test.ts"]);
    expect(affected(["shared/wire.ts"])).toEqual(["server/feature.test.ts"]);
    expect(affected(["server/flow-helper.ts"])).toEqual(["server/flow.e2e.test.ts"]);
    expect(affected(["server/other.test.ts"])).toEqual(["server/other.test.ts"]);
    // A file named for a test, and anything but code beside what a test loads.
    expect(affected(["server/limit-resets.ts"])).toEqual(["server/limit-reset.e2e.test.ts"]);
    expect(affected(["shared/wire-fixture.json"])).toEqual(["server/feature.test.ts"]);
    // Beside what the harness loads (server/config.ts), it reaches every e2e file.
    expect(affected(["server/feature-fixture.json"])).toBeNull();
    expect(affected(["README.md"])).toEqual([]);
    expect(prAffectedTests(["README.md"], graph, tracked)?.sort()).toEqual(core);
  });

  it("runs every file for what every e2e fixture or test setup loads, the server's entry included, but not for a language pack", () => {
    for (const file of ["scripts/control-omb.ts", "server/config.ts", "server/index.ts", "src/testing/all-locales.ts"]) {
      expect(prAffectedTests([file], graph, tracked), file).toBeNull();
    }
    expect(affected(["src/locales/de.json"])).toEqual([]);
    expect(prAffectedChecks(["src/locales/de.json", "server/feature.ts"])).toEqual(["locale-tests"]);
    expect(prAffectedChecks(["src/locales/en.json"])).toEqual(["locale-tests", "web-tests"]);
    expect(prAffectedChecks(["server/feature.ts"])).toEqual([]);
  });

  it("runs every file past its limit", () => {
    const many = Array.from({ length: PR_AFFECTED_MAX_FILES - PR_CORE_TESTS.length + 1 }, (_, i) => `server/many-${i}.test.ts`);
    for (const test of many) edges[test] = ["server/hub.ts"];
    expect(prAffectedTests(["server/hub.ts"], graph, [...tracked, ...many])).toBeNull();
    expect(prAffectedTests(["server/hub.ts"], graph, [...tracked, ...many.slice(1)])).toHaveLength(PR_AFFECTED_MAX_FILES);
  });

  it("names core e2e files there are, the ones that caught a real break on a pull request among them", () => {
    for (const test of PR_CORE_TESTS) expect(existsSync(join(ROOT, test)), test).toBe(true);
    for (const caught of ["server/cloud-team.e2e.test.ts", "server/delta-context.e2e.test.ts", "server/direct-coordination.e2e.test.ts",
      "server/context-compaction.e2e.test.ts"]) expect(PR_CORE_TESTS).toContain(caught);
  });

  it("takes shards by recorded seconds, about six minutes of four files at once each, up to a full run's", () => {
    expect(affectedShards(["a.test.ts"], { "a.test.ts": 30 })).toBe(1);
    expect(affectedShards(["a.test.ts", "b.test.ts"], { "a.test.ts": 1500, "b.test.ts": 1500 })).toBe(3);
    expect(affectedShards(["a.test.ts"], { "a.test.ts": 1e6 })).toBe(8);
    // An e2e file without a recorded time counts the median e2e file's.
    expect(affectedShards(["new.e2e.test.ts", "x.test.ts"], { "a.e2e.test.ts": 2000, "b.e2e.test.ts": 2000, "c.e2e.test.ts": 1 })).toBe(2);
  });

  it("runs the list on Linux beside the subsets its scope selects, leaving out the source guards, and nothing for an empty list", () => {
    const out = ciOutputs({ checks: ["build", "docs-tests", "host-tests", "linux-tests"] }, PR, { lane: "pr", only: ["server/a.test.ts", "server/b.test.ts"] });
    const linux = out.vitest_matrix.include.filter((entry: { os: string }) => entry.os === "ubuntu-latest");
    expect(linux).toEqual([
      { os: "ubuntu-latest", part: "affected tests", shard: 1, shards: 1, files: "server/a.test.ts server/b.test.ts", skip: GUARDS, e2e: "all", node_tests: true, workers: 4 },
      { os: "ubuntu-latest", part: "docs tests", shard: 1, shards: 1, files: VITEST_SUBSETS["docs-tests"].files.join(" "), skip: GUARDS, e2e: "all", node_tests: false, workers: 4 },
    ]);
    expect(out.vitest_matrix.include.filter((entry: { os: string }) => entry.os === "windows-latest")).toHaveLength(4);
    expect(ciOutputs({ checks: ["linux-tests"] }, LINUX, { lane: "pr", only: [] }).jobs).toEqual([]);
  });

  it.each(["server/unusual file.test.ts", "server/a;b.test.ts", "--option.test.ts"])("rejects the selection instead of dropping %s", (name) => {
    const select = (only: string[]) => ciOutputs({ checks: ["linux-tests"] }, LINUX, { lane: "pr", only });
    expect(() => select([name])).toThrow(/unsupported path/);
    expect(() => select(["server/a.test.ts", name])).toThrow(/unsupported path/);
  });

  it("names the test files vite.config.ts includes", () => {
    const config = readFileSync(join(ROOT, "vite.config.ts"), "utf8");
    const globs = [...config.slice(config.indexOf("const include = ["), config.indexOf("];", config.indexOf("const include = ["))).matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(globs).toEqual(["evals/**/*.test.ts", "server/**/*.test.ts", "electron/**/*.test.mjs", "src/**/*.test.ts", "shared/**/*.test.ts",
      "packages/**/*.test.ts", "companion/**/*.test.ts", "enterprise/**/*.test.ts", "connector/**/*.test.ts", "scripts/**/*.test.mjs", "scripts/**/*.test.ts"]);
    for (const glob of globs) {
      const [folder, , name] = glob.split("/");
      expect(VITEST_INCLUDE.test(`${folder}/deep/x${name.slice(1)}`), glob).toBe(true);
    }
    expect(VITEST_INCLUDE.test("src/App.test.tsx")).toBe(false);
    expect(VITEST_INCLUDE.test("relay/src/a.test.ts")).toBe(false);
  });
});

/** A `reach` under which no changed file reaches an import-scoped job. */
const reachNothing = Object.fromEntries(Object.keys(IMPORT_SCOPED_JOBS).map((job) => [job, () => false]));
const checks = (...areas: string[]) => [...new Set(areas.flatMap((area) => AREA_CHECKS[area as keyof typeof AREA_CHECKS]))].sort();

describe("CI path scope", () => {
  it("runs only the docs tests, without the build, for documentation, its evidence and the docs site", () => {
    expect(selectCiScope([
      "README.md", "AGENTS.md", "docs/guide.md", "docs/nested/guide.md", ".github/FUNDING.yml", "apps/docs/content/index.mdx",
      "docs/verification/evidence/mentions/rtl-dom.json", "docs/screenshots/home.png",
    ])).toEqual({ areas: ["docs"], checks: ["docs-tests"] });
  });

  it("runs a test under scripts/ wherever the suite runs, and in a job only when the job runs that test", () => {
    expect(selectCiScope(["scripts/generate-locale.test.mjs"])).toEqual({ areas: ["script-tests"], checks: ["host-tests", "linux-tests"] });
    expect(selectCiScope(["scripts/generate-locale.test.mjs", "scripts/testing/control-omb-ui.e2e.test.ts"]))
      .toEqual({ areas: ["script-tests"], checks: ["host-tests", "linux-tests", "ui-smoke"] });
    expect(selectCiScope(["scripts/testing/browser-passkey.e2e.test.ts"]).checks).toEqual(["browser-identity", "host-tests", "linux-tests"]);
    expect(selectCiScope(["server/browser/cdp/s4-dialogs.e2e.test.ts"], { reach: reachNothing }).checks).toContain("browser-driver");
  });

  it("runs the build, the renderer's tests on two shards and the renderer smoke for a renderer change", () => {
    expect(selectCiScope(["src/App.tsx", "public/icon.svg", "cloud-buy-preview.html", "docs/guide.md"]))
      .toEqual({ areas: ["docs", "web"], checks: ["build", "docs-tests", "ui-smoke", "web-tests"] });
  });

  it.each(WEB_SHARED.map((file) => [file]))("runs every Linux shard for %s, which tests outside the renderer load", (file) => {
    expect(selectCiScope([file])).toEqual({ areas: ["web-shared"], checks: ["build", "linux-tests", "ui-smoke"] });
    expect(selectCiScope(["src/App.tsx", file]).checks).toEqual(["build", "linux-tests", "ui-smoke", "web-tests"]);
  });

  it("runs the locale tests alone for translations, their tests and their hashes", () => {
    expect(selectCiScope(["src/locales/de.json", "src/locales/source-hashes.json", "src/locales/words.test.ts"]))
      .toEqual({ areas: ["locales"], checks: ["build", "locale-tests"] });
    expect(selectCiScope(["src/locales/index.ts"]).areas).toEqual(["web-shared"]);
  });

  it.each([
    ["server/index.ts"], ["shared/types.ts"], ["companion/src/index.ts"], ["enterprise/license.ts"], ["evals/runners/run-evals.ts"],
    ["skills/pdf/SKILL.md"], ["cloudflare/composio-broker/src/index.ts"], ["Dockerfile"], ["deploy/podman/run.sh"],
    ...SRC_OUTSIDE_RENDERER.map((file) => [file]),
  ])("runs every check that runs the server for %j", (file) => {
    expect(selectCiScope([file])).toEqual({ areas: ["server"], checks: checks("server") });
  });

  it.each([["electron/cua.mjs"], ["electron/shared-computer-access.mjs"], ["electron/capabilities.cjs"], ["electron/screen-status.mjs"]])(
    "runs the Windows computer-control smokes too for %j, which they start as the installed app does", (file) => {
      expect(selectCiScope([file])).toEqual({ areas: ["windows-computer-control"], checks: checks("server", "windows-computer-control") });
      expect(selectCiScope([file]).checks).toContain("windows-cua");
    });

  it.each([["electron/main.mjs"], ["build/icon.icns"], ["electron-builder.yml"], ["index.html"], ["rail.html"], ["point.html"], ["native/pointer/Package.swift"]])(
    "runs the server's checks, the Linux package and the renderer smoke for the desktop's %j", (file) => {
      expect(selectCiScope([file])).toEqual({ areas: ["desktop"], checks: [...checks("server"), "package-linux", "ui-smoke"].sort() });
    });

  it("leaves the Linux package and the renderer smoke to main for a server change", () => {
    for (const job of ["package-linux", "ui-smoke"]) expect(selectCiScope(["server/index.ts"]).checks, job).not.toContain(job);
    expect(selectCiScope(["server/index.ts", "src/App.tsx"]).checks).toContain("ui-smoke");
    expect(selectCiScope(["scripts/testing/control-omb-ui.e2e.test.ts"]).checks).toContain("ui-smoke");
  });

  it("runs nothing beyond static, which validates them, for the announcements file, its schema and pictures", () => {
    expect(selectCiScope(["announcements/announcements.json", "announcements/announcements.schema.json", "announcements/images/phone.png"]))
      .toEqual({ areas: ["announcements"], checks: [] });
    expect(selectCiScope(["announcements/announcements.json", "docs/announcements.md"])).toEqual({ areas: ["announcements", "docs"], checks: ["docs-tests"] });
  });

  it("runs only the control-plane job for the control plane", () => {
    expect(selectCiScope(["cloudflare/control-plane/src/index.ts"])).toEqual({ areas: ["control-plane"], checks: ["control-plane"] });
  });

  it.each([["relay/src/server.ts"], ["relay/pnpm-lock.yaml"], ["relay/Dockerfile"], ["relay/deploy/Caddyfile"], ["relay/README.md"]])(
    "runs only the relay job for the relay's %j", (file) => {
      expect(selectCiScope([file])).toEqual({ areas: ["relay"], checks: ["relay"] });
    });

  it("runs the server's checks and the relay's for the shared E2E vectors, which the relay keeps a pinned copy of", () => {
    expect(selectCiScope(["companion/src/e2e/vectors/v1.json"])).toEqual({ areas: ["e2e-vectors"], checks: [...checks("server"), "relay"].sort() });
    expect(selectCiScope(["companion/src/e2e/noise.ts"])).toEqual({ areas: ["server"], checks: checks("server") });
  });

  it("selects every area's checks for a change across areas, and the Linux shards for the renderer's and the locale tests together", () => {
    expect(selectCiScope(["src/App.tsx", "src/locales/de.json", "cloudflare/control-plane/src/index.ts"]))
      .toEqual({ areas: ["control-plane", "locales", "web"], checks: ["build", "control-plane", "linux-tests", "ui-smoke"] });
  });

  it.each([["scripts/ci-scope.mjs"], ["scripts/ci-import-graph.mjs"], ["scripts/ci-linux-lanes.mjs"], ["scripts/ci-version-bump.mjs"]])(
    "runs the Linux shards, and Windows only for a reason, for the scripts that pick the jobs: %j", (file) => {
      expect(selectCiScope([file])).toEqual({ areas: ["ci-selection"], checks: ["host-tests", "linux-tests"] });
      expect(selectCiScope([file, "server/new.e2e.test.ts"])).toEqual({ areas: ["ci-selection", "server"], checks: checks("server") });
    });

  it.each([
    [".github/workflows/docker.yml"], [".github/workflows/release.yml"], [".github/workflows/ci-stop-closed.yml"], [".github/CODEOWNERS"],
    [".github/pull_request_template.md"], [".github/ISSUE_TEMPLATE/bug.yml"], [".github/release.yml"],
  ])("runs nothing beyond static for %j, which no CI job runs", (file) => {
    expect(selectCiScope([file])).toEqual({ areas: ["github"], checks: [] });
  });

  it("keeps filenames containing newlines as one path that can affect anything", () => {
    expect(selectCiScope(["src/first.md\nsecond.md"])).toEqual(FULL_SCOPE);
    expect(selectCiScope(["first\nsecond.md"])).toEqual(FULL_SCOPE);
  });

  it.each([
    [], [""], ["docs/../server/file.md"], ["./src/App.tsx"],
    [".github/workflows/ci.yml"], [".github/workflows/ci.yml.orig"], [".github/actions/setup/action.yml"], ["scripts/testing/host-e2e.ts"], [".gitattributes"],
    ["package.json"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"], ["tsconfig.json"], ["vite.config.ts"], [".oxlintrc.json"],
    ["third_party/browser/agent-browser-windows-stdio.patch"], ["scripts/testing/ci-retry-runner.ts"], ["unknown/file"], ["src/App.tsx", "package.json"],
  ])("runs everything for %j", (...files) => {
    expect(selectCiScope(files)).toEqual(FULL_SCOPE);
  });

  it("lists every check in some area and every check of an area in the full scope", () => {
    const named = new Set(Object.values(AREA_CHECKS).flat());
    for (const job of SELECTABLE_JOBS.filter((job) => job !== "vitest")) expect(named.has(job), job).toBe(true);
    for (const check of named) expect(check in VITEST_SUBSETS || FULL_SCOPE.checks.includes(check), check).toBe(true);
  });
});

describe("CI outputs", () => {
  it("runs a renderer change's tests on two Linux shards, with the Electron node tests", () => {
    const out = ciOutputs(selectCiScope(["src/App.tsx"]), PR);
    expect(out).toMatchObject({ jobs: ["build", "vitest", "ui-smoke"], vitest_os: PR, packaged_server_os: PR });
    expect(out.vitest_matrix.include).toEqual([1, 2].map((shard) => ({
      os: "ubuntu-latest", part: `renderer tests ${shard}/2`, shard, shards: 2,
      files: VITEST_SUBSETS["web-tests"].files.join(" "), skip: GUARDS, e2e: "all", node_tests: shard === 1, workers: 4,
    })));
    expect(VITEST_SUBSETS["web-tests"].files.slice(0, 3)).toEqual(["src/", "scripts/", "electron/"]);
  });

  it("runs a server change's tests on Linux and Windows, and its other checks", () => {
    expect(ciOutputs(selectCiScope(["server/index.ts"]), PR)).toEqual({ jobs: SERVER_JOBS, vitest_os: PR, packaged_server_os: PR, vitest_matrix: vitestMatrix(PR) });
  });

  it("runs the locale tests in their own shards, with the Electron node tests, when no full Linux run covers them", () => {
    const out = ciOutputs(selectCiScope(["src/locales/de.json"]), PR);
    expect(out.jobs).toEqual(["build", "vitest"]);
    expect(VITEST_SUBSETS["locale-tests"].files).toEqual([
      "src/",
      "electron/cua-launch.test.mjs",
      "electron/cua-watch-restart.test.mjs",
      "electron/cua-windows-isolation.test.mjs",
      "electron/menu.test.mjs",
      "electron/phone-key-credential.test.mjs",
      "electron/updater.test.mjs",
      "scripts/generate-locale.test.mjs",
      "scripts/testing/bot-tools-ui.e2e.test.ts",
      "scripts/testing/department-access-ui.e2e.test.ts",
      "scripts/testing/department-reach-ui.e2e.test.ts",
      "scripts/testing/key-readback.e2e.test.ts",
      "scripts/testing/one-workspace-ui.e2e.test.ts",
      "scripts/testing/point-and-tell.e2e.test.ts",
      "scripts/testing/rail-profile-ui.e2e.test.ts",
      "scripts/testing/routine-model-ui.e2e.test.ts",
      "scripts/testing/secret-card-descriptions.test.ts",
      "scripts/testing/team-conversation-share-ui.e2e.test.ts",
      "scripts/testing/team-own-chat.e2e.test.ts",
      "scripts/testing/team-private-default-ui.e2e.test.ts",
      "scripts/testing/team-reach-ui.e2e.test.ts",
      "scripts/testing/team-side-switch-ui.e2e.test.ts",
      "scripts/testing/work-status-ui.e2e.test.ts",
      "server/body-thread-guards.e2e.test.ts",
      "server/bot-link-mesh.e2e.test.ts",
      "server/bot-link-servers.e2e.test.ts",
      "server/bot-move-places.e2e.test.ts",
      "server/check-work-team.e2e.test.ts",
      "server/client-notifications.e2e.test.ts",
      "server/cloud-connections.e2e.test.ts",
      "server/cloud-lending-browser.e2e.test.ts",
      "server/cloud-lending-chrome.e2e.test.ts",
      "server/cloud-lending-memory.e2e.test.ts",
      "server/cloud-lending.e2e.test.ts",
      "server/cloud-lent-mcp.e2e.test.ts",
      "server/cloud-personal-msteams.e2e.test.ts",
      "server/cloud-personal-slack.e2e.test.ts",
      "server/cloud-copy.e2e.test.ts",
      "server/cloud-copy-chief.e2e.test.ts",
      "server/cloud-copy-own.e2e.test.ts",
      "server/cloud-send-all-bots.e2e.test.ts",
      "server/cloud-send-kinds.e2e.test.ts",
      "server/cloud-send-move.e2e.test.ts",
      "server/cloud-send-rooms.e2e.test.ts",
      "server/cloud-send-routine-merge.e2e.test.ts",
      "server/cloud-send-store.e2e.test.ts",
      "server/cloud-send.e2e.test.ts",
      "server/cloud-sync.e2e.test.ts",
      "server/cloud-team-asker-owns.e2e.test.ts",
      "server/cloud-team-away.e2e.test.ts",
      "server/cloud-team-bitwarden.e2e.test.ts",
      "server/cloud-team-board.e2e.test.ts",
      "server/cloud-team-board-dispatch.e2e.test.ts",
      "server/cloud-team-box-audience.e2e.test.ts",
      "server/cloud-team-browser.e2e.test.ts",
      "server/cloud-team-check-backs.e2e.test.ts",
      "server/cloud-team-connections.e2e.test.ts",
      "server/cloud-team-conversation-share.e2e.test.ts",
      "server/cloud-team-engine-homes.e2e.test.ts",
      "server/cloud-team-files.e2e.test.ts",
      "server/cloud-team-folder-removal.e2e.test.ts",
      "server/cloud-team-gateway-mcp.e2e.test.ts",
      "server/cloud-team-inbox.e2e.test.ts",
      "server/cloud-team-inbox-reasons.e2e.test.ts",
      "server/cloud-team-included-hosting.e2e.test.ts",
      "server/cloud-team-mausbot-reach.e2e.test.ts",
      "server/cloud-team-member-secrets.e2e.test.ts",
      "server/cloud-team-network-connector.e2e.test.ts",
      "server/cloud-team-new-chat-private.e2e.test.ts",
      "server/cloud-team-onepassword.e2e.test.ts",
      "server/cloud-team-open-reach.e2e.test.ts",
      "server/cloud-team-own-key-apps.e2e.test.ts",
      "server/cloud-team-owners.e2e.test.ts",
      "server/cloud-team-people.e2e.test.ts",
      "server/cloud-team-per-person.e2e.test.ts",
      "server/cloud-team-phone-push.e2e.test.ts",
      "server/cloud-team-phones.e2e.test.ts",
      "server/cloud-team-pictures.e2e.test.ts",
      "server/cloud-team-presence.e2e.test.ts",
      "server/cloud-team-privacy-holes.e2e.test.ts",
      "server/cloud-team-private-default.e2e.test.ts",
      "server/cloud-team-private.e2e.test.ts",
      "server/cloud-team-profile.e2e.test.ts",
      "server/cloud-team-msteams.e2e.test.ts",
      "server/cloud-team-slack.e2e.test.ts",
      "server/cloud-team-published-apps.e2e.test.ts",
      "server/cloud-team-requests.e2e.test.ts",
      "server/cloud-team-routines.e2e.test.ts",
      "server/cloud-team-setup-request.e2e.test.ts",
      "server/cloud-team-skills-all-bots.e2e.test.ts",
      "server/cloud-team-templates.e2e.test.ts",
      "server/cloud-team-tiers.e2e.test.ts",
      "server/cloud-team.e2e.test.ts",
      "server/engine-images-board.e2e.test.ts",
      "server/host/brief-words.test.ts",
      "server/host/lending-lifts.test.ts",
      "server/lent-folders.e2e.test.ts",
      "server/move-back.e2e.test.ts",
      "server/move-chosen-bots.e2e.test.ts",
      "server/one-home-keep.e2e.test.ts",
      "server/one-home-outdated.e2e.test.ts",
      "server/one-home-retry.e2e.test.ts",
      "server/one-home-session.e2e.test.ts",
      "server/one-home-trial-key.e2e.test.ts",
      "server/one-home-two-desks.e2e.test.ts",
      "server/one-home.e2e.test.ts",
      "server/parked-cards.e2e.test.ts",
      "server/places/place-new-bot.e2e.test.ts",
      "server/places/place-proxy.e2e.test.ts",
      "server/places/place-servers.e2e.test.ts",
      "server/question-cards.e2e.test.ts",
      "server/recall-memory-layers.e2e.test.ts",
      "server/self-hosted-member-profile.e2e.test.ts",
      "server/shared-computers.e2e.test.ts",
      "server/shared-computers.gate.test.ts",
      "server/team-direct.e2e.test.ts",
      "server/team-move.e2e.test.ts",
      "server/team-welcome.e2e.test.ts",
      "server/telegram-team.e2e.test.ts",
      "server/use-my-mac.e2e.test.ts",
      "server/workspace-banner.e2e.test.ts",
      "scripts/server-locale-plugin.test.ts",
      "server/server-lines.test.ts",
      "server/host/devs-reports.test.ts",
      "server/automation-reports.test.ts",
      "server/incidents.test.ts",
      "server/routine-run-card.test.ts",
      "server/host/chief-notices-retry.test.ts",
      "server/connector-card-text.test.ts",
      "server/host/secret-cards.test.ts",
      "server/notify.test.ts",
      "server/room-lines.test.ts",
      "server/post-to-room.test.ts",
      "server/teammate-lines.test.ts",
      "server/thread-scaling.test.ts",
      "server/chat-notices.test.ts",
      "server/recall-disclosure.test.ts",
      "server/routine-cron-text.test.ts",
      "server/routine-cron-text-zh.test.ts",
      "server/routine-requests.test.ts",
      "server/routine-request-script.test.ts",
      "server/cloud-send-arrived.test.ts",
      "server/cloud-team-bot-access.e2e.test.ts",
      "server/room-thread-summaries.e2e.test.ts",
      "server/room-thread-close.e2e.test.ts",
      "server/cloud-team-one-answer.e2e.test.ts",
      "server/cloud-team-preference.e2e.test.ts",
      "server/cloud-team-rules.e2e.test.ts",
      "server/cloud-team-rules-running-turn.e2e.test.ts",
      "server/delegated-question-fallback.e2e.test.ts",
      "server/outside-work-threads.e2e.test.ts",
      "server/own-home.e2e.test.ts",
      "server/place-move.e2e.test.ts",
      "server/place-move-back.e2e.test.ts",
      "server/place-move-relay.e2e.test.ts",
      "server/places-elsewhere.e2e.test.ts",
      "server/question-routing.e2e.test.ts",
      "server/team-protocol.e2e.test.ts",
      "server/team-small-fixes.e2e.test.ts",
      "server/team-mausbot-followup.e2e.test.ts",
      "server/team-no-ai.e2e.test.ts",
      "server/team-phone-data.e2e.test.ts",
      "server/team-refused-handoff.e2e.test.ts",
      "server/thread-pages-team.e2e.test.ts",
      "server/two-places.e2e.test.ts",
      "scripts/ci-workflow.test.ts",
      "scripts/pre-push-check.test.ts",
      "server/host/wait-words.test.ts",
      "server/place-inbox.e2e.test.ts",
      "server/bot-api-team.e2e.test.ts",
      "server/platform.e2e.test.ts",
      "server/cloud-team-conversation-share.e2e.test.ts",
      "server/cloud-team-first-look.e2e.test.ts",
      "server/cloud-team-mausbot-own-chat.e2e.test.ts",
      "server/connector-stayed.e2e.test.ts",
      "server/email/host.test.ts",
      "server/email/inline-images.test.ts",
      "server/host/outside-lineage.test.ts",
      "server/memory-move.test.ts",
      "server/outside-lineage.e2e.test.ts",
      "server/same-name-mentions.e2e.test.ts",
      "server/skill-switch.test.ts",
      "server/wait-follow-up-lineage.e2e.test.ts",
    ]);
    expect(out.vitest_matrix.include).toEqual([1, 2].map((shard) => ({
      os: "ubuntu-latest", part: `locale tests ${shard}/2`, shard, shards: 2,
      files: VITEST_SUBSETS["locale-tests"].files.join(" "), skip: GUARDS, e2e: "all", node_tests: shard === 1, workers: 4,
    })));
    expect(ciOutputs(selectCiScope(["src/locales/de.json", "src/App.tsx"]), PR).vitest_matrix).toEqual(vitestMatrix(["ubuntu-latest"]));
  });

  it("runs the docs tests in one job for docs, and skips the build", () => {
    const out = ciOutputs(selectCiScope(["docs/analytics.md"]), PR);
    expect(out).toMatchObject({ jobs: ["vitest"] });
    expect(out.vitest_matrix.include).toEqual([{
      os: "ubuntu-latest", part: "docs tests", shard: 1, shards: 1, files: VITEST_SUBSETS["docs-tests"].files.join(" "), skip: GUARDS, e2e: "all", node_tests: false, workers: 4,
    }]);
    expect(ciOutputs(selectCiScope(["docs/analytics.md", "src/locales/de.json"]), PR).vitest_matrix.include.map((entry: { part: string }) => entry.part))
      .toEqual(["locale tests 1/2", "locale tests 2/2", "docs tests"]);
  });

  it("skips the build and every job when nothing is selected, keeping a full matrix for the skipped vitest job", () => {
    expect(ciOutputs({ checks: [] }, PR)).toEqual(staticOnly(PR, false));
  });

  it("runs every job, on every platform the event covers, for the full scope", () => {
    expect(ciOutputs(FULL_SCOPE, ALL)).toEqual(everything(ALL));
    expect(ciOutputs(FULL_SCOPE, PR)).toEqual(everything(PR));
  });

  it("puts every e2e-capable platform's shards in the vitest job only when its tests are selected", () => {
    const windows = ciOutputs({ checks: ["host-tests"] }, ALL).vitest_matrix.include;
    expect(new Set(windows.map((entry: { os: string }) => entry.os))).toEqual(new Set(["macos-latest", "windows-latest"]));
  });

  it("runs Linux's and Windows' every shard, the macOS smokes and the short Linux checks for main", () => {
    const out = ciOutputs(MAIN_SCOPE, MAIN);
    expect(out).toEqual(mainLane());
    expect(out.vitest_matrix.include.map((entry: { os: string }) => entry.os)).toEqual([...Array(8).fill("ubuntu-latest"), ...Array(8).fill("windows-latest")]);
    expect(out.packaged_server_os).toEqual(MAIN);
    for (const job of ["windows-cua", "package-linux", "browser-driver", "cloudflared-linux-arm64"]) expect(out.jobs, job).not.toContain(job);
    expect(MAIN_SCOPE.checks.every((check) => FULL_SCOPE.checks.includes(check))).toBe(true);
  });

  it("leaves every Windows job out where the run's platforms leave Windows out", () => {
    const out = ciOutputs(FULL_SCOPE, LINUX);
    expect(out.jobs).toEqual(SELECTABLE_JOBS.filter((job) => job !== "windows-cua"));
    expect(out.vitest_matrix).toEqual(vitestMatrix(LINUX));
    expect(out.packaged_server_os).toEqual(LINUX);
    expect(out.vitest_os).toEqual(LINUX);
    expect(ciOutputs(FULL_SCOPE, WINDOWS_OS).jobs).toContain("windows-cua");
    expect(LINUX_OS).toEqual(LINUX);
    expect(WINDOWS_OS).toEqual(PR);
  });

  it("runs only the broker's control-plane checks for a commit the merge queue already tested", () => {
    expect(ciOutputs(QUEUED_SCOPE, MAIN)).toEqual({ ...staticOnly(MAIN, false), jobs: ["control-plane"] });
  });

  it("names each event's lane: a pull request its areas, main and the merge queue Linux, the rest every platform", () => {
    expect(laneOf("pull_request")).toBe("pr");
    expect(laneOf("push")).toBe("main");
    expect(laneOf("merge_group")).toBe("main");
    for (const event of FULL_LANE_EVENTS) expect(laneOf(event), event).toBe("full");
    expect(FULL_LANE_EVENTS).toEqual(["schedule", "workflow_dispatch"]);
    expect(ALL_OS).toEqual(ALL);
  });
});

describe("the Linux work in the static job, on a Boat VM", () => {
  const linuxShards = vitestMatrix(LINUX).include;

  it("runs a server change's Linux shards, behavior evals and packaged server there, and no Linux job", () => {
    const out = moveLinuxIntoStatic(ciOutputs(selectCiScope(["server/index.ts"]), LINUX));
    expect(out.jobs).toEqual(SERVER_JOBS.filter((job) => !["vitest", "behavior-evals", "packaged-server"].includes(job)));
    expect(out.linux_lanes).toEqual({ vitest: linuxShards, evals: true, packaged_server: true });
    expect(out.vitest_matrix).toEqual(vitestMatrix(LINUX));
    expect(out.vitest_os).toEqual(LINUX);
  });

  it("keeps the Windows shards and packaged server as jobs", () => {
    const out = moveLinuxIntoStatic(ciOutputs(FULL_SCOPE, PR));
    expect(out.jobs).toEqual(SELECTABLE_JOBS.filter((job) => job !== "behavior-evals"));
    expect(out.vitest_matrix).toEqual(vitestMatrix(["windows-latest"]));
    expect(out.packaged_server_os).toEqual(["windows-latest"]);
    expect(out.linux_lanes).toEqual({ vitest: linuxShards, evals: true, packaged_server: true });
    expect(moveLinuxIntoStatic(ciOutputs(MAIN_SCOPE, MAIN)).jobs).toEqual(MAIN_JOBS.filter((job) => job !== "behavior-evals"));
  });

  it("runs a docs or translation change's subset there, and nothing when nothing is selected", () => {
    const docs = moveLinuxIntoStatic(ciOutputs({ checks: ["docs-tests"] }, LINUX));
    expect(docs.jobs).toEqual([]);
    expect(docs.linux_lanes).toEqual({ vitest: ciOutputs({ checks: ["docs-tests"] }, LINUX).vitest_matrix.include, evals: false, packaged_server: false });
    expect(moveLinuxIntoStatic(ciOutputs({ checks: [] }, LINUX))).toEqual({
      ...staticOnly(LINUX, false), linux_lanes: { vitest: [], evals: false, packaged_server: false },
    });
  });

  it("does it only when the static job is told it runs on Boat", () => {
    const { directory, git, base } = fixture("src/App.tsx");
    writeFileSync(join(directory, "src/App.tsx"), "changed\n");
    git("commit", "--quiet", "-am", "renderer");
    const eventPath = join(directory, "event.json");
    const outputPath = join(directory, "output.txt");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } } }));
    const result = spawnSync(process.execPath, [script], {
      cwd: directory, encoding: "utf8", timeout: 5_000,
      env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, OMB_CI_LINUX_IN_STATIC: "true" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(outputs(readFileSync(outputPath, "utf8"))).toEqual(moveLinuxIntoStatic(ciOutputs(selectCiScope(["src/App.tsx"]), LINUX)));
    expect(result.stdout).toContain("this job runs 2 Linux vitest lane(s)");
  });
});

describe("Windows on a pull request", () => {
  const reason = (files: string[], lines: string[] = [], labels: string[] = []) =>
    windowsReason({ files, labels, hostE2e: Object.keys(HOST_E2E), lines: () => lines });

  it("runs for the windows label whatever changed", () => {
    expect(WINDOWS_LABEL).toBe("windows");
    expect(reason(["docs/guide.md"], [], ["bug", "windows"])).toBe('the "windows" label');
    expect(reason(["server/index.ts"], [], ["Windows-ish"])).toBeNull();
  });

  it.each([
    "build/installer.nsh", "electron-builder.yml", "maus.ps1", "scripts/build-cua-win.mjs", "electron/cua-windows-isolation.mjs",
    "scripts/smoke-cua-win-embedded.mjs", "server/win32-paths.ts", "server/shell/windows.ts", "server/foo.win32.test.ts",
    "pnpm-lock.yaml", "pnpm-workspace.yaml", ".gitattributes", "vite.config.ts",
    "third_party/browser/agent-browser-windows-stdio.patch", ".github/workflows/ci.yml",
    "scripts/testing/host-e2e.ts", "scripts/testing/vitest-shard-weights.json", "server/testing/host-timeout.ts",
    "scripts/bundle-server.mjs", "scripts/smoke-packaged-server.mjs", "scripts/after-pack.mjs", ...Object.keys(HOST_E2E),
  ])("runs for %s", (file) => {
    expect(reason(["src/App.tsx", file])).toBe(file);
  });

  it.each([
    "server/index.ts", "src/components/WindowFrame.tsx", "server/darwin.ts", "server/twin.ts", "scripts/verify-sidebar.ts",
    "scripts/testing/rail-preview.tsx", "scripts/control-omb.ts", ".github/workflows/boat.yml", "tsconfig.json", "server/delta-context.e2e.test.ts",
    // The desktop app's other code, a workflow the Windows jobs do not run, the macOS smokes and a package.json alone.
    "electron/main.mjs", "electron/chrome-rail.d.mts", ".github/workflows/package-win.yml", "scripts/smoke-approval-modes.cjs",
    "scripts/prepare-android-tools.mjs", "scripts/ci-import-graph.mjs", "package.json", "scripts/ci-scope.mjs",
  ])("waits for the night for %s alone", (file) => {
    expect(reason([file])).toBeNull();
  });

  const selection = (...lines: string[]) => reason(["scripts/ci-scope.mjs"], ["diff --git a/scripts/ci-scope.mjs b/scripts/ci-scope.mjs", ...lines]);

  it.each([
    ['+      "server/new-team.e2e.test.ts",'], ['-      "server/gone.e2e.test.ts",'], ['+    "scripts/testing/a-ui.e2e.test.ts", "scripts/testing/b-ui.e2e.test.ts",'],
    ["+  // The renderer's journeys"], ["+"],
  ])("waits for the night for a line of scripts/ci-scope.mjs that only lists files: %j", (line) => {
    expect(selection(line)).toBeNull();
  });

  it.each([
    ["+export const VITEST_SHARDS = { \"macos-latest\": 5, \"ubuntu-latest\": 8 };"], ['+        e2e: os === "ubuntu-latest" ? "all" : "host",'],
    ['+  "server/slow.e2e.test.ts": ["server/slow"],'], ["+    ],"], ["-  if (labels.includes(WINDOWS_LABEL)) return label;"],
  ])("runs for a line of scripts/ci-scope.mjs's code %j, which decides how the Windows shards run", (line) => {
    expect(selection(line)).toBe(`the changed line ${JSON.stringify(line)}`);
    expect(reason(["server/index.ts"], ["diff --git a/server/index.ts b/server/index.ts", line])).toBeNull();
  });

  it.each([
    ['+  if (process.platform === "win32") return;'], ['-  if (os === "win32") wait(); // the folder stays'], ["+  const shell = \"powershell.exe\";"],
    ["+  join(env.USERPROFILE, x)"], ["+  spawn(cmd, args, { windowsHide: true })"], ["+  path.win32.join(a, b)"], ["+    runs-on: windows-latest"],
  ])("runs for a changed line %j", (line) => {
    expect(reason(["server/index.ts"], ["diff --git a/server/index.ts b/server/index.ts", line])).toBe(`the changed line ${JSON.stringify(line)}`);
  });

  it.each([
    ["server/index.ts", "-  // Windows keeps a running process's folder"],
    ["server/index.ts", "+   * On Windows (win32) the path is quoted."],
    ["server/index.ts", "+  /* win32 */ const quoted = true;"],
    ["server/index.ts", "+  const quoted = quote(path); // as cmd.exe wants on win32"],
    ["server/index.ts", '+  notice: "Open it on Windows or in PowerShell",'],
    ["src/components/Download.tsx", "+  <p>The Windows installer keeps your bots.</p>"],
    [".github/workflows/release.yml", "+  # windows-latest has no Docker"],
  ])("leaves %s's changed line %j to main: prose and comments are not code", (file, line) => {
    expect(reason([file], [`diff --git a/${file} b/${file}`, `+++ b/${file}`, line])).toBeNull();
  });

  it("reads a line as code of the file the diff names before it", () => {
    const line = "+# windows-latest";
    expect(reason(["x"], ["diff --git a/ci.yml b/ci.yml", line])).toBeNull();
    expect(reason(["x"], ["diff --git a/run.ts b/run.ts", line])).toBe(`the changed line ${JSON.stringify(line)}`);
    expect(codeOfLine('  const url = "http://host/win32"; // note', "a.ts")).toBe('  const url = "http://host/win32";');
  });

  it("reads only added and removed lines, not file headers or a window", () => {
    expect(reason(["server/index.ts"], [
      "--- a/server/Windows.ts", "+++ b/server/Windows.ts", "@@ -1 +1 @@ Windows", " Windows context", "+const frame = window.open(url);",
      "-  new BrowserWindow()", "+// two windows side by side",
    ])).toBeNull();
  });

  it("runs for the Electron modules that start computer control, which the Windows CUA smoke runs", () => {
    expect(reason(["electron/cua.mjs"])).toBe("electron/cua.mjs");
    expect(reason(["electron/paced-typing.mjs"])).toBe("electron/paced-typing.mjs");
  });

  it("reads the lines only when no label or path decided, and runs Windows when they cannot be read", () => {
    const unread = () => { throw new Error("diff too large"); };
    expect(windowsReason({ files: ["electron-builder.yml"], lines: unread })).toBe("electron-builder.yml");
    expect(windowsReason({ files: ["server/index.ts"], lines: unread })).toBe("a change whose lines could not be read (diff too large)");
  });
});

/** Relative imports, `@/` included, that load code when run; `import type` loads nothing. */
const IMPORT = /(?:^|[^\w$.])(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s*)?["']([^"']+)["']|(?:^|[^\w$.])(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gm;
const CODE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(?:test|node-test)\.[cm]?[jt]sx?$|(?:^|\/)(?:test|testing|fixtures)\//;

function codeFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? codeFiles(path) : CODE.test(entry.name) ? [path] : [];
  });
}

function resolveImport(from: string, specifier: string) {
  const base = (specifier.startsWith("@/") ? join(ROOT, "src", specifier.slice(2)) : specifier.startsWith(".") ? resolve(dirname(from), specifier) : null)
    ?.replace(/\?.*$/, "");
  if (!base) return null;
  const candidates = [base, base.replace(/\.js$/, ".ts"), ...["ts", "tsx", "mjs", "cjs", "js"].map((extension) => `${base}.${extension}`),
    ...["ts", "tsx", "js"].map((extension) => join(base, `index.${extension}`))];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

const importsOf = new Map<string, string[]>();
function imports(file: string) {
  if (!importsOf.has(file)) {
    importsOf.set(file, CODE.test(file)
      ? [...readFileSync(file, "utf8").matchAll(IMPORT)].flatMap((match) => resolveImport(file, match[1] ?? match[2]) ?? [])
      : []);
  }
  return importsOf.get(file)!;
}

/** Every repository file the given files load, transitively, themselves included. */
function importClosure(entries: string[]) {
  const seen = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...imports(file).filter((target) => !seen.has(target)));
  }
  return [...seen].map((file) => relative(ROOT, file).split("\\").join("/"));
}

describe("the repository's import graph", () => {
  it("lists every renderer file the server, Electron, the companion, evals, the workers or the macOS frame smoke load", () => {
    const frameSmoke = readFileSync(join(ROOT, "scripts/smoke-app-frames.mjs"), "utf8");
    expect(frameSmoke).toContain('resolveDir: join(ROOT, "src/components/app")');
    expect(frameSmoke).toContain("from \\\"./app-frame-host.ts\\\"");
    const runtime = ["server", "shared", "packages", "electron", "companion", "enterprise", "evals", "cloudflare"]
      .flatMap((directory) => codeFiles(join(ROOT, directory)))
      .filter((file) => !TEST_FILE.test(relative(ROOT, file).split("\\").join("/")));
    expect(runtime.length).toBeGreaterThan(500);
    // The language packs the server reads its lines from stay locale changes (SRC_OUTSIDE_RENDERER says why).
    const loaded = importClosure([...runtime, join(ROOT, "src/components/app/app-frame-host.ts")])
      .filter((file) => file.startsWith("src/") && !/^src\/locales\/[^/]+\.json$/.test(file));
    expect(loaded.sort()).toEqual([...SRC_OUTSIDE_RENDERER].sort());
  });

  it("runs every test outside the renderer that reads a translation other than English with the locale tests", () => {
    const files = ["server", "shared", "packages", "electron", "companion", "enterprise", "evals", "scripts", "cloudflare"]
      .flatMap((directory) => codeFiles(join(ROOT, directory)))
      // The selection names the catalogs without reading them.
      .filter((file) => !/[/\\]ci-scope\.(?:mjs|test\.ts)$/.test(file));
    const mentionsTranslations = (file: string) => {
      const text = readFileSync(file, "utf8");
      // A browser extension's own _locales folder is not one of ours.
      return [...text.matchAll(/(?<!_)locales/g)].some((match) => !/^locales\W{1,6}en\.json/.test(text.slice(match.index, match.index + 24)));
    };
    const readers = new Set(files.filter(mentionsTranslations));
    const affected = files
      .filter((file) => /\.test\.[cm]?[jt]s$/.test(file))
      .filter((file) => importClosure([file]).some((loaded) => /^src\/locales\/(?!en\.json$)/.test(loaded) || readers.has(join(ROOT, loaded))))
      .map((file) => relative(ROOT, file).split("\\").join("/"));
    expect(affected).toContain("scripts/generate-locale.test.mjs");
    expect(affected).toContain("server/host/brief-words.test.ts");
    // The Electron node tests, which compare their own copy of some strings with every catalog, run on the locale tests' first shard.
    expect(affected.filter((file) => !VITEST_SUBSETS["locale-tests"].files.some((filter) => file.includes(filter)))).toEqual([]);
  });

  it("runs every test that reads the docs with the docs tests or in static", () => {
    const ci = parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
    const inStatic = (ci.jobs.static.steps as { run?: string }[]).flatMap((step) => step.run?.startsWith("pnpm exec vitest run ") ? step.run.split(" ").slice(4) : []);
    expect(inStatic).toContain("scripts/testing/verification-docs.test.ts");
    // A docs path a test reads from the repository root: join(ROOT, "docs", ...), new URL("docs/...", ROOT) or read("docs/...").
    const DOCS_READ = /(?:(?:join|resolve)\(\s*ROOT\s*,\s*|new URL\(\s*|\bread\w*\(\s*)["'`]((?:apps\/docs|docs)\b[^"'`]*|[A-Z][A-Z_]+\.md)["'`]/g;
    const readers = ["server", "shared", "packages", "electron", "companion", "enterprise", "evals", "scripts", "src", "cloudflare"]
      .flatMap((directory) => codeFiles(join(ROOT, directory)))
      .filter((file) => /\.(?:test|node-test)\.[cm]?[jt]sx?$/.test(file) && !file.endsWith("ci-scope.test.ts"))
      .filter((file) => [...readFileSync(file, "utf8").replace(/(["'`])\s*,\s*(["'`])/g, "/").matchAll(DOCS_READ)]
        .some((match) => existsSync(join(ROOT, match[1]))))
      .map((file) => relative(ROOT, file).split("\\").join("/"))
      .sort();
    expect(readers).toEqual([...VITEST_SUBSETS["docs-tests"].files, ...inStatic.filter((file) => file === "scripts/testing/verification-docs.test.ts")].sort());
  });

  it("never loads a test file from other code, so a test under scripts/ affects only the jobs that run it", () => {
    const code = ["server", "shared", "packages", "electron", "companion", "enterprise", "evals", "scripts", "src", "cloudflare"]
      .flatMap((directory) => codeFiles(join(ROOT, directory)));
    const loaders = code.filter((file) => imports(file).some((target) => /\.test\.[cm]?[jt]sx?$/.test(target)));
    expect(loaders.map((file) => relative(ROOT, file))).toEqual([]);
  });
});

describe("jobs that load only part of the server", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const reach = jobReach(ROOT, tracked);
  const reached = (file: string) => Object.keys(IMPORT_SCOPED_JOBS).filter((job) => reach[job](file));

  it("runs the browser driver, browser identity and behavior evals only for a change their tests load", () => {
    expect(reached("server/browser/cdp/connection.ts")).toEqual(["browser-driver", "browser-identity", "behavior-evals"].filter((job) => reach[job]("server/browser/cdp/connection.ts")));
    expect(reached("server/browser/cdp/connection.ts")).toContain("browser-driver");
    expect(reached("evals/runners/run-evals.ts")).toEqual(["behavior-evals"]);
    expect(reached("evals/README.md")).toEqual(["behavior-evals"]);
    expect(reached("Dockerfile")).toEqual(["browser-driver"]);
    // The bundled skills, which the server reads from skills/ when it starts.
    expect(reached("skills/pdf/SKILL.md")).toEqual(["behavior-evals"]);
    expect(reached("server/testing/setup.ts")).toEqual(["browser-driver", "browser-identity", "behavior-evals"]);
    // Browser identity's fixture and the evals start the server by its path (join(ROOT, "server", "index.ts")); the
    // browser driver does not.
    expect(reached("server/index.ts")).toEqual(["browser-identity", "behavior-evals"]);
    const scope = selectCiScope(["server/index.ts"], { reach });
    expect(scope.checks).not.toContain("browser-driver");
    for (const job of ["build", "linux-tests", "packaged-server", "electron-smokes", "foss", "browser-identity", "behavior-evals"]) {
      expect(scope.checks, job).toContain(job);
    }
    // The browser jobs count what their tests load themselves, not the server a fixture starts.
    expect(reached("server/routes/bots.ts")).not.toContain("browser-identity");
    expect(reached("server/routes/bots.ts")).not.toContain("browser-driver");
    expect(reached("server/browser/chrome/launcher.ts")).toContain("browser-identity");
  });

  it("runs behavior evals for a file only its typecheck reads, through a type-only import", () => {
    // tsc -p evals/tsconfig.json follows `import type`; no other typecheck covers evals/.
    const loads = importGraph(ROOT).closure(tracked.filter((file) => file.startsWith("evals/")));
    expect(loads).toContain("server/activity.ts");
    expect(readFileSync(join(ROOT, "server/activity.ts"), "utf8")).toMatch(/import type [^;]*"\.\.\/shared\/activity\.ts"/);
    expect(loads).not.toContain("shared/activity.ts");
    expect(reach["behavior-evals"]("shared/activity.ts")).toBe(true);
    expect(selectCiScope(["shared/activity.ts"], { reach }).checks).toContain("behavior-evals");
    // A JavaScript module's declaration file is what tsc reads for it.
    expect(importGraph(ROOT, { types: true }).imports("server/browser/egress/policy.ts")).toContain("electron/egress-addresses.d.mts");
  });

  it("counts a file beside one a job loads, other than code, as read by it", () => {
    const loaded = "server/browser/cdp/connection.ts";
    expect(reach["browser-driver"](loaded)).toBe(true);
    expect(reach["browser-driver"]("server/browser/cdp/a-new-asset.json")).toBe(true);
    expect(reach["browser-driver"]("server/browser/cdp/a-new-module.ts")).toBe(false);
  });

  it("runs a job for every change when its tests cannot be found", () => {
    const fallback = jobReach(ROOT, ["README.md"]);
    for (const job of Object.keys(IMPORT_SCOPED_JOBS)) expect(fallback[job]("server/index.ts"), job).toBe(true);
  });

  it("finds each job's tests, and every Node process the browser driver's code starts is one the graph follows", () => {
    const { closure } = importGraph(ROOT);
    const tests = tracked.filter((file) => /\.test\.[cm]?[jt]sx?$/.test(file));
    const entriesOf = (job: string) => JOB_TESTS[job as keyof typeof JOB_TESTS].flatMap((filter) => (filter.endsWith("/") ? tracked : tests).filter((file) => file.includes(filter)));
    for (const job of Object.keys(IMPORT_SCOPED_JOBS)) {
      expect(entriesOf(job).length, job).toBeGreaterThan(0);
      expect(tracked.filter((file) => /\.[cm]?[jt]sx?$/.test(file) && reach[job](file)).length, job).toBeGreaterThan(100);
    }
    // A process started from a path the graph cannot read (a variable) could load anything. Each start in the driver's
    // code was read by hand: its script is a `new URL(..., import.meta.url)` the graph follows. A new one fails here
    // until it is read too (and, if the graph cannot follow it, the driver goes back to running for every server change).
    const loaded = closure([...entriesOf("browser-driver"), "server/testing/setup.ts", "src/testing/all-locales.ts"]);
    const starts = loaded.filter((file) => /\.[cm]?[jt]sx?$/.test(file)
      && /\b(?:spawn|spawnSync|fork|execFile|execFileSync)\(\s*process\.execPath|\bnew Worker\(/.test(readFileSync(join(ROOT, file), "utf8")));
    // setup.ts loads message-db (and its search worker) only when a test file does, so the driver's tests do not.
    expect(starts.sort()).toEqual(["server/browser/cdp/s4-identity.e2e.test.ts"]);
    expect(loaded).toContain("server/browser/cdp/testing/hold-chrome.ts");
    expect(loaded).not.toContain("server/message-search.worker.ts");
    expect(reach["browser-driver"]("server/index.ts")).toBe(false);
  });

  it("names the very test files ci.yml's jobs run", () => {
    const ci = parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
    const filters = (run: string) => run.split(/\s+/).filter((word) => /^(?:scripts|server|evals)\//.test(word));
    const runOf = (job: string, name: string) => (ci.jobs[job].steps as { name?: string; run?: string }[]).find((step) => step.name === name)!.run!;
    expect(filters(runOf("ui-smoke", "Drive the real renderer through control-omb ui"))).toEqual(JOB_TESTS["ui-smoke"]);
    expect(filters(runOf("browser-identity", "Drive a real Chrome through the launcher"))).toEqual(JOB_TESTS["browser-identity"]);
    expect(filters(runOf("browser-driver", "S4 on the runner's Google Chrome"))).toEqual(JOB_TESTS["browser-driver"]);
    // The container leg runs a subset of the same files.
    for (const filter of filters(runOf("browser-driver", "S4 inside the server image's runtime, as its own user"))) expect(JOB_TESTS["browser-driver"]).toContain(filter);
    // The evals' own vitest files run once, in the vitest shards (vite.config.ts's include), not again in the evals job.
    expect((ci.jobs["behavior-evals"].steps as { run?: string }[]).some((step) => step.run?.includes("vitest"))).toBe(false);
  });
});

describe("the renderer's tests on a renderer change", () => {
  it("runs every test outside src/, scripts/ and electron/ that loads a renderer file or reads one", () => {
    const renderer = (file: string) => /^(?:src|public)\//.test(file) && !SRC_OUTSIDE_RENDERER.includes(file) && !WEB_SHARED.includes(file)
      && !/^src\/locales\/[^/]+\.json$/.test(file);
    // A path into the renderer written in the source: "../src/lib/x.ts", join(ROOT, "src", ...), or a list of folders to scan.
    const PATH = /["'`]((?:\.{1,2}\/)*(?:src|public)\/[^"'`$]*)["'`]/g;
    const reads = (file: string) => {
      const text = readFileSync(join(ROOT, file), "utf8");
      return [...text.matchAll(PATH)].some((match) => {
        const target = relative(ROOT, match[1].startsWith(".") ? resolve(dirname(join(ROOT, file)), match[1]) : join(ROOT, match[1])).split("\\").join("/");
        return renderer(target) && existsSync(join(ROOT, target));
      }) || /(?:join|resolve)\(\s*ROOT\s*,\s*["'`](?:src|public)["'`]/.test(text) || /\[[^\]\n]*["'`]server["'`][^\]\n]*["'`]src["'`]/.test(text);
    };
    const tests = ["server", "shared", "packages", "companion", "enterprise", "evals", "cloudflare", "connector"]
      .flatMap((directory) => codeFiles(join(ROOT, directory)))
      .map((file) => relative(ROOT, file).split("\\").join("/"))
      .filter((file) => /\.(?:test|node-test)\.[cm]?[jt]sx?$/.test(file));
    // Every file that loads, at any depth, a renderer file or a file that reads one: one walk back from those.
    const { imports } = importGraph(ROOT);
    const code = ["server", "shared", "packages", "companion", "enterprise", "evals", "cloudflare", "connector", "src", "scripts", "electron"]
      .flatMap((directory) => codeFiles(join(ROOT, directory))).map((file) => relative(ROOT, file).split("\\").join("/"));
    const loadedBy = new Map<string, string[]>();
    for (const file of code) for (const target of imports(file)) loadedBy.set(target, [...loadedBy.get(target) ?? [], file]);
    const seen = new Set([...code.filter((file) => !/^(?:src|public)\//.test(file) && reads(file)), ...[...loadedBy.keys()].filter(renderer)]);
    for (const pending = [...seen]; pending.length > 0;) {
      for (const loader of loadedBy.get(pending.pop()!) ?? []) if (!seen.has(loader)) { seen.add(loader); pending.push(loader); }
    }
    // A test that mounts a renderer page by its entry's path ("/scripts/testing/x-preview.tsx") or a vite build.
    const mounts = (file: string) => /mountPreview\(|["'`]\/(?:src|scripts)\/[^"'`]+\.tsx["'`]|OMB_UI_DIST/.test(readFileSync(join(ROOT, file), "utf8"));
    for (const test of tests.filter(mounts)) {
      expect(VITEST_SUBSETS["web-tests"].files.some((filter) => test.includes(filter)), `${test} mounts the renderer`).toBe(true);
    }
    const affected = tests.filter((test) => seen.has(test));
    expect(affected).toContain("server/drafts.test.ts");
    expect(affected).toContain("server/app-settings/places.test.ts");
    expect(affected.filter((file) => !RENDERER_TESTS_ELSEWHERE.includes(file)), "missing from RENDERER_TESTS_ELSEWHERE").toEqual([]);
    expect(RENDERER_TESTS_ELSEWHERE.filter((file) => !affected.includes(file)), "listed in RENDERER_TESTS_ELSEWHERE for nothing").toEqual([]);
    for (const file of RENDERER_TESTS_ELSEWHERE) expect(VITEST_SUBSETS["web-tests"].files).toContain(file);
  });
});

describe("CI scope CLI", () => {
  it("runs only the docs tests, without the build, for a docs-only pull request", () => {
    const { directory, git, base } = fixture("docs/guide.md");
    writeFileSync(join(directory, "docs/guide.md"), "updated guide\n");
    git("commit", "--quiet", "-am", "docs");
    const { output, stderr } = run(directory, "pull_request", {
      pull_request: { base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } },
    });
    expect(output).toEqual(ciOutputs({ checks: ["docs-tests"] }, LINUX));
    expect(output).toMatchObject({ jobs: ["vitest"] });
    expect(stderr).toBe("");
  });

  it("ignores base-only server changes after the pull request diverges", () => {
    const { directory, git, base: common } = fixture("server/original.ts");
    writeFileSync(join(directory, "server/original.ts"), "base-only change\n");
    git("commit", "--quiet", "-am", "base change");
    const base = git("rev-parse", "HEAD");
    git("checkout", "--quiet", "--detach", common);
    writeFileSync(join(directory, "docs/guide.md"), "PR-only guide\n");
    git("add", "--", "docs/guide.md");
    git("commit", "--quiet", "-m", "PR docs");
    const { output, stderr } = run(directory, "pull_request", {
      pull_request: { base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } },
    });
    expect(output).toEqual(ciOutputs({ checks: ["docs-tests"] }, LINUX));
    expect(output).toMatchObject({ jobs: ["vitest"] });
    expect(stderr).toBe("");
  });

  it.each(["delete", "rename"])("retains the original source path on %s", (change) => {
    const source = "server/original.ts";
    const { directory, git, base } = fixture(source);
    if (change === "delete") git("rm", "--", source);
    else git("mv", "--", source, "docs/renamed.md");
    git("commit", "--quiet", "-m", change);
    const { output, stderr } = run(directory, "pull_request", {
      pull_request: { base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } },
    });
    // A server change that cannot break Windows first: its Windows jobs wait for the night, and Linux runs what it reaches
    // (here, in a repository without tests, nothing but the docs tests a rename to docs/ adds).
    expect(output).toEqual(prRun(change === "delete" ? [source] : [source, "docs/renamed.md"], LINUX));
    expect(output.jobs).toEqual(change === "delete" ? SERVER_JOBS.filter((job) => job !== "vitest") : SERVER_JOBS);
    expect(stderr).toBe("");
  });

  it("runs a renderer pull request's tests on Linux, and a translation pull request's locale tests", () => {
    for (const [source, jobs, oses] of [["src/App.tsx", ["build", "vitest", "ui-smoke"], []], ["src/locales/de.json", ["build", "vitest"], []],
      ["src/locales/en.json", ["build", "vitest", "ui-smoke"], []]] as const) {
      const { directory, git, base } = fixture(source);
      writeFileSync(join(directory, source), "changed\n");
      git("commit", "--quiet", "-am", "change");
      const { output, stderr } = run(directory, "pull_request", {
        pull_request: { base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } },
      });
      expect(output).toEqual(prRun([source], LINUX));
      expect(output.jobs).toEqual(jobs);
      expect(output.vitest_matrix.include.filter((entry: { files: string }) => !entry.files).map((entry: { os: string }) => entry.os))
        .toEqual(oses.flatMap((os) => Array(8).fill(os)));
      expect(stderr).toBe("");
    }
  });

  it("runs on Linux only the tests a server change reaches, and says how to run them all", () => {
    const { directory, git } = fixture("server/feature.ts");
    writeFileSync(join(directory, "server/feature.test.ts"), 'import { feature } from "./feature.ts";\n');
    writeFileSync(join(directory, "server/other.test.ts"), "export {};\n");
    git("add", "--all");
    git("commit", "--quiet", "-m", "tests");
    const before = git("rev-parse", "HEAD");
    writeFileSync(join(directory, "server/feature.ts"), "export const feature = 2;\n");
    git("commit", "--quiet", "-am", "change");
    writeFileSync(join(directory, "event.json"), JSON.stringify({ pull_request: { base: { sha: before }, head: { sha: git("rev-parse", "HEAD") } } }));
    const result = spawnSync(process.execPath, [script], {
      cwd: directory, encoding: "utf8", timeout: 10_000,
      env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: join(directory, "event.json"), GITHUB_OUTPUT: join(directory, "output.txt") },
    });
    expect(result.status, result.stderr).toBe(0);
    const output = outputs(readFileSync(join(directory, "output.txt"), "utf8"));
    expect(output).toEqual({ ...ciOutputs(selectCiScope(["server/feature.ts"]), LINUX, { lane: "pr", only: ["server/feature.test.ts"] }), skip_pointer_helper: true });
    expect(output.vitest_matrix.include.map((entry: { part: string; files: string }) => [entry.part, entry.files])).toEqual([["affected tests", "server/feature.test.ts"]]);
    expect(result.stdout).toContain('Linux runs the 1 test file(s) this change reaches and the core e2e files; main runs every file (label the PR "full-ci"');
  });

  it("reads filenames with spaces without turning source into docs", () => {
    const source = "src/first second.md";
    const { directory, git, base } = fixture(source);
    writeFileSync(join(directory, source), "changed\n");
    git("commit", "--quiet", "-am", "change");
    const { output } = run(directory, "pull_request", {
      pull_request: { base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } },
    });
    expect(output).toEqual(ciOutputs({ checks: AREA_CHECKS.web }, LINUX));
  });

  it.each(["missing", "invalid", "unavailable", "empty"])("falls back loudly for a %s diff", (kind) => {
    const { directory, base } = fixture();
    const payload = kind === "missing" ? {} : {
      pull_request: { base: { sha: base }, head: { sha: kind === "invalid" ? "--help" : kind === "unavailable" ? "f".repeat(40) : base } },
    };
    const { output, stderr } = run(directory, "pull_request", payload);
    expect(output).toEqual(everything(ALL));
    expect(stderr).toContain("using all checks");
  });

  it.each(["schedule", "workflow_dispatch"])("runs everything on every platform for %s", (event) => {
    const { directory } = fixture("docs/guide.md");
    expect(run(directory, event, {}).output).toEqual(everything(ALL));
  });

  it("runs main's checks for a merge group, whatever it changes", () => {
    const { directory } = fixture("docs/guide.md");
    expect(run(directory, "merge_group", { merge_group: { head_sha: "f".repeat(40) } }).output).toEqual(mainLane());
  });
});

const pkg = (version: string, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name: "openmausbot", private: true, version, scripts: { test: "vitest run" }, ...extra }, null, 2)}\n`;

describe("version-only package.json", () => {
  it("is only a changed top-level version", () => {
    expect(versionOnlyPackageJson(pkg("0.1.100"), pkg("0.1.101"))).toBe(true);
    // the bump writes package.json with npm pkg set; formatting is not a change
    expect(versionOnlyPackageJson(pkg("0.1.100"), JSON.stringify(JSON.parse(pkg("0.1.101"))))).toBe(true);
  });

  it.each([
    ["the same version", pkg("0.1.100"), pkg("0.1.100")],
    ["a dependency added", pkg("0.1.100"), pkg("0.1.101", { dependencies: { zod: "4" } })],
    ["a script changed", pkg("0.1.100"), pkg("0.1.101").replace("vitest run", "vitest run --bail")],
    ["a nested version changed", pkg("0.1.100", { engines: { version: "1" } }), pkg("0.1.101", { engines: { version: "2" } })],
    ["other keys reordered", pkg("0.1.100"), JSON.stringify({ private: true, name: "openmausbot", version: "0.1.101", scripts: { test: "vitest run" } })],
    ["no version before", JSON.stringify({ name: "x" }), JSON.stringify({ name: "x", version: "1.0.0" })],
    ["not JSON", "{", pkg("0.1.101")],
    ["not an object", "[]", "[]"],
  ])("is false for %s", (_, before, after) => {
    expect(versionOnlyPackageJson(before, after)).toBe(false);
  });

  it("scopes a push by its own files", () => {
    const show = (rev: string) => (rev === "before" ? pkg("0.1.100") : pkg("0.1.101"));
    expect(selectPushScope(["package.json"], show)).toEqual({ runtime: false });
    expect(selectPushScope(["docs/ci.md", "README.md"], show)).toEqual({ runtime: false });
    expect(selectPushScope(["package.json", "pnpm-lock.yaml"], show)).toEqual({ runtime: true });
    expect(selectPushScope(["package.json", "docs/ci.md"], show)).toEqual({ runtime: true });
    expect(selectPushScope(["server/index.ts"], show)).toEqual({ runtime: true });
    expect(selectPushScope(["package.json"], () => pkg("0.1.100"))).toEqual({ runtime: true });
    expect(selectPushScope(["package.json"], () => { throw new Error("missing"); })).toEqual({ runtime: true });
  });

  it("narrows a push to main only when no Windows job, eval, package or server smoke can see any of its files", () => {
    for (const area of NARROW_ON_MAIN) {
      expect(AREA_CHECKS[area as keyof typeof AREA_CHECKS].filter((check) => ["host-tests", "behavior-evals", "packaged-server", "foss", "electron-smokes", "browser-identity"].includes(check)), area).toEqual([]);
    }
    expect(narrowMainScope(["src/App.tsx", "docs/ci.md"])).toEqual(selectCiScope(["src/App.tsx", "docs/ci.md"]));
    for (const file of ["server/index.ts", "electron/main.mjs", "package.json", "scripts/a.test.ts", "cloudflare/control-plane/src/index.ts", ...SRC_OUTSIDE_RENDERER]) {
      expect(narrowMainScope(["src/App.tsx", file]), file).toBeNull();
    }
    expect(narrowMainScope([])).toBeNull();
  });

  it("skips the runtime jobs for none of these", () => {
    const show = () => pkg("0.1.100");
    for (const file of ["apps/docs/content/index.mdx", "src/locales/de.json", "src/App.tsx", "cloudflare/control-plane/src/index.ts", "server/index.ts"]) {
      expect(selectPushScope([file], show), file).toEqual({ runtime: true });
    }
    expect(selectPushScope([], show)).toEqual({ runtime: true });
  });
});

type FakeRun = { id?: number; event: string; status: string; conclusion: string | null };

/** A GitHub that answers the CI runs of one commit and the jobs of one run; the
 * script under test runs asynchronously so this server can answer it. */
async function fakeRunsApi(runs: Record<string, FakeRun[]>, jobs: Record<number, Array<{ name: string; conclusion: string | null }>> = {}) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
    const url = new URL(request.url!, "http://x");
    const sha = url.searchParams.get("head_sha") ?? "";
    const runId = /^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname)?.[1];
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(runId ? { jobs: jobs[Number(runId)] ?? [] } : { workflow_runs: runs[sha] ?? [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function runPush(directory: string, payload: unknown, env: Record<string, string | undefined>) {
  const eventPath = join(directory, "event.json");
  const outputPath = join(directory, "output.txt");
  writeFileSync(eventPath, JSON.stringify(payload));
  const childEnv: Record<string, string | undefined> = { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, ...env };
  for (const [key, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[key];
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [script], { cwd: directory, env: childEnv as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000 },
      (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve({ stdout: out, stderr: err })));
  });
  return { output: outputs(readFileSync(outputPath, "utf8")), stdout, stderr };
}

describe("CI scope CLI on a push to main", () => {
  function pushFixture(change: (directory: string) => void) {
    const { directory, git } = fixture("server/index.ts");
    writeFileSync(join(directory, "package.json"), pkg("0.1.100"));
    git("add", "--", "package.json");
    git("commit", "--quiet", "-m", "package");
    const before = git("rev-parse", "HEAD");
    change(directory);
    git("add", "--all");
    git("commit", "--quiet", "-m", "change");
    return { directory, before, after: git("rev-parse", "HEAD") };
  }
  const bump = (directory: string) => writeFileSync(join(directory, "package.json"), pkg("0.1.101"));
  const docs = (directory: string) => writeFileSync(join(directory, "docs/guide.md"), "guide\n");
  const code = (directory: string) => writeFileSync(join(directory, "server/index.ts"), "changed\n");
  const green = [{ event: "push", status: "completed", conclusion: "success" }];
  const runsOf = (sha: string) => `GET /repos/o/r/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100 Bearer t`;
  const github = (api: { url: string }) => ({ GITHUB_API_URL: api.url, GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" });

  it.each([
    ["the version bump", bump, "green", green],
    ["a docs-only merge", docs, "green", green],
    ["a docs-only merge", docs, "red", [{ event: "push", status: "completed", conclusion: "failure" }]],
    ["a docs-only merge", docs, "still waiting", [{ event: "push", status: "queued", conclusion: null }]],
  ])("skips the runtime jobs for %s after a commit whose own run is %s: %s", async (_, change, _state, runs) => {
    const { directory, before, after } = pushFixture(change);
    const api = await fakeRunsApi({ [before]: [{ event: "pull_request", status: "completed", conclusion: "failure" }, ...runs] });
    try {
      const { output, stderr } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(staticOnly(MAIN, true));
      expect(stderr).toBe("");
      expect(api.requests).toEqual([runsOf(after), runsOf(before)]);
    } finally {
      await api.close();
    }
  });

  const renderer = (directory: string) => {
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src/App.tsx"), "changed\n");
  };

  it.each([
    ["the renderer", renderer, ["src/App.tsx"]],
    ["the renderer and the docs", (directory: string) => { renderer(directory); docs(directory); }, ["src/App.tsx", "docs/guide.md"]],
  ])("runs a pull request's checks for %s, and no Windows job, once the commit before has its own run", async (_, change, files) => {
    const { directory, before, after } = pushFixture(change);
    const api = await fakeRunsApi({ [before]: [{ event: "push", status: "in_progress", conclusion: null }] });
    try {
      const { output, stderr } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(ciOutputs(selectCiScope(files), MAIN));
      expect(output.vitest_matrix.include.every((entry: { os: string }) => entry.os === "ubuntu-latest")).toBe(true);
      expect(output.jobs).not.toContain("packaged-server");
      expect(stderr).toBe("");
    } finally {
      await api.close();
    }
  });

  it.each([
    ["the renderer with the server", (directory: string) => { renderer(directory); code(directory); }, green],
    ["the renderer after a cancelled run", renderer, [{ event: "push", status: "completed", conclusion: "cancelled" }]],
  ])("runs main's checks for %s", async (_, change, runs) => {
    const { directory, before, after } = pushFixture(change);
    const api = await fakeRunsApi({ [before]: runs });
    try {
      expect((await runPush(directory, { before, after }, github(api))).output).toEqual(mainLaneNoDeploy(LINUX));
    } finally {
      await api.close();
    }
  });

  it.each([["a code change", code], ["the version bump", bump]])("runs only the control-plane checks for %s the merge queue already passed", async (_, change) => {
    const { directory, before, after } = pushFixture(change);
    // The queue lands its group's commit once the gate passes, before the run's last job has finished.
    const api = await fakeRunsApi({ [after]: [{ id: 77, event: "merge_group", status: "in_progress", conclusion: null }] }, {
      77: [{ name: "vitest (ubuntu-latest, shard 1/8)", conclusion: "success" }, { name: "CI", conclusion: "success" }],
    });
    try {
      const { output, stderr } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(ciOutputs(QUEUED_SCOPE, MAIN));
      expect(stderr).toBe("");
    } finally {
      await api.close();
    }
  });

  it.each([
    ["failed its gate", [{ name: "CI", conclusion: "failure" }]],
    ["has not passed its gate yet", [{ name: "CI", conclusion: null }]],
  ])("runs main's checks for a commit whose merge-group run %s", async (_, gateJobs) => {
    const { directory, before, after } = pushFixture(code);
    const api = await fakeRunsApi({ [after]: [{ id: 78, event: "merge_group", status: "completed", conclusion: "failure" }] }, { 78: gateJobs });
    try {
      const { output, stderr } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(mainLaneNoDeploy(LINUX));
      expect(stderr).toBe("");
      expect(api.requests).toEqual([runsOf(after), "GET /repos/o/r/actions/runs/78/jobs?per_page=100 Bearer t"]);
    } finally {
      await api.close();
    }
  });

  it.each([
    ["was replaced by this push", [{ event: "push", status: "completed", conclusion: "cancelled" }]],
    ["never ran", []],
    ["only passed as a pull request", [{ event: "pull_request", status: "completed", conclusion: "success" }]],
  ])("runs main's checks for a version bump when the commit before it %s", async (_, runs) => {
    const { directory, before, after } = pushFixture(bump);
    const api = await fakeRunsApi({ [before]: runs });
    try {
      const { output, stderr } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(mainLane(LINUX));
      expect(stderr).toContain("has no CI run of its own");
    } finally {
      await api.close();
    }
  });

  it("runs main's checks when the pushed commit's CI cannot be read", async () => {
    const { directory, before, after } = pushFixture(bump);
    const { output, stderr } = await runPush(directory, { before, after }, { GH_TOKEN: undefined, GITHUB_REPOSITORY: undefined });
    expect(output).toEqual(mainLane());
    expect(stderr).toContain("using main's checks");
  });

  it.each([
    ["a code change", code, mainLaneNoDeploy],
    ["a version bump with a dependency", (directory: string) => writeFileSync(join(directory, "package.json"), pkg("0.1.101", { dependencies: { zod: "4" } })), mainLane],
    ["a version bump with code", (directory: string) => { bump(directory); code(directory); }, mainLane],
  ])("runs main's checks for %s, asking GitHub only about the merge queue", async (_, change, lane) => {
    const { directory, before, after } = pushFixture(change);
    const api = await fakeRunsApi({ [before]: green });
    try {
      const { output, stderr } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(lane(LINUX));
      expect(stderr).toBe("");
      expect(api.requests).toEqual([runsOf(after)]);
    } finally {
      await api.close();
    }
  });

  it.each([
    ["a changed line of Windows code", (directory: string) => writeFileSync(join(directory, "server/index.ts"), 'if (process.platform === "win32") stop();\n'), "the changed line"],
    ["a file named for Windows", (directory: string) => writeFileSync(join(directory, "server/win32-paths.ts"), "export {};\n"), "server/win32-paths.ts"],
  ])("runs the Windows jobs for %s, and says why", async (_, change, why) => {
    const { directory, before, after } = pushFixture(change);
    const api = await fakeRunsApi({ [before]: green });
    try {
      const { output, stdout } = await runPush(directory, { before, after }, github(api));
      expect(output).toEqual(mainLaneNoDeploy());
      expect(stdout).toContain(`CI scope: Windows runs for ${why}`);
    } finally {
      await api.close();
    }
  });

  describe("the control-plane checks and the broker deploy", () => {
    const workspace: Record<string, string> = {
      "cloudflare/composio-broker/src/index.ts": 'import { link } from "../../../shared/link.ts";\n',
      "cloudflare/control-plane/src/index.ts": "export const plane = 1;\n",
      "shared/link.ts": "export const link = 1;\n",
      "shared/other.ts": "export const other = 1;\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    };
    /** A push that changes `file` (and shared/other.ts, which nothing under cloudflare/ loads) in a repository with the broker. */
    async function pushChanging(file: string | null) {
      const { directory, git } = fixture("server/index.ts");
      for (const [path, text] of Object.entries(workspace)) {
        mkdirSync(dirname(join(directory, path)), { recursive: true });
        writeFileSync(join(directory, path), text);
      }
      git("add", "--all");
      git("commit", "--quiet", "-m", "workspace");
      const before = git("rev-parse", "HEAD");
      if (file) writeFileSync(join(directory, file), `${workspace[file]}// changed\n`);
      writeFileSync(join(directory, "shared/other.ts"), "export const other = 2;\n");
      git("add", "--all");
      git("commit", "--quiet", "-m", "change");
      const api = await fakeRunsApi({});
      try {
        return await runPush(directory, { before, after: git("rev-parse", "HEAD") }, github(api));
      } finally {
        await api.close();
      }
    }

    it.each([["cloudflare/composio-broker/src/index.ts"], ["cloudflare/control-plane/src/index.ts"], ["shared/link.ts"], ["pnpm-lock.yaml"]])(
      "run on main for a change to %s, which they build from", async (file) => {
        expect((await pushChanging(file)).output).toEqual(mainLane(file === "pnpm-lock.yaml" ? MAIN : LINUX));
      });

    it("wait for the nightly run when a push changes nothing they read", async () => {
      const { output, stdout } = await pushChanging(null);
      expect(output).toEqual(mainLaneNoDeploy(LINUX));
      expect(stdout).toContain("wait for the nightly run");
    });
  });

  it.each([
    ["a missing payload", {}],
    ["a new branch", { before: "0".repeat(40), after: "f".repeat(40) }],
    ["an unknown commit", { before: "f".repeat(40), after: "e".repeat(40) }],
  ])("falls back loudly to main's checks for %s", async (_, payload) => {
    const { directory } = fixture();
    const { output, stderr } = await runPush(directory, payload, {});
    expect(output).toEqual(mainLane());
    expect(stderr).toContain("using main's checks");
  });
});

describe("CI scope CLI on a pull request's Windows jobs", () => {
  function serverChange(content: string, file = "server/paths.ts") {
    const { directory, git, base } = fixture(file);
    writeFileSync(join(directory, file), content);
    git("commit", "--quiet", "-am", "change");
    return { directory, payload: { pull_request: { number: 7, base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } } } };
  }

  /** A GitHub that answers one pull request's labels and draft state, or fails with `status`. */
  async function fakeLabelsApi(labels: string[], status = 200, draft = false) {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(status === 200 ? { number: 7, draft, labels: labels.map((name) => ({ name })) } : { message: "nope" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { env: { GITHUB_API_URL: url, GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" }, requests, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  async function runPullRequest(directory: string, payload: unknown, env: Record<string, string> = {}) {
    const eventPath = join(directory, "event.json");
    const outputPath = join(directory, "output.txt");
    writeFileSync(eventPath, JSON.stringify(payload));
    const childEnv: NodeJS.ProcessEnv = { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, ...env };
    if (!env.GH_TOKEN) delete childEnv.GH_TOKEN;
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, [script], { cwd: directory, env: childEnv, encoding: "utf8", timeout: 10_000 },
        (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve({ stdout: out, stderr: err })));
    });
    return { output: outputs(readFileSync(outputPath, "utf8")), stdout, stderr };
  }

  /** A server change's jobs on `oses`, in a repository without tests: Linux runs no file, Windows its pull request shards. */
  const serverJobs = (oses: string[]) => prRun(["server/paths.ts"], oses);

  it.each(["native/pointer/Sources/PointerCore/Wire.swift", "electron/build-pointer-helper.mjs"])("runs the Pointer helper's Swift tests and build for a change to %s", async (file) => {
    const { directory, payload } = serverChange("changed\n", file);
    const { output } = await runPullRequest(directory, payload);
    expect(output.jobs).toContain("electron-smokes");
    expect(output).not.toHaveProperty("skip_pointer_helper");
  });

  it("runs the Windows jobs for a changed line that names Windows, and says why", async () => {
    const { directory, payload } = serverChange('if (process.platform === "win32") quote();\n');
    const { output, stdout, stderr } = await runPullRequest(directory, payload);
    expect(output).toEqual(serverJobs(PR));
    expect(stdout).toContain('Windows runs for the changed line "+if (process.platform === \\"win32\\") quote();"');
    expect(stderr).toBe("");
  });

  it("leaves the Windows jobs to main for a change that cannot break Windows first, and says how to run them", async () => {
    const { directory, payload } = serverChange("export const greeting = \"hello\";\n");
    const { output, stdout, stderr } = await runPullRequest(directory, payload);
    expect(output).toEqual(serverJobs(LINUX));
    expect(stdout).toContain('label the PR "windows" and re-run');
    expect(stderr).toBe("");
  });

  it("runs the Windows jobs for the desktop app's installer", async () => {
    const { directory, payload } = serverChange("app\n", "electron-builder.yml");
    expect((await runPullRequest(directory, payload)).output).toEqual(prRun(["electron-builder.yml"], PR));
  });

  it("runs the Windows jobs for the label the pull request has now, so a re-run after labelling runs them", async () => {
    const { directory, payload } = serverChange("export const greeting = \"hello\";\n");
    const api = await fakeLabelsApi(["bug", "windows"]);
    try {
      const { output, stderr } = await runPullRequest(directory, payload, api.env);
      expect(output).toEqual(serverJobs(PR));
      expect(stderr).toBe("");
      expect(api.requests).toEqual(["GET /repos/o/r/pulls/7 Bearer t"]);
    } finally {
      await api.close();
    }
  });

  it("falls back to the labels in the event when GitHub cannot answer", async () => {
    const { directory, payload } = serverChange("export const greeting = \"hello\";\n");
    const api = await fakeLabelsApi([], 502);
    try {
      const labelled = { pull_request: { ...payload.pull_request, labels: [{ name: "windows" }] } };
      const { output, stderr } = await runPullRequest(directory, labelled, api.env);
      expect(output).toEqual(serverJobs(PR));
      expect(stderr).toContain("reading the pull request's labels and draft state from its event (HTTP 502");
    } finally {
      await api.close();
    }
  });

  it("runs no Windows job for the windows label when the change selects none", async () => {
    const { directory, git, base } = fixture("src/App.tsx");
    writeFileSync(join(directory, "src/App.tsx"), "if (navigator.platform === \"win32\") {}\n");
    git("commit", "--quiet", "-am", "renderer");
    const api = await fakeLabelsApi(["windows"]);
    try {
      const payload = { pull_request: { number: 7, base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } } };
      const { output } = await runPullRequest(directory, payload, api.env);
      expect(output).toEqual(ciOutputs(selectCiScope(["src/App.tsx"]), LINUX));
      expect(api.requests).toEqual(["GET /repos/o/r/pulls/7 Bearer t"]);
    } finally {
      await api.close();
    }
  });

  it("runs only the static checks for a draft, and tells the gate, as the pull request is now", async () => {
    const { directory, payload } = serverChange("export const greeting = \"hello\";\n");
    const api = await fakeLabelsApi([], 200, true);
    try {
      const { output, stdout, stderr } = await runPullRequest(directory, payload, api.env);
      expect(output).toEqual({ ...ciOutputs(DRAFT_SCOPE, LINUX), draft: true });
      expect(output.jobs).toEqual([]);
      expect(stdout).toContain("a draft runs only these static checks");
      expect(stdout).toContain("marked ready for review");
      expect(stderr).toBe("");
    } finally {
      await api.close();
    }
    // Marked ready: the event still says draft, GitHub does not.
    const again = serverChange("export const greeting = \"hello\";\n");
    const ready = await fakeLabelsApi([], 200, false);
    try {
      const drafted = { pull_request: { ...again.payload.pull_request, draft: true } };
      expect((await runPullRequest(again.directory, drafted, ready.env)).output).toEqual(serverJobs(LINUX));
    } finally {
      await ready.close();
    }
  });

  it("falls back to the event's draft state when GitHub cannot answer", async () => {
    const { directory, payload } = serverChange("export const greeting = \"hello\";\n");
    const drafted = { pull_request: { ...payload.pull_request, draft: true } };
    expect((await runPullRequest(directory, drafted)).output).toEqual({ ...ciOutputs(DRAFT_SCOPE, LINUX), draft: true });
  });

  it.each([[false], [true]])("runs every check on Linux and Windows for the full-ci label, a draft or not (draft: %s)", async (draft) => {
    const { directory, git, base } = fixture("docs/guide.md");
    writeFileSync(join(directory, "docs/guide.md"), "changed\n");
    git("commit", "--quiet", "-am", "docs");
    const api = await fakeLabelsApi(["bug", FULL_CI_LABEL], 200, draft);
    try {
      const payload = { pull_request: { number: 7, base: { sha: base }, head: { sha: git("rev-parse", "HEAD") } } };
      const { output, stdout } = await runPullRequest(directory, payload, api.env);
      expect(FULL_CI_LABEL).toBe("full-ci");
      expect(output).toEqual(everything(PR));
      expect(stdout).toContain('every check, Linux and Windows, for the "full-ci" label');
    } finally {
      await api.close();
    }
  });
});
