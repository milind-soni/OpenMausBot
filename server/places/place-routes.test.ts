// Which routes of a place a bot open in place reaches: every request its panel, conversation, computer and files make
// about it, and none about the place's account or its own machine.
import { describe, expect, it } from "vitest";

import { placeOfModelsPath } from "../../shared/place-ids.ts";
import { placeCatalogOf } from "./place-catalogs.ts";
import { placedRequest, placeRoute } from "./place-routes.ts";

/** The page's requests about the bot `cloud:scout` open in place, as its panel and conversation make them. */
export const PANEL_REQUESTS: ReadonlyArray<readonly [method: string, path: string]> = [
  // The bot and its settings rows: instructions, model, voice, memory, skills, working folder, where it works, apps,
  // access, check before done, connect, hide, archive, delete.
  ["GET", "/api/bots/cloud:scout"], ["PATCH", "/api/bots/cloud:scout"], ["DELETE", "/api/bots/cloud:scout"],
  ["GET", "/api/bots/cloud:scout/overview"], ["GET", "/api/bots/cloud:scout/system-prompt"], ["GET", "/api/bots/cloud:scout/slack-management"],
  ["GET", "/api/bots/cloud:scout/soul"], ["POST", "/api/bots/cloud:scout/soul/apply"],
  ["GET", "/api/bots/cloud:scout/history"], ["POST", "/api/bots/cloud:scout/history/rollback"],
  ["POST", "/api/bots/cloud:scout/avatar/generate"], ["GET", "/api/bots/cloud:scout/tool-budget"],
  ["GET", "/api/bots/cloud:scout/command-allowlist"], ["POST", "/api/bots/cloud:scout/command-allowlist"],
  ["GET", "/api/bots/cloud:scout/bot-api"], ["POST", "/api/bots/cloud:scout/bot-api"], ["POST", "/api/bots/cloud:scout/bot-api/new-key"],
  ["POST", "/api/bots/cloud:scout/start-fresh"], ["POST", "/api/bots/cloud:scout/skill-review"], ["POST", "/api/bots/cloud:scout/skill-template"],
  ["GET", "/api/bots/cloud:scout/activity"],
  // Sharing.
  ["PUT", "/api/bots/cloud:scout/access"], ["PUT", "/api/bots/cloud:scout/reports-to"], ["POST", "/api/bots/cloud:scout/tasks/cloud:t1/share"],
  // Conversations, routines' runs land in them.
  ["POST", "/api/bots/cloud:scout/tasks"], ["POST", "/api/bots/cloud:scout/tasks/cloud:t1"], ["PATCH", "/api/bots/cloud:scout/tasks/cloud:t1"],
  ["DELETE", "/api/bots/cloud:scout/tasks/cloud:t1"], ["POST", "/api/bots/cloud:scout/tasks/cloud:t1/title"], ["GET", "/api/bots/cloud:scout/threads"],
  ["POST", "/api/bots/cloud:scout/threads/follow-model"], ["DELETE", "/api/bots/cloud:scout/prepared-tasks/cloud:t1"],
  ["POST", "/api/bots/cloud:scout/messages"], ["POST", "/api/bots/cloud:scout/interrupt"], ["POST", "/api/bots/cloud:scout/read"],
  ["GET", "/api/threads/cloud:t1/messages"], ["GET", "/api/threads/cloud:t1/goals"], ["GET", "/api/threads/cloud:t1/job"],
  // Memory.
  ["GET", "/api/bots/cloud:scout/memory"], ["GET", "/api/bots/cloud:scout/memory/capacity"], ["GET", "/api/bots/cloud:scout/memory/file"],
  ["PUT", "/api/bots/cloud:scout/memory/file"], ["GET", "/api/bots/cloud:scout/memory/journal"], ["POST", "/api/bots/cloud:scout/memory/journal/e1/revert"],
  ["POST", "/api/bots/cloud:scout/memory/tidy"], ["GET", "/api/bots/cloud:scout/memory/upkeep"], ["POST", "/api/bots/cloud:scout/memory/reviewed"],
  ["GET", "/api/bots/cloud:scout/memory/thread/cloud:t1"], ["PUT", "/api/bots/cloud:scout/memory/thread/cloud:t1"],
  // Skills.
  ["GET", "/api/bots/cloud:scout/skills"], ["PATCH", "/api/bots/cloud:scout/skills/rough-cut"], ["GET", "/api/bots/cloud:scout/skills/rough-cut"],
  ["DELETE", "/api/bots/cloud:scout/skills/rough-cut"],
  ["GET", "/api/bots/cloud:scout/skills-library"], ["DELETE", "/api/bots/cloud:scout/skills-library/rough-cut"],
  // The Library and files.
  ["GET", "/api/bots/cloud:scout/library"], ["POST", "/api/threads/cloud:t1/messages/m1/file"], ["GET", "/api/threads/cloud:t1/messages/m1/image"],
  ["GET", "/api/attachments/cloud--aa11.png"],
  // The computer: its state, a still of its screen, starting, stopping, removing, and who holds it.
  ["GET", "/api/bots/cloud:scout/computer"], ["POST", "/api/bots/cloud:scout/computer/screenshot"], ["POST", "/api/bots/cloud:scout/computer/provision"],
  ["POST", "/api/bots/cloud:scout/computer/sleep"], ["POST", "/api/bots/cloud:scout/computer/remove"], ["GET", "/api/bots/cloud:scout/computer/control"],
  ["POST", "/api/bots/cloud:scout/computer/control"], ["POST", "/api/bots/cloud:scout/computer/recovery"],
];

