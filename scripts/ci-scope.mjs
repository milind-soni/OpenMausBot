import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CODE, importGraph } from "./ci-import-graph.mjs";
import { versionOnlyPackageJson } from "./ci-version-bump.mjs";

// The ci.yml jobs a pull request runs only when its change can affect them;
// `static` and the `CI` gate always run. Besides these job ids a scope's checks
// name the vitest job's parts: "linux-tests", "host-tests" (Windows, and macOS
// where the event runs it), and the subsets in VITEST_SUBSETS.
export const SELECTABLE_JOBS = [
  "build", "vitest", "packaged-server", "windows-cua", "electron-smokes", "cloudflared-linux-arm64",
  "foss", "control-plane", "ui-smoke", "browser-identity", "package-linux", "browser-driver", "relay", "perf-counters",
];

// The server imports Electron and renderer modules, and the macOS smokes run
// the packaged server inside Electron, so a server change and a desktop change
// can affect the same checks.
const SERVER_CHECKS = [
  "build", "linux-tests", "host-tests", "packaged-server", "foss", "electron-smokes", "browser-identity", "browser-driver", "perf-counters",
];
// The packaged Linux app and the renderer smoke start the desktop app's pages and packaging: a pull request runs them for
// those, a server change on main and in the full lane.
const DESKTOP_CHECKS = [...SERVER_CHECKS, "package-linux", "ui-smoke"];
const EVERY_CHECK = [...DESKTOP_CHECKS, "windows-cua", "cloudflared-linux-arm64", "control-plane", "relay"];

/** What a pull request's change in each area can affect. */
export const AREA_CHECKS = {
  docs: ["docs-tests"],
  locales: ["build", "locale-tests"],
  // A renderer change runs the renderer's tests (the "web-tests" subset) on two shards, not the whole Linux suite.
  web: ["build", "web-tests", "ui-smoke", "perf-counters"],
  // English and the language loader every test's setup runs: the server's lines and its tests read them too.
  "web-shared": ["build", "linux-tests", "ui-smoke", "perf-counters"],
  // A test runs in the shards and in any job that names it (JOB_TESTS), nowhere else: no other code loads a test file.
  "script-tests": ["linux-tests", "host-tests"],
  "perf-gate": ["linux-tests", "perf-counters"],
  server: SERVER_CHECKS, desktop: DESKTOP_CHECKS,
  // The Windows CUA job starts these the way the installed app does, then lends the PC's screen through them.
  "windows-computer-control": [...DESKTOP_CHECKS, "windows-cua"],
  "control-plane": ["control-plane"],
  // The announcements file and its pictures: static validates them (scripts/check-announcements.mjs), and nothing else
  // reads them but the server's bundled copy, which that check covers.
  announcements: [],
  // The relay is its own package with its own lockfile; nothing outside relay/ reaches it except the shared vectors,
  // which it keeps a pinned copy of.
  relay: ["relay"],
  // The scripts that pick this run's jobs: static runs their tests, and the Linux shards run on what they select. A
  // change to how they pick the Windows jobs runs those too (windowsReason).
  "ci-selection": ["linux-tests", "host-tests"],
  // The other workflows run on their own paths, and static checks the ones its tests read; none changes a CI job.
  github: [],
  "e2e-vectors": [...SERVER_CHECKS, "relay"],
  everything: EVERY_CHECK,
};

/** Tests outside src/, scripts/ and electron/ that load a renderer file (beyond SRC_OUTSIDE_RENDERER) or read one by its
 * path; with them in "web-tests", a renderer change runs every test that can see it. */
export const RENDERER_TESTS_ELSEWHERE = [
  "server/app-settings/places.test.ts", "server/bot-change-frames.e2e.test.ts",
  "server/browser/chrome/host-setup.test.ts",
  "server/built-in-instances.test.ts",
  "server/cancelled-turn.e2e.test.ts",
  "server/cloud-team-gateway-mcp.e2e.test.ts",
  "server/drafts.test.ts",
  "server/host/grok-handoff.test.ts",
  "server/index.test.ts",
  "server/model-providers-docs.test.ts",
  "server/task-timeline.test.ts",
  "server/thread-page-frames.e2e.test.ts", "server/automation-runs-off-list.e2e.test.ts", "server/thread-pages-team.e2e.test.ts",
  "server/bot-visibility.e2e.test.ts", "server/cloud-team-changed-rows.e2e.test.ts",
  "shared/app-frame/theme-variables.test.ts",
  "shared/mcp-bot-access.test.ts",
];

/** The vitest files a pull request runs on Linux when it runs no full Linux
 * shards, as vitest filters. Locale tests: every test that reads a translation
 * other than English (the renderer's files take about nine minutes in one
 * process), with the Electron node tests, which compare their own copy of some
 * strings with every catalog, and the server's tests of its lines in other
 * languages (they load server/server-line-packs.ts). Docs tests: every test that
 * reads the docs. */
export const VITEST_SUBSETS = {
  "locale-tests": {
    part: "locale tests",
    files: [
      "src/",
      "electron/cua-launch.test.mjs",
      "electron/cua-watch-restart.test.mjs",
      "electron/cua-windows-isolation.test.mjs",
      "electron/menu.test.mjs",
      "electron/phone-key-credential.test.mjs",
      "electron/phone-writes.test.mjs",
      "electron/updater.test.mjs",
      "scripts/generate-locale.test.mjs",
      "scripts/testing/bot-tools-ui.e2e.test.ts",
      "scripts/testing/department-access-ui.e2e.test.ts",
      "scripts/testing/department-reach-ui.e2e.test.ts",
      "scripts/testing/key-readback.e2e.test.ts", "scripts/testing/new-bot-audience.e2e.test.ts",
      "scripts/testing/one-workspace-ui.e2e.test.ts",
      "scripts/testing/phone-write-gates.test.ts",
      "scripts/testing/point-and-tell.e2e.test.ts",
      "scripts/testing/rail-profile-ui.e2e.test.ts",
      "scripts/testing/routine-model-ui.e2e.test.ts",
      "scripts/testing/secret-card-descriptions.test.ts",
      "scripts/testing/team-conversation-share-ui.e2e.test.ts", "scripts/testing/team-layout-ui.e2e.test.ts",
      "scripts/testing/team-own-chat.e2e.test.ts",
      "scripts/testing/team-private-default-ui.e2e.test.ts",
      "scripts/testing/team-reach-ui.e2e.test.ts",
      "scripts/testing/team-side-switch-ui.e2e.test.ts",
      "scripts/testing/work-status-ui.e2e.test.ts",
      "server/app-watch/card.test.ts", "server/app-watch/moving.e2e.test.ts", "server/app-watch/moving.test.ts",
      "server/body-thread-guards.e2e.test.ts",
      "server/bot-link-mesh.e2e.test.ts",
      "server/bot-link-servers.e2e.test.ts",
      "server/bot-move-places.e2e.test.ts",
      "server/check-work-team.e2e.test.ts",
      "server/client-notifications.e2e.test.ts",
      "server/cloud-connections.e2e.test.ts",
      "server/provider-keys-sync.e2e.test.ts",
      "server/cloud-credit-queue.e2e.test.ts",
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
      "server/cloud-send-store.e2e.test.ts", "server/cloud-send-together.e2e.test.ts",
      "server/cloud-send.e2e.test.ts",
      "server/cloud-sync",
      "server/cloud-team-asker-owns.e2e.test.ts",
      "server/cloud-team-away.e2e.test.ts",
      "server/cloud-team-bitwarden.e2e.test.ts",
      "server/cloud-team-board.e2e.test.ts",
      "server/cloud-team-board-dispatch.e2e.test.ts",
      "server/cloud-team-box-audience.e2e.test.ts",
      "server/cloud-team-browser.e2e.test.ts",
      "server/cloud-team-check-backs.e2e.test.ts",
      "server/cloud-team-connections.e2e.test.ts",
      "server/cloud-team-conversation-owners.e2e.test.ts",
      "server/cloud-team-conversation-share.e2e.test.ts",
      "server/cloud-team-department-move.e2e.test.ts",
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
      "server/cloud-team-owners-healthy.e2e.test.ts",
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
      "server/cloud-team-webhook-makers.e2e.test.ts",
      "server/cloud-team.e2e.test.ts",
      "server/engine-images-board.e2e.test.ts",
      "server/host/brief-words.test.ts",
      "server/host/lending-lifts.test.ts",
      "server/lent-folders.e2e.test.ts",
      "server/move-back.e2e.test.ts",
      "server/move-chosen-bots.e2e.test.ts",
      "server/move-code-cloud.e2e.test.ts",
      "server/move-one-at-a-time.e2e.test.ts",
      "server/move-twice.e2e.test.ts",
      "server/routes/bot-move-code.test.ts",
      "server/one-home-came-back.e2e.test.ts",
      "server/one-home-keep.e2e.test.ts",
      "server/one-home-outdated.e2e.test.ts",
      "server/one-home-repair.e2e.test.ts",
      "server/move-files-there-and-back.e2e.test.ts",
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
      "server/session-person.e2e.test.ts",
      "server/shared-computers.e2e.test.ts",
      "server/shared-computers.gate.test.ts",
      "server/team-archive-read.e2e.test.ts",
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
      "server/cloud-team-bot-access.e2e.test.ts", "server/own-cloud-speech.e2e.test.ts",
      "server/room-thread-summaries.e2e.test.ts",
      "server/room-thread-close.e2e.test.ts",
      "server/cloud-team-one-answer.e2e.test.ts", "server/cloud-team-member-rules.e2e.test.ts", "server/cloud-team-bot-greeting.e2e.test.ts", "server/cloud-team-own-servers.e2e.test.ts", "server/cloud-team-group-maker.e2e.test.ts", "server/cloud-team-asking-rights.e2e.test.ts", "server/limit-lines.test.ts",
      "server/cloud-team-preference.e2e.test.ts",
      "server/cloud-team-rules.e2e.test.ts",
      "server/cloud-team-rules-running-turn.e2e.test.ts",
      "server/delegated-question-fallback.e2e.test.ts",
      "server/outside-work-threads.e2e.test.ts",
      "server/own-home.e2e.test.ts",
      "server/ask-to-move.e2e.test.ts", "server/cloud-offer-default-bot.e2e.test.ts",
      "server/cloud-team-ask-to-move.e2e.test.ts",
      "server/place-move.e2e.test.ts",
      "server/place-move-back.e2e.test.ts",
      "server/place-move-code.e2e.test.ts",
      "server/ask-to-move-code.e2e.test.ts", "server/ask-to-move-not-allowed.e2e.test.ts", "server/ask-to-move-two-computers.e2e.test.ts", "server/home-computer-leaving.e2e.test.ts", "server/place-move-home-computer.e2e.test.ts",
      "server/place-move-relay.e2e.test.ts", "server/move-unwritten-bot.e2e.test.ts",
      "server/places-elsewhere.e2e.test.ts",
      "server/question-routing.e2e.test.ts",
      "server/team-protocol.e2e.test.ts",
      "server/team-small-fixes.e2e.test.ts",
      "server/team-mausbot-followup.e2e.test.ts",
      "server/team-no-ai.e2e.test.ts",
      "server/team-phone-data.e2e.test.ts",
      "server/team-refused-handoff.e2e.test.ts",
      "server/thread-pages-team.e2e.test.ts",
      "server/cloud-team-changed-rows.e2e.test.ts",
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
      "server/host/handoff-sent.test.ts",
    ],
    shards: 2,
    nodeTests: true,
  },
  "web-tests": {
    part: "renderer tests",
    files: [
      "src/",
      // Tests under scripts/ and electron/: about a minute on Linux in all, and some read the renderer's files.
      "scripts/",
      "electron/",
      // Tests elsewhere that load a renderer file or read one (ci-scope.test.ts holds this list to the repository).
      ...RENDERER_TESTS_ELSEWHERE,
      // The journeys in a real browser against a vite build (server/*.ui.e2e.test.ts); they skip unless a browser is named.
      ".ui.e2e.test.",
    ],
    shards: 2,
    // The Electron node tests read the renderer's notices and catalogs.
    nodeTests: true,
  },
  "docs-tests": {
    part: "docs tests",
    files: ["scripts/testing/analytics-docs.test.ts", "scripts/testing/rollback-docs.test.ts", "scripts/testing/your-data-docs.test.ts", "server/model-providers-docs.test.ts", "src/locales/vocabulary.test.ts"],
    shards: 1,
    nodeTests: false,
  },
};

/** Renderer files that also run outside the renderer: the server imports
 * them, or the macOS app-frame smoke bundles them. ci-scope.test.ts holds this
 * equal to the import graph. The language packs are left out, though the
 * server reads their "server." lines: a change to English runs every Linux test,
 * and one to another language runs every test that reads it (the locale tests). */
export const SRC_OUTSIDE_RENDERER = [
  "src/components/app/app-frame-host.ts",
  "src/lib/citations.ts",
  "src/lib/composer-attachments.ts",
  "src/lib/peer-message.ts",
  "src/lib/random-uuid.ts",
  "src/lib/receipts.ts",
  "src/lib/relay-server.ts",
  "src/lib/upload-deadline.ts",
];

/** Renderer files every test loads through vite.config.ts's setupFiles (src/testing/all-locales.ts), with English, which
 * the server's lines and many tests outside the renderer read. */
export const WEB_SHARED = ["src/locales/en.json", "src/locales/index.ts", "src/testing/all-locales.ts"];

export const DOCS = /^(?:[^/]+\.md|docs\/.+\.md|\.github\/FUNDING\.yml)$/;