/** What the panel reads of the place besides the bot: the place's own answers, cut to what it draws. */
export const PANEL_CATALOGS: readonly string[] = [
  "/api/places/cloud/models", "/api/places/cloud/skills-library/rough-cut", "/api/places/cloud/connected-apps",
  "/api/places/cloud/routines", "/api/places/cloud/routines/r1", "/api/places/cloud/routines/r1/run",
];

const relayed = (method: string, path: string): boolean => {
  const placed = placedRequest(path);
  return Boolean(placed) && placeRoute(method, (placed as { path: string }).path) !== null;
};

describe("the routes of a bot open in place", () => {
  it("relays every request its panel makes about it", () => {
    for (const [method, path] of PANEL_REQUESTS) expect(relayed(method, path), `${method} ${path}`).toBe(true);
    for (const path of PANEL_CATALOGS) expect(placeCatalogOf(path) ?? placeOfModelsPath(path), path).not.toBeNull();
  });

  it("never relays the place's account, its own machine's addresses, or any route outside the bot's families", () => {
    for (const [method, path] of [
      // What only the place's own machine can open, and streams with no end.
      ["POST", "/api/bots/cloud:scout/computer/join"], ["GET", "/api/bots/cloud:scout/browser/stream"], ["GET", "/api/bots/cloud:scout/browser/live"],
      ["POST", "/api/bots/cloud:scout/browser/action"], ["POST", "/api/bots/cloud:scout/memory/open"], ["GET", "/api/threads/cloud:t1/events"],
      // A skill on every bot of the person's at the place: the other bots are not the one open here.
      ...(["GET", "POST", "PUT", "PATCH", "DELETE"] as const).map((method) => [method, "/api/bots/cloud:scout/skills/rough-cut/all-bots"] as const),
      // Not a route of the bot's at all.
      ["GET", "/api/bots/cloud:scout/secrets"], ["POST", "/api/bots/cloud:scout/move"], ["PUT", "/api/bots/cloud:scout"], ["GET", "/api/bots/cloud:scout/tasks/cloud:t1/x/y"],
    ] as const) expect(relayed(method, path), `${method} ${path}`).toBe(false);
    // Removing a skill with a scope past the bot takes it off the person's other bots at the place too.
    const skill = "/api/bots/scout/skills/rough-cut";
    for (const query of ["scope=all-bots", "scope=bot&scope=all-bots", "scope=everything"]) {
      expect(placeRoute("DELETE", skill, new URLSearchParams(query)), query).toBeNull();
    }
    expect(placeRoute("DELETE", skill, new URLSearchParams("scope=bot"))).not.toBeNull();
    expect(placeRoute("DELETE", skill)).not.toBeNull();
    // Account-level and place-wide routes carry no bot of the place's: this computer's server keeps them as its own.
    for (const path of ["/api/config", "/api/vault", "/api/vault/secrets", "/api/logins", "/api/instances", "/api/plan-usage", "/api/team/people", "/api/phones",
      "/api/auth/sessions", "/api/mcp/servers", "/api/live/session", "/api/routines", "/api/connectors/connected", "/api/skills-library", "/api/usage", "/api/license"]) {
      expect(placedRequest(path), path).toBeNull();
    }
    for (const path of ["/api/places/cloud/config", "/api/places/cloud/vault", "/api/places/cloud/instances", "/api/places/cloud/billing", "/api/places/cloud/members",
      "/api/places/cloud/phones", "/api/places/cloud/keys", "/api/places/cloud/routines/r1/logs", "/api/places/cloud/skills-library", "/api/places/cloud/skills-library/../x", "/api/places/nowhere/connected-apps"]) {
      expect(placeCatalogOf(path), path).toBeNull();
    }
  });
});