// The first matching rule names a path's area; a path no rule names can affect
// anything. English is the source every test reads, so en.json is web.
const AREAS = [
  [DOCS, "docs"], [/^(?:apps\/)?docs\//, "docs"],
  [/^scripts\/.+\.test\.[cm]?[jt]sx?$/, "script-tests"],
  [/^scripts\/(?:perf-gate\/|bench-desktop\.ts$|testing\/bench-)/, "perf-gate"],
  [/^scripts\/ci-(?:scope|import-graph|linux-lanes|version-bump)\.mjs$/, "ci-selection"],
  [/^\.github\/(?:workflows\/(?!ci\.yml$)[^/]+\.ya?ml|ISSUE_TEMPLATE\/[^/]+|CODEOWNERS|pull_request_template\.md|release\.yml)$/, "github"],
  [/^src\/locales\/(?:(?!en\.json$)[^/]+\.json|[^/]+\.test\.ts)$/, "locales"],
  [/^(?:src|public)\/|^[^/]+-preview\.html$/, "web"],
  [/^companion\/src\/e2e\/vectors\//, "e2e-vectors"],
  [/^(?:server|shared|packages\/phone-protocol|enterprise|companion|evals|skills|deploy|cloudflare\/composio-broker)\/|^(?:Dockerfile|\.dockerignore|compose\.yaml)$/, "server"],
  [/^electron\/(?:cua|cua-failure|cua-connection|capabilities|screen-status|shared-cua-connection|shared-computer-access|lent-screen-tools|lent-screen-failures|paced-typing)\.[cm]js$/, "windows-computer-control"],
  [/^(?:electron|build|native)\/|^(?:electron-builder\.yml|index\.html|rail\.html|point\.html)$/, "desktop"],
  [/^cloudflare\/control-plane\//, "control-plane"],
  [/^announcements\//, "announcements"],
  [/^relay\//, "relay"],
];

export function areaOf(file) {
  if (typeof file !== "string" || /\p{Cc}/u.test(file) || file.split("/").some((part) => !part || part === "." || part === "..")) {
    return "everything";
  }
  if (SRC_OUTSIDE_RENDERER.includes(file)) return "server";
  if (WEB_SHARED.includes(file)) return "web-shared";
  return AREAS.find(([pattern]) => pattern.test(file))?.[1] ?? "everything";
}

export const FULL_SCOPE = { areas: ["everything"], checks: [...EVERY_CHECK].sort() };

/** A push to main and a merge group: the build, every test file on Linux and the Windows shards, the macOS smokes and
 * the Linux checks no longer than a shard. The macOS shards, the Windows CUA smoke, the Linux package, the browser driver
 * and the ARM installer run in the full lane only: nightly, manual runs and the release lane. */
export const MAIN_SCOPE = {
  areas: ["main"],
  checks: [
    "browser-identity", "build", "control-plane", "electron-smokes", "foss", "host-tests", "linux-tests", "packaged-server", "ui-smoke",
  ],
};

/** A push whose commit already passed the CI gate in the merge queue: only the control-plane checks the broker deploy needs. */
export const QUEUED_SCOPE = { areas: ["tested in the merge queue"], checks: ["control-plane"] };

/** Paths the control-plane checks and the broker deploy build from besides cloudflare/'s own imports (deployReach): the
 * workspace's dependencies. */
export const DEPLOY_INPUTS = ["cloudflare/", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];

/** Whether a changed file can change what the control-plane checks test or the broker deploy ships: a file under
 * cloudflare/ or one it loads, typecheck included, anything but code beside one, or a DEPLOY_INPUTS path. */
export function deployReach(root, trackedFiles) {
  const loaded = new Set(importGraph(root, { types: true }).closure(trackedFiles.filter((file) => file.startsWith("cloudflare/"))));
  const folders = new Set([...loaded].map((file) => dirname(file)));
  return (file) => loaded.has(file) || (!CODE.test(file) && folders.has(dirname(file)))
    || DEPLOY_INPUTS.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path));
}

/** Main's checks for a push whose own commits change nothing the control-plane checks or the broker deploy read: the
 * nightly run checks and deploys the broker whatever changed. */
export const MAIN_SCOPE_NO_DEPLOY = { areas: ["main"], checks: MAIN_SCOPE.checks.filter((check) => check !== "control-plane") };

/** The areas whose change no Windows job, eval, package or server smoke can see: a push to main that changes only these runs
 * the checks a pull request runs for them. The nightly run tests every commit's result on every platform. */
export const NARROW_ON_MAIN = ["docs", "locales", "web", "web-shared", "announcements", "relay", "github"];

/** The checks for a push to main that changes only NARROW_ON_MAIN's areas, or null when it runs main's. The performance
 * counters compare a change with main, so on main they would compare it with itself. */
export function narrowMainScope(files) {
  if (files.length === 0 || !files.every((file) => NARROW_ON_MAIN.includes(areaOf(file)))) return null;
  const { areas, checks } = selectCiScope(files);
  return { areas, checks: checks.filter((check) => check !== "perf-counters") };
}

/** The test files each of these jobs runs, as its vitest filters in ci.yml (ci-scope.test.ts holds them equal). A change
 * to one of them selects its job whatever its area. */
export const JOB_TESTS = {
  "ui-smoke": [
    "scripts/testing/control-omb-ui.e2e.test.ts", "scripts/testing/bot-tools-ui.e2e.test.ts", "scripts/testing/thinking-timer-ui.e2e.test.ts",
    "scripts/testing/team-share-ui.e2e.test.ts", "scripts/testing/org-library-ui.e2e.test.ts", "scripts/testing/browser-evidence.e2e.test.ts",
    "scripts/testing/browser-fill.e2e.test.ts", "scripts/testing/browser-input.e2e.test.ts", "scripts/testing/rich-table-composer-ui.e2e.test.ts",
    "scripts/testing/computer-panel-focus-ui.e2e.test.ts", "scripts/testing/mobile-code-blocks-ui.e2e.test.ts",
    "scripts/testing/inline-page-height-ui.e2e.test.ts", "scripts/testing/room-pages-ui.e2e.test.ts", "scripts/testing/room-feed-ui.e2e.test.ts",
  ],
  "browser-identity": ["scripts/testing/browser-identity.e2e.test.ts", "scripts/testing/browser-passkey.e2e.test.ts"],
  "browser-driver": [
    "server/browser/cdp/s4-", "server/browser/checklist.e2e", "server/browser/passkey-wall.e2e", "server/browser/viewers/viewers.e2e",
    "server/browser/viewers/stream-v2.e2e", "server/browser/desktop/desktop.e2e",
  ],
};

/** Jobs a change selects only when it touches a file the job's tests load (`reach`, from the import graph), not for any
 * server change. They count what their tests load themselves, not the whole server a fixture starts: the browser driver
 * about a fifth of the server, browser identity the launcher and what its harness loads. The other jobs that run on a
 * server change (the macOS smokes, the packaged server, the open-source edition) start the whole server. */
export const IMPORT_SCOPED_JOBS = {
  // `docker build --target runtime`: the runtime stage copies nothing from the repository but these.
  "browser-driver": { paths: ["Dockerfile", ".dockerignore"] },
  "browser-identity": { paths: [] },
};

/** Every test's setup (vite.config.ts, evals/vitest.config.ts). */
const TEST_SETUP = ["server/testing/setup.ts", "src/testing/all-locales.ts"];

/** The server's entry, which loads nearly all of it: a closure that stops there counts what a test loads itself, not the
 * server its fixture starts. */
const SERVER_ENTRY = new Set(["server/index.ts"]);

/** Whether a changed file can affect each import-scoped job, from the repository at `root` and its file list. A job
 * whose test files cannot be found (a partial checkout) is reached by every file. */
export function jobReach(root, trackedFiles) {
  const graph = importGraph(root);
  const tests = trackedFiles.filter((file) => /\.test\.[cm]?[jt]sx?$/.test(file));
  return Object.fromEntries(Object.entries(IMPORT_SCOPED_JOBS).map(([job, { paths }]) => {
    const entries = JOB_TESTS[job].flatMap((filter) => tests.filter((file) => file.includes(filter)));
    if (entries.length === 0) return [job, () => true];
    const loaded = new Set(graph.closure([...entries, ...TEST_SETUP], { stop: SERVER_ENTRY }));
    // A file the code reads by its path rather than imports: anything but code beside a file the job loads.
    const folders = new Set([...loaded].map((file) => dirname(file)));
    return [job, (file) => loaded.has(file) || (!CODE.test(file) && folders.has(dirname(file))) || paths.includes(file)];
  }));
}

/** A pull request's areas and the checks they select, from its changed files. With `reach` (jobReach), an import-scoped
 * job runs only when a changed file reaches it. */
export function selectCiScope(files, { reach } = {}) {
  const areas = Array.isArray(files) && files.length > 0 ? [...new Set(files.map(areaOf))].sort() : ["everything"];
  if (areas.includes("everything")) return FULL_SCOPE;
  const checks = new Set(areas.flatMap((area) => AREA_CHECKS[area]));
  if (reach) for (const job of Object.keys(IMPORT_SCOPED_JOBS)) if (checks.has(job) && !files.some((file) => reach[job](file))) checks.delete(job);
  // Both subsets read the whole renderer: together they run the Linux shards once instead.
  if (checks.has("web-tests") && checks.has("locale-tests")) {
    checks.delete("web-tests");
    checks.delete("locale-tests");
    checks.add("linux-tests");
  }
  for (const [job, filters] of Object.entries(JOB_TESTS)) {
    if (files.some((file) => /\.test\.[cm]?[jt]sx?$/.test(file) && filters.some((filter) => file.startsWith(filter)))) checks.add(job);
  }
  return { areas, checks: [...checks].sort() };
}

/** The pull request label that runs every check a pull request can run, whatever it changes. */
export const FULL_CI_LABEL = "full-ci";

/** A draft runs the static checks only, until it is marked ready for review (which starts CI again) or labelled. */
export const DRAFT_SCOPE = { areas: ["draft"], checks: [] };

/** The pull request label that runs the Windows jobs whatever the change. */
export const WINDOWS_LABEL = "windows";

/** Paths whose change can break Windows first: Windows by name (outside .github/, whose other workflows the Windows
 * jobs never run), the installer and its native parts, the dependencies, the scripts that build or package the app and
 * the packaged server smoke the Windows jobs run, and what decides how the Windows shards run. The rest of the desktop
 * app (electron/), the macOS-only smokes and package.json without a lockfile change run Windows on main; a changed line
 * of Windows code in them still runs it here (WINDOWS_TEXT). scripts/ci-scope.mjs runs Windows for a changed line of
 * its code, not for one that only adds or removes a file in one of its lists (SELECTION_LOGIC). */
export const WINDOWS_PATH = new RegExp([
  String.raw`^(?!\.github/)(?:.*[/._-])?(?:win|win32|win64|windows|nsis|powershell|pwsh)(?:[/._-]|$)`,
  String.raw`\.(?:ps1|psm1|psd1|cmd|bat|exe|msi|nsh|nsi)$`,
  String.raw`^(?:build|third_party)/`,
  String.raw`^(?:electron-builder\.yml|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.gitattributes|vite\.config\.ts)$`,
  String.raw`^\.github/workflows/ci\.yml$`,
  String.raw`^scripts/testing/(?:host-e2e\.ts|duration-sequencer\.ts|vitest-shard-weights\.json|ci-retry-[^/]+)$|^server/testing/host-timeout\.ts$`,
  String.raw`^scripts/(?:build|bundle|package|after-pack|stage)[^/]*$|^scripts/smoke-packaged-server\.mjs$`,
].join("|"), "i");

/** Code that behaves differently on Windows: its platform name, path module, shells, executables and environment
 * variables, Node's Windows-only spawn options and its CI runner. The word "Windows" or "PowerShell" in prose (a
 * comment, a message a person reads) is not code, and the line's comments are left out before this is matched
 * (codeOfLine). */
export const WINDOWS_TEXT = new RegExp([
  String.raw`\bwin32\b|\bwindows-latest\b|\bpowershell\b|\bpwsh\b|\bcmd\.exe\b|\.exe\b|\bpath\.win32\b`,
  String.raw`\b(?:USERPROFILE|LOCALAPPDATA|APPDATA|PATHEXT|ComSpec)\b|\bwindows(?:Hide|VerbatimArguments)\b`,
].join("|"));

/** The file that decides how the Windows shards run, where a changed line runs them unless it is only quoted names in
 * one of its lists (a test file added to the locale tests, say). */
const SELECTION_LOGIC = "scripts/ci-scope.mjs";
const LIST_ENTRY = /^\s*(?:"[^"\\]*"\s*,?\s*)+$/;

const SLASH_COMMENTS = /\.(?:[cm]?[jt]sx?|css|rs|go|swift|kt)$/i;
const HASH_COMMENTS = /(?:\.(?:ya?ml|sh|bash|py|toml|rb)|(?:^|\/)(?:Dockerfile|\.gitattributes|\.npmrc|\.dockerignore))$/i;

/** A changed line's code with its comments left out, from the file it is in: nothing for a line that is a comment,
 * else what comes before a comment at its end. */
export function codeOfLine(text, file = "") {
  if (SLASH_COMMENTS.test(file)) {
    const code = text.replace(/\/\*.*?\*\//g, "");
    return /^\s*(?:\/\/|\/\*|\*)/.test(code) ? "" : code.replace(/(?:^|\s)\/\/.*$/, "");
  }
  if (HASH_COMMENTS.test(file)) return /^\s*#/.test(text) ? "" : text.replace(/\s#.*$/, "");
  return text;
}

/** Why a pull request runs the Windows jobs, or null when nothing in it is Windows-sensitive: its label, a path above,
 * an e2e file the Windows shards also run (`hostE2e`), or a changed line in `lines` (`git diff -U0` of its code) that is
 * Windows code or SELECTION_LOGIC's code. */
export function windowsReason({ files, labels = [], hostE2e = [], lines = () => [] }) {
  if (labels.includes(WINDOWS_LABEL)) return `the "${WINDOWS_LABEL}" label`;
  // The Electron modules that start computer control run on Windows in the Windows CUA smoke, which needs the Windows jobs.
  const file = files.find((path) => WINDOWS_PATH.test(path) || areaOf(path) === "windows-computer-control" || hostE2e.includes(path));
  if (file) return file;
  let changed;
  try {
    changed = lines();
  } catch (error) {
    return `a change whose lines could not be read (${error.message})`;
  }
  // `git diff` names each file before its lines; a line is read as code of that file.
  let inFile = "";
  const line = changed.find((text) => {
    const header = /^diff --git a\/.* b\/(.+)$/.exec(text) ?? /^\+\+\+ b\/(.+)$/.exec(text);
    if (header) inFile = header[1];
    if (!/^[+-](?![+-]{2} )/.test(text)) return false;
    const code = codeOfLine(text.slice(1), inFile);
    return WINDOWS_TEXT.test(code) || (inFile === SELECTION_LOGIC && code.trim() !== "" && !LIST_ENTRY.test(code));
  });
  return line ? `the changed line ${JSON.stringify(line.slice(0, 80))}` : null;
}

/** A push's own diff (before..after) needs no runtime jobs when it is docs
 * only or only bumps package.json's version. `show(rev, path)` reads a file. */
export function selectPushScope(files, show) {
  if (!Array.isArray(files) || files.length === 0) return { runtime: true };
  if (files.every((file) => areaOf(file) === "docs" && DOCS.test(file))) return { runtime: false };
  if (files.length === 1 && files[0] === "package.json") {
    try {
      if (versionOnlyPackageJson(show("before", "package.json"), show("after", "package.json"))) return { runtime: false };
    } catch { /* unreadable: run everything */ }
  }
  return { runtime: true };
}

// macOS runners are the scarce ones (five at a time for the whole account),
// and only a couple of test blocks are macOS-only, so a PR runs the suite on
// Linux, and on Windows only when its change can break Windows (windowsReason);
// a push to main and a merge group run Linux and Windows. The full lane adds
// macOS. A PR that can affect the macOS smokes still runs them.
export const ALL_OS = ["macos-latest", "ubuntu-latest", "windows-latest"];
export const LINUX_OS = ["ubuntu-latest"];
export const WINDOWS_OS = ["ubuntu-latest", "windows-latest"];

/** Events whose runs test every platform: the nightly run, manual runs and the release lane (a manual run). */
export const FULL_LANE_EVENTS = ["schedule", "workflow_dispatch"];

/** Which lane an event's run is: a pull request's own areas, main's, or every check on every platform. */
export function laneOf(event) {
  if (event === "pull_request") return "pr";
  if (event === "push" || event === "merge_group") return "main";
  return "full";
}

export const VITEST_SHARDS = { "macos-latest": 5, "ubuntu-latest": 8, "windows-latest": 4 };

// Test files at once on each platform's runner (OMB_VITEST_WORKERS, vite.config.ts): one for each of the 4 vCPU of a
// Linux or Windows runner, which one file at a time leaves mostly idle. More Windows shards of fewer files would take
// more of the account's runners for longer, since each job spends a minute and a half setting up, and the queue for a
// runner is most of what a run waits for.
export const VITEST_WORKERS = { "macos-latest": 2, "ubuntu-latest": 4, "windows-latest": 4 };
const VITEST_WORKERS_LINUX = VITEST_WORKERS["ubuntu-latest"];

/** The tests that only read the source, as vitest filters: static runs them on every run, before any runner is asked
 * for, so the vitest shards leave them out (ci.yml's "Source guards" step names exactly these). */
export const SOURCE_GUARDS = [
  "src/locales/", "scripts/testing/file-size-ratchet.test.ts", "scripts/testing/index-route-ratchet.test.ts", "scripts/testing/store-read-ratchet.test.ts",
  "scripts/testing/tighten-ratchets.test.ts", "scripts/testing/comment-history.test.ts", "scripts/testing/lazy-server-modules.test.ts",
  "scripts/testing/duration-sequencer.test.ts", "scripts/testing/host-e2e.test.ts", "scripts/testing/ci-retry-list.test.ts",
  "scripts/testing/workflow-permissions.test.ts", "scripts/testing/source-coverage-map.test.ts", "scripts/testing/dependency-advisories.test.ts", "scripts/testing/phone-route-coverage.test.ts", "src/lib/copy-text.guard.test.ts", "src/components/Select.guard.test.ts",
];
/** The tests of how CI picks its jobs, which static runs on every run too (its "Verify CI selection" step). */
export const CI_TESTS = [
  "scripts/ci-scope.test.ts", "scripts/ci-workflow.test.ts", "scripts/testing/verification-docs.test.ts", "scripts/testing/no-shell-spawn.test.ts",
];
/** What static runs, as vite.config.ts's exclude reads it (OMB_VITEST_SKIP): a folder as a glob. */
export const SOURCE_GUARD_SKIP = [...SOURCE_GUARDS, ...CI_TESTS].map((filter) => (filter.endsWith("/") ? `${filter}**` : filter));

/** The tests that read nothing of the machine they run on, as OMB_VITEST_SKIP: the renderer's (they read the platform
 * from the desktop bridge), the behavior evals and the mascots' shapes. */
export const WINDOWS_FULL_LANE_TESTS = ["src/**", "evals/**", "scripts/mascot-bodies/**"];

/** ci.yml's vitest matrix: every shard of every selected platform, and which e2e files that platform runs. A pull
 * request's leaves out the test files in `skip` (prDeferredE2e). Windows runs WINDOWS_FULL_LANE_TESTS only in the
 * `full` lane. */
export function vitestMatrix(oses, { skip = [], full = false } = {}) {
  const left = (os) => [...SOURCE_GUARD_SKIP, ...skip, ...(os === "windows-latest" && !full ? WINDOWS_FULL_LANE_TESTS : [])].join(" ");
  return {
    include: oses.flatMap((os) => Array.from({ length: VITEST_SHARDS[os] }, (_, i) => ({
      os, part: `shard ${i + 1}/${VITEST_SHARDS[os]}`, shard: i + 1, shards: VITEST_SHARDS[os], files: "", skip: left(os),
      e2e: os === "ubuntu-latest" ? "all" : "host", node_tests: i === 0, workers: VITEST_WORKERS[os],
    }))),
  };
}

/** The e2e files of more than about two minutes on a Linux shard once the slow tests were made faster (the shards of
 * the run that did it, Dec 7 2026), which a pull request runs only when it changes what they exercise (prDeferredE2e),
 * each with the paths it exercises that its imports do not show: the server code it reaches only through the server it
 * starts, and what its fixture wires in. Main, merge groups, the nightly run and the release lane run them always. The
 * slow files that caught a real break on a pull request in December 2026 stay on every one (docs/ci.md):
 * delta-context.e2e, direct-coordination.e2e, context-compaction.e2e and cloud-team.e2e. */
export const PR_DEFERRED_E2E = {
  "server/cloud-lending-memory.e2e.test.ts": ["server/lending-memory", "server/cloud-lending", "server/host/cloud-lending", "connector/"],
  "server/group-local-vm.e2e.test.ts": ["server/container-", "server/local-vm"],
  "server/parallel-threads.e2e.test.ts": ["server/auto-vm-claims.ts", "server/host/browser-seats.ts"],
  "server/room-coordination.e2e.test.ts": ["server/runtime/", "server/coordinator.ts", "server/team-coordination-rules.ts"],
  "server/own-home.e2e.test.ts": ["electron/own-home", "server/own-home", "scripts/testing/own-home-fixture.ts", "server/move-"],
  "server/outside-lineage.e2e.test.ts": ["server/host/outside-"],
  "server/incidents.e2e.test.ts": ["server/routine-recovery.ts"],
  "server/surface-pins.e2e.test.ts": ["server/surface.ts", "server/local-computer"],
  "server/phone-shared-vm.e2e.test.ts": ["server/host/shared-vm-control.ts", "server/container-"],
};

/** What every e2e fixture loads to start servers and drive them, what bundles the server they start, and every test's
 * setup: a change there reaches every e2e file alike, and the lighter ones a pull request still runs test it. */
const E2E_HARNESS = ["scripts/control-omb.ts", "scripts/testing/cloud-send-fixture.ts", "scripts/testing/own-home-fixture.ts",
  "server/testing/build-server-bundle.ts", ...TEST_SETUP];

/** The deferred e2e files a pull request leaves to main: each one whose own code `files` does not change. Its own code
 * is the test file itself; any file whose name starts with the test's (server/one-home.e2e.test.ts: electron/one-home-
 * main.mjs, server/limit-reset.e2e.test.ts: server/limit-resets.ts); the paths listed with it; and what it loads
 * (`graph`, ci-import-graph.mjs), the server it starts not followed (server/index.ts loads nearly all of the server),
 * less what the shared harness loads, with anything but code beside that. */
export function prDeferredE2e(files, graph, deferred = PR_DEFERRED_E2E) {
  const stop = SERVER_ENTRY;
  const harness = new Set(graph.closure(E2E_HARNESS, { stop }));
  const name = (file) => file.split("/").pop();
  return Object.entries(deferred).filter(([test, paths]) => {
    const stem = name(test).replace(/\.e2e\.test\.ts$/, "");
    const own = new Set(graph.closure([test], { stop }).filter((file) => !harness.has(file)));
    const folders = new Set([...own].map((file) => dirname(file)));
    return !files.some((file) => own.has(file) || name(file).startsWith(stem) || paths.some((path) => file.startsWith(path))
      || (!CODE.test(file) && folders.has(dirname(file))));
  }).map(([test]) => test);
}

/** The test files vite.config.ts's include names (ci-scope.test.ts holds them equal). */
export const VITEST_INCLUDE = /^(?:(?:evals|server|src|shared|packages|companion|enterprise|connector)\/.+\.test\.ts|electron\/.+\.test\.mjs|scripts\/.+\.test\.(?:mjs|ts))$/;

/** The tests a pull request that runs only the tests its change reaches (prAffectedTests) runs whatever it changes: fast
 * e2e files over a turn, a thread, a failed turn, Cloud send and a Team, and the slow files that caught a real break on
 * a pull request in December 2026 (docs/ci.md). */
export const PR_CORE_TESTS = [
  "server/main-thread.e2e.test.ts", "server/cancelled-turn.e2e.test.ts", "server/turn-clock.e2e.test.ts", "server/claude-turn-failures.e2e.test.ts",
  "server/body-thread-guards.e2e.test.ts", "server/cloud-send.e2e.test.ts", "server/cloud-team.e2e.test.ts", "server/context-compaction.e2e.test.ts",
  "server/delta-context.e2e.test.ts", "server/direct-coordination.e2e.test.ts",
];

/** The behavior evals' tests, which check what a whole server does: a pull request runs them for any file that server
 * loads, and for the scenarios and bundled skills they read by path (EVAL_PATHS). */
export const EVAL_TESTS = ["evals/evals.test.ts", "evals/golden/golden.test.ts"];
const EVAL_PATHS = ["evals/", "skills/"];

/** A language pack, which every test's setup loads (src/testing/all-locales.ts): on a pull request that runs its own test
 * list, the tests that read it run as the locale tests, and for English the renderer's tests too (prAffectedChecks). */
export const LOCALE_PACK = /^src\/locales\/[^/]+\.json$/;

/** The test subsets a pull request that runs its own test list (prAffectedTests) adds for the language packs it changes. */
export function prAffectedChecks(files) {
  const packs = files.filter((file) => LOCALE_PACK.test(file));
  return packs.length === 0 ? [] : ["locale-tests", ...(packs.includes("src/locales/en.json") ? ["web-tests"] : [])];
}

/** Past this many files a pull request runs every Linux file: its own list would save little and fill the command line. */
export const PR_AFFECTED_MAX_FILES = 400;

/** Tests' own helpers. A fixture names its preludes (.mjs) in a string, and any other that no test loads by an import. */
const TEST_HELPER = /^(?:server|src)\/testing\/.+\.[cm]?[jt]sx?$/;

/** A test's own name without its test suffix and extension: `server/limit-reset.e2e.test.ts` is `limit-reset`. */
const testStem = (test) => test.split("/").pop().replace(/(?:\.e2e)?\.test\.[cm]?[jt]sx?$/, "");
const baseName = (file) => file.split("/").pop().replace(/\..*$/, "");

/** The Linux test files a pull request runs when it runs only what its change reaches, or null for every file. A test
 * runs when the change touches its own code: the test file; what it loads (`graph`, ci-import-graph.mjs), the server
 * its fixture starts not followed (server/index.ts loads nearly all of it); anything but code beside those; or a file
 * named for it (`limit-reset` for limit-reset.e2e.test.ts and limit-resets.ts, the name eight letters or more unless
 * it is the whole name). PR_CORE_TESTS run always, and EVAL_TESTS for the server they start too. Every file runs when
 * the change touches what every e2e fixture and every test's setup load (E2E_HARNESS) other than a language pack, or a
 * TEST_HELPER named in a string, or when more than PR_AFFECTED_MAX_FILES would run. */
export function prAffectedTests(files, graph, trackedFiles) {
  const harness = new Set(graph.closure(E2E_HARNESS, { stop: SERVER_ENTRY }));
  const harnessFolders = new Set([...harness].map((file) => dirname(file)));
  const shared = (file) => !LOCALE_PACK.test(file) && (harness.has(file) || (!CODE.test(file) && harnessFolders.has(dirname(file))));
  if (files.some(shared)) return null;
  const tests = trackedFiles.filter((file) => VITEST_INCLUDE.test(file));
  const loaded = new Set(graph.closure(tests, { stop: SERVER_ENTRY }));
  if (files.some((file) => TEST_HELPER.test(file) && (file.endsWith(".mjs") || !loaded.has(file)))) return null;
  const selected = tests.filter((test) => {
    if (PR_CORE_TESTS.includes(test)) return true;
    const stem = testStem(test);
    const evals = EVAL_TESTS.includes(test);
    const own = new Set(graph.closure([test], evals ? {} : { stop: SERVER_ENTRY }));
    const folders = new Set([...own].map((file) => dirname(file)));
    return files.some((file) => own.has(file) || (!CODE.test(file) && folders.has(dirname(file)))
      || (evals && EVAL_PATHS.some((path) => file.startsWith(path)))
      || baseName(file) === stem || (stem.length >= 8 && baseName(file).startsWith(stem)));
  });
  return selected.length > PR_AFFECTED_MAX_FILES ? null : selected;
}

/** A Linux shard's share of a pull request's own test list, in recorded seconds of four files at once: about six
 * minutes, the length of a full-run shard. */
const AFFECTED_SHARD_SECONDS = 6 * 60 * VITEST_WORKERS_LINUX;

/** How many Linux shards a list of test files takes, from their recorded seconds (vitest-shard-weights.json). */
export function affectedShards(tests, weights = linuxWeights()) {
  const known = Object.entries(weights).filter(([file]) => /\.e2e\.test\./.test(file)).map(([, seconds]) => seconds).sort((a, b) => a - b);
  const e2eDefault = known[known.length >> 1] ?? 1;
  const seconds = tests.reduce((sum, test) => sum + (weights[test] ?? (/\.e2e\.test\./.test(test) ? e2eDefault : 1)), 0);
  return Math.min(VITEST_SHARDS["ubuntu-latest"], Math.max(1, Math.ceil(seconds / AFFECTED_SHARD_SECONDS)));
}

function linuxWeights() {
  try {
    return JSON.parse(readFileSync(new URL("./testing/vitest-shard-weights.json", import.meta.url), "utf8")).linux ?? {};
  } catch {
    return {};
  }
}

/** What ci.yml runs for a scope on an event whose suite covers `oses`: the
 * selected job ids and the vitest matrix. With `only` (prAffectedTests), Linux runs those files instead of every one,
 * and each test subset its scope selects beside them. `full` is the full lane's matrix (vitestMatrix). */
export function ciOutputs({ checks }, oses, { skip = [], only = null, full = false } = {}) {
  const platforms = oses.filter((os) => checks.includes(os === "ubuntu-latest" ? "linux-tests" : "host-tests"));
  const linuxOnly = only && platforms.includes("ubuntu-latest");
  const { include } = vitestMatrix(linuxOnly ? platforms.filter((os) => os !== "ubuntu-latest") : platforms, { skip, full });
  const linux = (part, files, shards, nodeTests) => {
    // ci.yml expands these contributor-controlled paths unquoted in a shell.
    if (files.some(file => !/^(?!-)[A-Za-z0-9._/-]+$/.test(file))) throw new Error("Cannot run a selected test with an unsupported path in the CI matrix.");
    for (let shard = 1; shard <= shards; shard++) {
      include.push({
        os: "ubuntu-latest", part: shards > 1 ? `${part} ${shard}/${shards}` : part, shard, shards,
        files: files.join(" "), skip: SOURCE_GUARD_SKIP.join(" "), e2e: "all", node_tests: nodeTests && shard === 1, workers: VITEST_WORKERS["ubuntu-latest"],
      });
    }
  };
  // An empty list runs no Linux file: vitest given no file runs them all.
  if (linuxOnly && only.length > 0) linux("affected tests", only, affectedShards(only), true);
  for (const [check, { part, files, shards, nodeTests }] of Object.entries(VITEST_SUBSETS)) {
    if ((platforms.includes("ubuntu-latest") && !linuxOnly) || !checks.includes(check)) continue;
    linux(part, files, shards, nodeTests && !linuxOnly);
  }
  const jobs = SELECTABLE_JOBS.filter((job) => (job === "vitest" ? include.length > 0
    : job === "windows-cua" ? checks.includes(job) && oses.includes("windows-latest") : checks.includes(job)));
  return {
    jobs,
    vitest_os: oses,
    // macOS's packaged server smoke runs in the macOS smokes job.
    packaged_server_os: oses.filter((os) => os !== "macos-latest"),
    // GitHub refuses an empty matrix, so a vitest job its `if` skips keeps the full one.
    vitest_matrix: include.length > 0 ? { include } : vitestMatrix(oses, { full }),
  };
}

/** What the macOS smokes' last step builds and tests: the Pointer helper's Swift package and the script that bundles it. */
const POINTER_HELPER = /^native\/pointer\/|^electron\/build-pointer-helper\.mjs$/;

/** Whether a pull request's macOS smokes leave the Pointer helper's Swift tests and universal build to main: about six
 * of that job's ten minutes in December 2026, on the scarcest runners, and nothing else in the job uses what it builds.
 * A change that selects every check (package.json, ci.yml) runs it. */
export function skipsPointerHelper(files, { areas }) {
  return !areas.includes("everything") && !files.some((file) => POINTER_HELPER.test(file));
}

const SHA = /^[a-f\d]{40}(?:[a-f\d]{24})?$/i;

const git = (args) => execFileSync("git", args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });

function changedFiles(range) {
  // Disabling rename detection retains both old and new paths, including deletions.
  const diff = git(["diff", "--name-only", "--no-renames", "-z", range, "--"]);
  if (!diff || !diff.endsWith("\0")) throw new Error("Empty or invalid changed-path output");
  return diff.slice(0, -1).split("\0");
}

/** The added and removed lines of a range's code, docs and translations left out. */
function changedCodeLines(range) {
  return execFileSync("git", [
    "diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", range, "--", ".", ":(exclude)*.md", ":(exclude)docs/**", ":(exclude)src/locales/**",
  ], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).split("\n");
}

async function github(path) {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = "https://api.github.com" } = process.env;
  if (!GH_TOKEN || !GITHUB_REPOSITORY) throw new Error("GH_TOKEN and GITHUB_REPOSITORY are needed to read CI runs");
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
    headers: { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} reading ${path.split("?")[0]}`);
  return response.json();
}

const ciRuns = async (sha) => (await github(`/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`)).workflow_runs;

/** A pull request's labels and draft state as they are now, so a label added, or a draft marked ready, after the push
 * counts when the run is re-run; the event's own when GitHub cannot be read. */
async function pullRequestState(pr) {
  const names = (labels) => (Array.isArray(labels) ? labels : []).map((label) => label?.name).filter((name) => typeof name === "string");
  const fromEvent = { labels: names(pr?.labels), draft: pr?.draft === true };
  if (!Number.isSafeInteger(pr?.number) || !process.env.GH_TOKEN || !process.env.GITHUB_REPOSITORY) return fromEvent;
  try {
    const now = await github(`/pulls/${pr.number}`);
    return { labels: names(now.labels), draft: now.draft === true };
  } catch (error) {
    console.warn(`CI scope: reading the pull request's labels and draft state from its event (${error.message})`);
    return fromEvent;
  }
}

const trackedFiles = () => git(["ls-files", "-z"]).split("\0").filter(Boolean);

/** Does the commit before this push have a CI run of its own, waiting, running or finished? ci.yml gives every push to
 * main one, so that run answers for its changes, red or green. Without one, or with only a cancelled one, nothing
 * tested them, and this push must run main's checks whatever its own diff. */
async function previousCommitHasRun(sha) {
  return (await ciRuns(sha)).some((run) => ["push", "merge_group", ...FULL_LANE_EVENTS].includes(run.event)
    && run.conclusion !== "cancelled");
}

/** Did this exact commit pass the CI gate in the merge queue? The queue lands a merge group's own commit, so its run
 * already tested what this push brings; the gate job is read because the push can come before the run has finished. */
async function passedMergeQueue(sha) {
  for (const run of (await ciRuns(sha)).filter((candidate) => candidate.event === "merge_group")) {
    const { jobs } = await github(`/actions/runs/${run.id}/jobs?per_page=100`);
    if (jobs.some((job) => job.name === "CI" && job.conclusion === "success")) return true;
  }
  return false;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lane = laneOf(process.env.GITHUB_EVENT_NAME);
  let scope = lane === "main" ? MAIN_SCOPE : FULL_SCOPE;
  let vitestOs = lane === "main" ? WINDOWS_OS : ALL_OS;
  let draft = false;
  // A pull request's slow e2e files that its change does not reach (prDeferredE2e).
  let deferred = [];
  // A pull request's own Linux test list (prAffectedTests), or null for every file.
  let only = null;
  let skipPointerHelper = false;
  if (lane === "pr") {
    try {
      const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      const base = pr?.base?.sha;
      const head = pr?.head?.sha;
      if (![base, head].every((sha) => typeof sha === "string" && SHA.test(sha))) {
        throw new Error("Missing or invalid pull request commit SHAs");
      }
      const files = changedFiles(`${base}...${head}`);
      const state = await pullRequestState(pr);
      let reach, graph, tracked;
      try {
        tracked = trackedFiles();
        reach = jobReach(process.cwd(), tracked);
        graph = importGraph(process.cwd());
      } catch (error) {
        console.warn(`CI scope: running every job a change's areas select, because the import graph is unavailable: ${error.message}`);
      }
      scope = selectCiScope(files, { reach });
      vitestOs = LINUX_OS;
      if (state.labels.includes(FULL_CI_LABEL)) {
        scope = FULL_SCOPE;
        vitestOs = WINDOWS_OS;
        console.log(`CI scope: every check, Linux and Windows, for the "${FULL_CI_LABEL}" label`);
      } else if (state.draft) {
        scope = DRAFT_SCOPE;
        draft = true;
        console.log(`CI scope: a draft runs only these static checks, and CI fails until it is marked ready for review, which runs the checks for ${selectCiScope(files, { reach }).checks.join(", ") || "nothing more"} (or label it "${FULL_CI_LABEL}" and re-run)`);
      } else if (scope.checks.includes("host-tests")) {
        const why = windowsReason({
          files,
          labels: state.labels,
          hostE2e: Object.keys((await import("./testing/host-e2e.ts")).HOST_E2E),
          lines: () => changedCodeLines(`${base}...${head}`),
        });
        if (why) vitestOs = WINDOWS_OS;
        console.log(why ? `CI scope: Windows runs for ${why}`
          : `CI scope: nothing here can break Windows first, so its jobs wait for main (label the PR "${WINDOWS_LABEL}" and re-run to run them)`);
      }
      skipPointerHelper = skipsPointerHelper(files, scope);
      // A change that selects every check (FULL_SCOPE) runs every file too.
      if (graph && !scope.areas.includes("everything") && !state.draft) {
        // A file renamed or removed since the list was made is not left out of anything.
        deferred = prDeferredE2e(files, graph).filter((file) => tracked.includes(file));
        if (scope.checks.includes("linux-tests")) {
          only = prAffectedTests(files, graph, tracked);
          if (only) scope = { ...scope, checks: [...new Set([...scope.checks, ...prAffectedChecks(files)])].sort() };
          if (only) console.log(`CI scope: Linux runs the ${only.length} test file(s) this change reaches and the core e2e files; main runs every file (label the PR "${FULL_CI_LABEL}" to run them all here)`);
          else console.log("CI scope: Linux runs every test file, because this change reaches what every e2e fixture or test setup loads");
        }
        if (!only && deferred.length > 0) console.log(`CI scope: ${deferred.length} slow e2e file(s) this change does not reach run on main, not here (label the PR "${FULL_CI_LABEL}" to run them): ${deferred.join(" ")}`);
      }
    } catch (error) {
      skipPointerHelper = false;
      deferred = [];
      only = null;
      console.warn(`CI scope: using all checks because the pull request diff is unavailable: ${error.message}`);
    }
  } else if (process.env.GITHUB_EVENT_NAME === "push") {
    // A push to main is scoped by its own commits; the release gate counts only
    // a run of every platform's shards as tested.
    try {
      const { before, after } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      if (![before, after].every((sha) => typeof sha === "string" && SHA.test(sha)) || /^0+$/.test(before)) {
        throw new Error("Missing or invalid push commit SHAs");
      }
      const revs = { before, after };
      const files = changedFiles(`${before}..${after}`);
      const selected = selectPushScope(files, (rev, path) => git(["show", `${revs[rev]}:${path}`]));
      const narrow = selected.runtime ? narrowMainScope(files) : { areas: ["docs or version only"], checks: ["build"] };
      if (await passedMergeQueue(after)) {
        scope = QUEUED_SCOPE;
      } else if (narrow && !(await previousCommitHasRun(before))) {
        console.warn(`CI scope: using main's checks because ${before} has no CI run of its own`);
      } else if (narrow) {
        scope = narrow;
      }
      if (scope === MAIN_SCOPE || (scope === narrow && selected.runtime)) {
        const withDeploy = { ...scope, checks: [...new Set([...scope.checks, "control-plane"])].sort() };
        try {
          const reach = deployReach(process.cwd(), trackedFiles());
          if (files.some(reach)) {
            scope = withDeploy;
          } else {
            if (scope === MAIN_SCOPE) scope = MAIN_SCOPE_NO_DEPLOY;
            console.log("CI scope: nothing here changes the control plane or the broker, so their checks and the broker deploy wait for the nightly run");
          }
        } catch (error) {
          scope = withDeploy;
          console.warn(`CI scope: running the control-plane checks and the broker deploy, because the import graph is unavailable: ${error.message}`);
        }
      }
    } catch (error) {
      console.warn(`CI scope: using main's checks because the push diff or its CI is unavailable: ${error.message}`);
    }
  }
  const outputs = ciOutputs(scope, vitestOs, { skip: deferred, only, full: lane === "full" });
  console.log(`CI scope: ${scope.areas.join(", ")} -> ${outputs.jobs.join(", ") || "static checks only"}`);
  // The gate fails a draft's run: its green would stay on the commit after the draft is marked ready, until that run's
  // gate reports, and the pull request could merge on the static checks alone.
  if (draft) outputs.draft = true;
  // Written only to skip the step: without it, the step runs.
  if (skipPointerHelper && outputs.jobs.includes("electron-smokes")) {
    outputs.skip_pointer_helper = true;
    console.log(`CI scope: the Pointer helper's Swift tests and build run on main, not here (label the PR "${FULL_CI_LABEL}" to run them)`);
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs).map(([key, value]) => `${key}=${typeof value === "boolean" ? value : JSON.stringify(value)}\n`).join(""),
  );
}
