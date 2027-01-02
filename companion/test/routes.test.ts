import { describe, expect, it } from "vitest";

import { denyReason, isBrowserControlAccess, isCloudDesktopAccess, isCompanionNotice } from "../src/routes.ts";

const ask = (method: string, path: string, authenticated = true) =>
  denyReason({ method, path, authenticated });

const allowed = (method: string, path: string) => ask(method, path) === null;

describe("credentials", () => {
  it("lets an unpaired device pair, and do nothing else", () => {
    expect(ask("POST", "/api/pair", false)).toBeNull();
    expect(ask("GET", "/api/bots", false)).toEqual({
      status: 401,
      error: "pair this device from Remote access settings on the host computer",
    });
    expect(ask("POST", "/api/files", false)?.status).toBe(401);
  });

  it("lets anyone curl liveness — it is the unauthenticated smoke test", () => {
    expect(ask("GET", "/api/health", false)).toBeNull();
    expect(ask("POST", "/api/health", false)?.status).toBe(401);
    expect(ask("GET", "/api/healthz", false)?.status).toBe(401);
  });
});

describe("what the app may do", () => {
  // Every request the phone apps make: if one fails, a phone screen is broken.
  const calls: Array<[string, string]> = [
    ["GET", "/api/health"],
    ["PUT", "/api/phones/self"],
    ["GET", "/api/phones/self/jobs"],
    ["POST", "/api/phones/self/jobs/j1/result"],
    ["PUT", "/api/push/device"],
    ["GET", "/api/push/device"],
    ["DELETE", "/api/push/device"],
    ["PUT", "/api/push/presence"],
    ["PUT", "/api/push/activity"],
    ["GET", "/api/push/activity"],
    ["DELETE", "/api/push/activity"],
    ["GET", "/api/inbox"],
    ["GET", "/api/inbox/count"],
    ["POST", "/api/inbox/read-all"],
    ["POST", "/api/inbox/line-1/read"],
    ["POST", "/api/inbox/line-1/unread"],
    ["POST", "/api/inbox/line-1/done"],
    ["GET", "/api/notifications"],
    ["POST", "/api/notifications/read-all"],
    ["POST", "/api/notifications/note-1/read"],
    ["GET", "/api/announcements"],
    ["GET", "/api/config"],
    ["GET", "/api/events"],
    ["GET", "/api/instances"],
    ["POST", "/api/instances/claude/claude-update"],
    ["POST", "/api/instances/claude.work/claude-update"],
    ["POST", "/api/instances/antigravity/install"],
    ["POST", "/api/instances/claude.work/install"],
    ["GET", "/api/team-map"],
    ["GET", "/api/companion/endpoints"],
    ["GET", "/api/bots"],
    ["POST", "/api/bots"],
    ["PATCH", "/api/bots/bot_123"],
    ["DELETE", "/api/bots/bot_123"],
    ["PUT", "/api/bots/order"],
    ["POST", "/api/sidebar-sections"],
    ["PUT", "/api/sidebar-sections/order"],
    ["POST", "/api/bots/bot_123/messages"],
    ["PATCH", "/api/bots/bot_123/cards/msg_2"],
    ["POST", "/api/bots/bot_123/respond"],
    ["POST", "/api/bots/bot_123/interrupt"],
    ["GET", "/api/bursts/burst_1"],
    ["POST", "/api/bursts/burst_1/run"],
    ["POST", "/api/bursts/burst_1/cancel"],
    ["POST", "/api/bursts/burst_1/retry"],
    ["POST", "/api/bursts/burst_1/edit"],
    ["POST", "/api/check-backs/cb_1/cancel"],
    ["POST", "/api/threads/thr_1/app-follows/f_1/stop"],
    ["GET", "/api/app-watch"],
    ["POST", "/api/app-watch"],
    ["POST", "/api/app-watch/w_1/stop"],
    ["DELETE", "/api/bots/bot_123/saved-steps/recipe_1"],
    ["POST", "/api/email-draft"],
    ["POST", "/api/draft-block"],
    ["POST", "/api/bots/bot_123/turns/turn_1/put-back-files"],
    ["DELETE", "/api/bots/bot_123/queue/queue_1"],
    ["PATCH", "/api/bots/bot_123/queue/reorder"],
    ["POST", "/api/bots/bot_123/queue/queue_1/steer"],
    ["POST", "/api/bots/bot_123/read"],
    ["POST", "/api/bots/bot_123/always-allow"],
    ["POST", "/api/bots/bot_123/messages/msg_2/edit"],
    ["GET", "/api/bots/bot_123/overview"],
    ["GET", "/api/bots/bot_123/memory/capacity"],
    ["GET", "/api/bots/bot_123/memory/upkeep"],
    ["GET", "/api/bots/bot_123/memory"],
    ["GET", "/api/bots/bot_123/memory/file"],
    ["PUT", "/api/bots/bot_123/memory/file"],
    ["GET", "/api/bots/bot_123/memory/journal"],
    ["POST", "/api/bots/bot_123/memory/journal/chg_1/revert"],
    ["GET", "/api/bots/bot_123/skills"],
    ["POST", "/api/bots/bot_123/skills"],
    ["PATCH", "/api/bots/bot_123/skills/research-notes"],
    ["DELETE", "/api/bots/bot_123/skills/research-notes"],
    ["POST", "/api/bots/bot_123/skill-template"],
    ["GET", "/api/bots/bot_123/history"],
    ["POST", "/api/bots/bot_123/history/rollback"],
    ["GET", "/api/bots/bot_123/system-prompt"],
    ["GET", "/api/bots/bot_123/slack-management"],
    ["GET", "/api/team-library/catalog"],
    ["GET", "/api/team-library/teams/seo-growth"],
    ["GET", "/api/share/library"],
    ["POST", "/api/share/import"],
    ["POST", "/api/teams/import"],
    ["GET", "/api/org-library"],
    ["POST", "/api/org-library/add"],
    ["GET", "/api/connectors/composio-users"],
    ["POST", "/api/connectors/composio-users"],
    ["POST", "/api/connectors/composio-users/refresh"],
    ["GET", "/api/connectors/composio-users/organizations"],
    ["POST", "/api/connectors/composio-users/organizations"],
    ["GET", "/api/computers/vps"],
    ["GET", "/api/images/openrouter-models"],
    ["GET", "/api/images/modelgo-models"],
    ["POST", "/api/images/test"],
    ["GET", "/api/videos/models"],
    ["POST", "/api/videos/test"],
    ["GET", "/api/bots/bot_123/bot-api"],
    ["POST", "/api/bots/bot_123/bot-api"],
    ["POST", "/api/bots/bot_123/bot-api/new-key"],
    ["PUT", "/api/bots/bot_123/skills-library"],
    ["GET", "/api/skill-burgers"],
    ["GET", "/api/skill-burgers/weekly-report"],
    ["DELETE", "/api/skill-burgers/weekly-report"],
    ["GET", "/api/bots/bot_123/command-allowlist"],
    ["POST", "/api/bots/bot_123/command-allowlist"],
    ["DELETE", "/api/bots/bot_123/command-allowlist/rule_1"],
    ["GET", "/api/bots/bot_123/activity"],
    ["GET", "/api/bots/bot_123/mcp-servers"],
    ["GET", "/api/team-memory"],
    ["POST", "/api/team-memory"],
    ["PATCH", "/api/team-memory/entry_1"],
    ["DELETE", "/api/team-memory/entry_1"],
    ["POST", "/api/bots/bot_123/active-branch"],
    ["POST", "/api/bots/bot_123/compact"],
    ["POST", "/api/bots/bot_123/setup-request"],
    ["DELETE", "/api/bots/bot_123/setup-request"],
    ["POST", "/api/bots/bot_123/tasks"],
    ["POST", "/api/bots/bot_123/tasks/th_1"],
    ["PATCH", "/api/bots/bot_123/tasks/th_1"],
    ["DELETE", "/api/bots/bot_123/tasks/th_1"],
    ["GET", "/api/bots/bot_123/threads"],
    ["GET", "/api/bots/bot_123/threads/unread"],
    ["GET", "/api/bots/bot_123/threads/th_1"],
    ["PATCH", "/api/bots/bot_123/profile"],
    ["PATCH", "/api/bots/bot_123/model"],
    ["POST", "/api/bots/bot_123/avatar/generate"],
    ["POST", "/api/bots/bot_123/computer/join"],
    ["POST", "/api/bots/bot_123/secret-cards/message_1/provide"],
    ["POST", "/api/bots/bot_123/computer/control"],
    ["POST", "/api/bots/bot_123/computer/screenshot"],
    ["POST", "/api/bots/bot_123/computer/viewer-close"],
    ["POST", "/api/bots/bot_123/local-computer/screenshot"],
    ["POST", "/api/bots/bot_123/local-computer/join"],
    ["POST", "/api/groups/room-1/messages"],
    ["POST", "/api/groups/room-1/interrupt"],
    ["DELETE", "/api/groups/room-1/queue/queue_1"],
    ["POST", "/api/groups/room-1/queue/queue_1/steer"],
    ["POST", "/api/groups/room-1/read"],
    ["POST", "/api/groups/room-1/tasks"],
    ["POST", "/api/groups/room-1/tasks/th_1"],
    ["PATCH", "/api/groups/room-1/tasks/th_1"],
    ["DELETE", "/api/groups/room-1/tasks/th_1"],
    ["GET", "/api/groups/room-1/threads/summary"],
    ["POST", "/api/groups/room-1/meetings"],
    ["POST", "/api/groups/room-1/meetings/meeting-1/beat"],
    ["POST", "/api/groups/room-1/meetings/meeting-1/hearing"],
    ["POST", "/api/groups/room-1/meetings/meeting-1/end"],
    ["GET", "/api/groups/room-1/meetings/meeting-1/open-items"],
    ["GET", "/api/threads/th_1/messages"],
    ["GET", "/api/threads/th_1/goals"],
    ["GET", "/api/threads/th_1/messages/msg_2/image"],
    ["GET", "/api/threads/th_1/messages/msg_2/tool"],
    ["GET", "/api/threads/th_1/messages/msg_2/app"],
    ["GET", "/api/threads/th_1/messages/msg_2/app/download"],
    ["POST", "/api/bots/bot_123/apps/msg_2/rpc"],
    ["POST", "/api/bots/bot_123/apps/msg_2/context"],
    ["POST", "/api/threads/th_1/messages/msg_2/file"],
    ["POST", "/api/threads/th_1/messages/msg_2/reactions"],
    ["GET", "/api/threads/th_1/export"],
    ["POST", "/api/threads/th_1/respond"],
    ["GET", "/api/search"],
    ["GET", "/api/bots/bot_123/quick-actions"],
    ["POST", "/api/attachments"],
    ["GET", "/api/attachments/avatar-123.webp"],
    ["GET", "/api/attachments/voice-note-1.mp3"],
    ["GET", "/api/attachments/voice-note-1.wav"],
    ["DELETE", "/api/attachments/3f2c9a1e-photo.jpg"],
    ["POST", "/api/files"],
    ["GET", "/api/tts/voices"],
    ["POST", "/api/tts/prepare"],
    ["POST", "/api/tts/speak"],
    ["GET", "/api/tts/voice-memo"],
    ["POST", "/api/tts/voice-memo"],
    ["POST", "/api/live/session"],
    ["POST", "/api/live/call/end"],
    ["GET", "/api/live/call"],
    ["PATCH", "/api/live/settings"],
    ["POST", "/api/live/relay"],
    ["POST", "/api/live/ring/ring_1"],
    ["GET", "/api/routines"],
    ["POST", "/api/routines"],
    ["PATCH", "/api/routines/routine_1"],
    ["DELETE", "/api/routines/routine_1"],
    ["POST", "/api/routines/routine_1/run"],
    ["POST", "/api/routine-runs/run_1/cancel"],
    ["POST", "/api/routine-runs/run_1/seen"],
    // The stopped turn's "Continue when your limit resets" makes a one-time automation, like POST /api/routines.
    ["POST", "/api/limit-resets/continue"],
    // Each engine's limit, read-only, for the phone's model chip.
    ["GET", "/api/limit-resets"],
    ["GET", "/api/connectors/catalog"],
    ["GET", "/api/connectors/connected"],
    ["GET", "/api/connectors"],
    ["POST", "/api/connectors/slack/authorize"],
    ["DELETE", "/api/connectors/slack/accounts/ca_123"],
    ["GET", "/api/bots/bot_123/connector-cards/msg_2/status"],
    ["POST", "/api/bots/bot_123/connector-cards/msg_2/authorize"],
    ["POST", "/api/bots/bot_123/connector-cards/msg_2/resume"],
    ["POST", "/api/bots/bot_123/connector-cards/msg_2/dismiss"],
    ["POST", "/api/bots/bot_123/secret-cards/msg_2/resume"],
    ["POST", "/api/bots/bot_123/secret-cards/msg_2/dismiss"],
    ["POST", "/api/bots/bot_123/secret-cards/msg_2/save"],
    ["POST", "/api/bots/bot_123/sign-in-cards/msg_3/done"],
    ["POST", "/api/bots/bot_123/sign-in-cards/msg_3/cancel"],
    ["GET", "/api/vault"],
    ["POST", "/api/vault/secrets"],
    ["PATCH", "/api/vault/secrets/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b"],
    ["DELETE", "/api/vault/secrets/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b"],
    ["GET", "/api/vault/masked"],
    ["POST", "/api/vault/masked/words"],
    ["POST", "/api/logins"],
    ["PATCH", "/api/logins/9e8d7c6b-5a49-4382-a716-f5e4d3c2b1a0"],
    ["DELETE", "/api/logins/9e8d7c6b-5a49-4382-a716-f5e4d3c2b1a0"],
    ["POST", "/api/suggested-reply"],
    ["GET", "/api/suggested-reply"],
    ["GET", "/api/bot-presets"],
    ["DELETE", "/api/bot-presets/preset_1"],
    ["GET", "/api/bot-defaults"],
    ["GET", "/api/me/away-emails"],
    ["PUT", "/api/me/away-emails"],
    ["GET", "/api/bots/bot_123/tool-budget"],
    ["GET", "/api/connectors/tools"],
    ["POST", "/api/bots/access/bulk-apply"],
    ["POST", "/api/bots/access/bulk-undo"],
    ["PUT", "/api/bots/bot_123/reports-to"],
    ["POST", "/api/bots/bot_123/skills/release-notes/all-bots"],
    ["DELETE", "/api/bots/bot_123/skills/release-notes/all-bots"],
    ["POST", "/api/bots/bot_123/skill-review"],
    ["POST", "/api/bots/bot_123/duplicate"],
    ["POST", "/api/bots/bot_123/context"],
    ["POST", "/api/bots/bot_123/tasks/th_1/forks"],
    ["POST", "/api/bots/bot_123/tasks/th_1/title"],
    ["POST", "/api/side-question"],
    ["DELETE", "/api/side-question/side_1"],
    ["POST", "/api/bots/bot_123/start-fresh"],
    ["POST", "/api/bots/bot_123/projects"],
    ["PATCH", "/api/bots/bot_123/projects/proj_1"],
    ["DELETE", "/api/bots/bot_123/projects/proj_1"],
    ["PATCH", "/api/sidebar-sections"],
    ["PATCH", "/api/groups/room-1"],
    ["PATCH", "/api/groups/room-1/setup"],
    ["POST", "/api/groups/room-1/holds"],
    ["GET", "/api/mcp/servers"],
    ["POST", "/api/mcp/servers"],
    ["PATCH", "/api/mcp/servers/warehouse"],
    ["POST", "/api/mcp/servers/warehouse/test"],
    ["POST", "/api/mcp/servers/warehouse/sign-in"],
    ["DELETE", "/api/mcp/servers/warehouse/sign-in"],
    ["GET", "/api/mcp/servers/warehouse/sign-in/0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"],
    ["POST", "/api/mcp/servers/warehouse/sign-in/0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"],
    ["GET", "/api/webhooks"],
    ["POST", "/api/webhooks"],
    ["PATCH", "/api/webhooks/wh_1"],
    ["DELETE", "/api/webhooks/wh_1"],
    ["POST", "/api/webhooks/wh_1/test"],
    ["POST", "/api/webhooks/wh_1/rotate"],
    ["GET", "/api/calendar-calls"],
    ["POST", "/api/calendar-calls"],
    ["PATCH", "/api/calendar-calls/call_1"],
    ["DELETE", "/api/calendar-calls/call_1"],
    ["GET", "/api/app-triggers"],
    ["POST", "/api/app-triggers"],
    ["GET", "/api/app-triggers/events"],
    ["PATCH", "/api/app-triggers/trg_1"],
    ["DELETE", "/api/app-triggers/trg_1"],
    ["POST", "/api/app-triggers/trg_1/test"],
    ["GET", "/api/usage"],
    ["GET", "/api/usage/insights"],
    ["PUT", "/api/usage/caps"],
    ["GET", "/api/plan-usage"],
    ["GET", "/api/decider/models"],
    ["GET", "/api/github/sign-in"],
    ["POST", "/api/github/sign-in/start"],
    ["POST", "/api/github/sign-in/cancel"],
    ["POST", "/api/github/sign-in/token"],
    ["POST", "/api/github/sign-in/sign-out"],
    ["GET", "/api/attachment-storage"],
    ["POST", "/api/attachment-storage"],
  ];

  for (const [method, path] of calls) {
    it(`allows ${method} ${path}`, () => expect(ask(method, path)).toBeNull());
  }
});

describe("what it may not", () => {
  it("opens the agent cards' buttons and nothing next to them", () => {
    for (const [method, path] of [
      ["DELETE", "/api/bursts/burst_1"],
      ["PUT", "/api/bursts/burst_1/run"],
      ["POST", "/api/bursts/burst_1/merge"],
      ["GET", "/api/check-backs/cb_1/cancel"],
      ["GET", "/api/threads/thr_1/app-follows/f_1/stop"],
      ["POST", "/api/threads/thr_1/app-follows/f_1"],
      ["PUT", "/api/app-watch"],
      ["GET", "/api/app-watch/w_1/stop"],
      ["POST", "/api/app-watch/w_1"],
      ["POST", "/api/check-backs/cb_1"],
      ["GET", "/api/bots/bot_123/saved-steps/recipe_1"],
      ["DELETE", "/api/bots/bot_123/saved-steps"],
      ["DELETE", "/api/bots/bot_123/saved-steps/a/b"],
      ["GET", "/api/email-draft"],
      ["POST", "/api/email-draft/send"],
      ["GET", "/api/draft-block"],
      ["POST", "/api/bots/bot_123/turns/turn_1/redo"],
      ["GET", "/api/bots/bot_123/turns/turn_1/put-back-files"],
      ["POST", "/api/bots/bot_123/turns/turn_1/put-back-files/x"],
    ] as const) expect(ask(method, path), `${method} ${path}`).not.toBeNull();
  });

  it("opens next-message suggestions only to their GET and POST", () => {
    expect(ask("PUT", "/api/suggested-reply")).not.toBeNull();
    expect(ask("POST", "/api/suggested-reply/x")).not.toBeNull();
  });

  it("never opens a password manager's items or a login's fill to a phone", () => {
    expect(ask("PATCH", "/api/logins/1password/items/v/i")).not.toBeNull();
    expect(ask("GET", "/api/vault/secrets/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b")).not.toBeNull();
  });

  it("never lets a phone reveal or unmask a masked word, which the server keeps for the owner's seat", () => {
    for (const [method, path] of [
      ["POST", "/api/vault/masked/custom%3A1/reveal"],
      ["POST", "/api/vault/masked/custom:1/reveal"],
      ["DELETE", "/api/vault/masked/words/custom%3A1"],
      ["GET", "/api/vault/masked/words"],
      ["PATCH", "/api/vault/masked"],
      ["POST", "/api/vault/masked"],
    ]) expect(ask(method, path), `${method} ${path}`).not.toBeNull();
  });

  it("never lets a phone disconnect or refresh a password manager, which share the logins path", () => {
    for (const [method, path] of [
      ["DELETE", "/api/logins/1password"],
      ["DELETE", "/api/logins/bitwarden"],
      ["PATCH", "/api/logins/bitwarden"],
      ["POST", "/api/logins/bitwarden/refresh"],
      ["DELETE", "/api/vault/secrets/not-a-vault-id"],
    ]) expect(ask(method, path), `${method} ${path}`).not.toBeNull();
  });

  it("does not list phones to a phone", () => {
    expect(ask("GET", "/api/phones")?.status).toBe(404);
    expect(ask("DELETE", "/api/phones/companion%3Ad1")?.status).toBe(404);
  });

  it("opens the inbox only to its own reads and marks", () => {
    for (const [method, path] of [
      ["DELETE", "/api/inbox"],
      ["GET", "/api/inbox/line-1/read"],
      ["POST", "/api/inbox/line-1/answer"],
      ["POST", "/api/inbox/%2e%2e/done"],
    ] as const) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
  });

  it("opens the notification history to reads and read marks, not to clearing it", () => {
    for (const [method, path] of [
      ["POST", "/api/notifications/clear"],
      ["DELETE", "/api/notifications"],
      ["POST", "/api/announcements"],
    ] as const) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
  });

  it("refuses host configuration, and says where it happens", () => {
    for (const [method, path] of [
      ["PATCH", "/api/config"],
      ["GET", "/api/devices"],
      ["GET", "/api/companion"],
      ["POST", "/api/local-computer/start"],
      ["GET", "/api/webhooks/wh_1/address"],
      ["GET", "/api/webhooks/wh_1"],
      ["DELETE", "/api/connectors/gmail"],
      ["POST", "/api/teams/export"],
    ] as Array<[string, string]>) {
      const denial = ask(method, path);
      expect(denial?.status, `${method} ${path}`).toBe(403);
      expect(denial?.error, `${method} ${path}`).toMatch(/on (?:your|the host) computer/);
    }
    expect(ask("GET", "/api/devices")).toEqual({
      status: 403,
      error: "Remote access settings are managed on the host computer",
    });
    expect(ask("GET", "/api/companion")).toEqual({
      status: 403,
      error: "Remote access settings are managed on the host computer",
    });
  });

  it("reaches MCP servers only to list, add, switch, test, sign in, edit, remove and sign out", () => {
    expect(ask("GET", "/api/bots/bot_123/mcp-servers", false)?.status).toBe(401);
    expect(ask("GET", "/api/mcp/servers", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/mcp-servers"],
      ["PATCH", "/api/bots/bot_123/mcp-servers"],
      ["PUT", "/api/bots/bot_123/mcp-servers"],
      ["DELETE", "/api/bots/bot_123/mcp-servers"],
      ["GET", "/api/bots/bot_123/mcp-servers/warehouse"],
      ["GET", "/api/bots/bot_123/../mcp-servers"],
      ["POST", "/api/mcp/servers/import"],
      ["PUT", "/api/mcp/servers/Warehouse"],
      ["DELETE", "/api/mcp/servers/warehouse/extra"],
      ["GET", "/api/mcp/servers/warehouse/sign-out"],
      ["POST", "/api/mcp/servers/import/sign-out/x"],
      ["DELETE", "/api/mcp/servers/Warehouse/sign-in"],
      ["POST", "/api/mcp/servers/Warehouse/test"],
      ["POST", "/api/mcp/servers/warehouse/sign-in/not-a-flow"],
      ["GET", "/api/mcp/servers/../config"],
      ["PATCH", "/api/mcp/google"],
      ["POST", "/api/mcp/google/sign-in"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
    for (const [method, path] of [["PUT", "/api/mcp/servers/warehouse"], ["DELETE", "/api/mcp/servers/warehouse"], ["POST", "/api/mcp/servers/warehouse/sign-out"]]) {
      expect(ask(method, path, false)?.status, `${method} ${path}`).toBe(401);
      expect(allowed(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it("keeps the rest of presets, folders, rooms, app triggers and usage on the computer", () => {
    for (const [method, path] of [
      ["GET", "/api/side-question"],
      ["PUT", "/api/bots/bot_123/tasks/th_1/title"],
      ["POST", "/api/bots/bot_123/tasks/th_1/forks/x"],
      ["PATCH", "/api/bots/bot_123/projects"],
      ["POST", "/api/bots/bot_123/projects/proj_1"],
      ["DELETE", "/api/bots/bot_123/projects/../tasks"],
      ["POST", "/api/groups/cross-department"],
      ["GET", "/api/groups/room-1/holds"],
      ["POST", "/api/calendar-calls/call_1/room"],
      ["GET", "/api/calendar-calls/call_1"],
      ["PUT", "/api/calendar-calls/call_1"],
      ["DELETE", "/api/calendar-calls"],
      ["POST", "/api/app-triggers/sync"],
      ["GET", "/api/app-triggers/events/gmail"],
      ["PUT", "/api/app-triggers"],
      ["GET", "/api/usage.csv"],
      ["GET", "/api/usage/traces"],
      ["GET", "/api/usage/traces/trace_1"],
      ["GET", "/api/usage/caps"],
      ["POST", "/api/usage/caps"],
      ["POST", "/api/plan-usage"],
      ["GET", "/api/plan-usage/refresh"],
      ["POST", "/api/decider/test"],
      ["POST", "/api/decider/models"],
      ["PUT", "/api/sidebar-sections"],
      ["PUT", "/api/sidebar-sections/bots"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("opens a department's settings, its brief, its room and the bot-notes choice, and nothing beside them", () => {
    for (const [method, path] of [
      ["GET", "/api/sidebar-sections/meta"],
      ["PUT", "/api/sidebar-sections/members"],
      ["PUT", "/api/sidebar-sections/defaults"],
      ["PUT", "/api/sidebar-sections/color"],
      ["PUT", "/api/sidebar-sections/coordination"],
      ["DELETE", "/api/sidebar-sections"],
      ["GET", "/api/section-context"],
      ["PUT", "/api/section-context"],
      ["PUT", "/api/team-memory/review"],
      ["POST", "/api/groups/default"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(true);
    }
    for (const [method, path] of [
      ["POST", "/api/sidebar-sections/meta"],
      ["GET", "/api/sidebar-sections/members"],
      ["PUT", "/api/sidebar-sections/meta"],
      ["PUT", "/api/sidebar-sections/colour"],
      ["DELETE", "/api/sidebar-sections/order"],
      ["DELETE", "/api/section-context"],
      ["GET", "/api/team-memory/review"],
      ["PUT", "/api/team-memory/review/extra"],
      ["GET", "/api/groups/default"],
      ["POST", "/api/groups/default/extra"],
      ["POST", "/api/groups/cross-department"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("opens a room meeting's own calls and keeps its blockers and the rest on the computer", () => {
    for (const [method, path] of [
      ["GET", "/api/groups/room-1/meetings"],
      ["DELETE", "/api/groups/room-1/meetings"],
      ["POST", "/api/groups/room-1/meetings/meeting-1/blockers"],
      ["POST", "/api/groups/room-1/meetings/meeting-1/open-items"],
      ["GET", "/api/groups/room-1/meetings/meeting-1/beat"],
      ["POST", "/api/groups/room-1/meetings/meeting-1"],
      ["POST", "/api/groups/room-1/meetings/../meetings/meeting-1/end"],
      ["POST", "/api/groups/room-1/meetings/meeting-1/end/extra"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("opens the GitHub sign-in only to its own five calls", () => {
    expect(ask("GET", "/api/github/sign-in", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/github/sign-in"],
      ["GET", "/api/github/sign-in/start"],
      ["DELETE", "/api/github/sign-in"],
      ["POST", "/api/github/sign-in/install"],
      ["POST", "/api/github/sign-in/start/x"],
      ["GET", "/api/github/sign-in/../../config"],
      ["GET", "/api/github"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("opens the attachments store's size and clear, and not the Cloud's cache clear or storage passes", () => {
    expect(ask("POST", "/api/attachment-storage", false)?.status).toBe(401);
    for (const [method, path] of [
      ["DELETE", "/api/attachment-storage"],
      ["PUT", "/api/attachment-storage"],
      ["POST", "/api/attachment-storage/all"],
      ["POST", "/api/caches/clear"],
      ["GET", "/api/caches"],
      ["POST", "/api/diagnostics/storage/measure"],
      ["GET", "/api/workspace-backup/status"],
      ["POST", "/api/workspace-backup/restore"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("still keeps a webhook's stored address, devices, SQL, dashboards, skill text, memory deletes and host settings on the computer", () => {
    for (const [method, path] of [
      ["GET", "/api/webhooks/wh_1/address"],
      ["PUT", "/api/webhooks/wh_1"],
      ["POST", "/api/webhooks/wh_1/verify"],
      ["DELETE", "/api/companion/devices/dev_1"],
      ["POST", "/api/bots/bot_123/data/run"],
      ["PATCH", "/api/local-apps/la_abcdefghijklmnop"],
      ["DELETE", "/api/local-apps/la_abcdefghijklmnop"],
      ["POST", "/api/published-apps/delete"],
      ["GET", "/api/bots/bot_123/skills/notes"],
      ["DELETE", "/api/bots/bot_123/memory/file"],
      ["PATCH", "/api/config"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads and edits a bot's memory files, and nothing that deletes, tidies or reaches another bot's", () => {
    expect(ask("GET", "/api/bots/bot_123/memory/capacity", false)?.status).toBe(401);
    expect(ask("GET", "/api/bots/bot_123/memory", false)?.status).toBe(401);
    for (const [method, path] of [
      ["DELETE", "/api/bots/bot_123/memory/file"],
      ["PUT", "/api/bots/bot_123/memory"],
      ["POST", "/api/bots/bot_123/memory/capacity"],
      ["POST", "/api/bots/bot_123/memory/tidy"],
      ["POST", "/api/bots/bot_123/memory/upkeep"],
      ["GET", "/api/bots/bot_123/memory/upkeep/extra"],
      ["POST", "/api/bots/bot_123/memory/reviewed"],
      ["GET", "/api/bots/bot_123/memory/mine"],
      ["GET", "/api/bots/bot_123/memory/thread/th_1"],
      ["DELETE", "/api/bots/bot_123/memory/journal"],
      ["POST", "/api/bots/bot_123/memory/journal/chg_1"],
      ["GET", "/api/bots/bot_123/memory/../memory/capacity"],
      ["GET", "/api/bots/bot_123/../bot_456/memory"],
      ["GET", "/api/bots/bot_123/memory/file/extra"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("switches, removes, imports and writes a bot's skills, and reaches nothing else of skills", () => {
    expect(ask("GET", "/api/bots/bot_123/skills", false)?.status).toBe(401);
    expect(ask("POST", "/api/bots/bot_123/skills", false)?.status).toBe(401);
    for (const [method, path] of [
      ["PUT", "/api/bots/bot_123/skills"],
      ["PATCH", "/api/bots/bot_123/skills"],
      ["DELETE", "/api/bots/bot_123/skills"],
      // A skill's text and files stay on the host.
      ["GET", "/api/bots/bot_123/skills/research"],
      ["PUT", "/api/bots/bot_123/skills/research"],
      ["POST", "/api/bots/bot_123/skills/import"],
      ["PATCH", "/api/bots/bot_123/skills/../skills/research"],
      ["GET", "/api/bots/bot_123/skill-template"],
      ["GET", "/api/bots/bot_123/../skills"],
      ["GET", "/api/skills"],
      ["POST", "/api/skills/library"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads a bot's settings history and undoes an instructions change, and nothing else of its profile files", () => {
    for (const [method, path] of [
      ["DELETE", "/api/bots/bot_123/history"],
      ["GET", "/api/bots/bot_123/history/rollback"],
      ["POST", "/api/bots/bot_123/history/other"],
      ["GET", "/api/bots/bot_123/soul"],
      ["POST", "/api/bots/bot_123/soul/apply-file"],
      ["POST", "/api/bots/bot_123/soul/discard-file"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads and removes what the bots added to About me, and nothing beside it", () => {
    expect(allowed("GET", "/api/profile/learned")).toBe(true);
    expect(allowed("POST", "/api/profile/learned/fact_1/remove")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/profile/learned"],
      ["DELETE", "/api/profile/learned/fact_1"],
      ["GET", "/api/profile/learned/fact_1/remove"],
      ["POST", "/api/profile/learned/../remove"],
      ["PUT", "/api/profile"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("keeps the Composio sign-in, VPS changes and image and video internals on the computer", () => {
    for (const [method, path] of [
      ["GET", "/api/connectors/composio-sign-in"],
      ["POST", "/api/connectors/composio-sign-in"],
      ["DELETE", "/api/connectors/composio-users"],
      ["POST", "/api/computers/vps"],
      ["POST", "/api/computers/vps/omb-vps-1/remove"],
      ["GET", "/api/computers/vps/omb-vps-1"],
      ["POST", "/api/bots/bot_123/slack-management"],
      ["POST", "/api/images/openrouter-models"],
      ["POST", "/api/internal/images/generate"],
      ["POST", "/api/internal/videos/generate"],
      ["POST", "/api/bot-defaults/avatar/../../config"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("keeps publishing, exporting and the other library routes on the computer", () => {
    for (const [method, path] of [
      ["POST", "/api/share/export"],
      ["POST", "/api/share/abcdef0123456789/publish"],
      ["POST", "/api/share/abcdef0123456789/library"],
      ["DELETE", "/api/share/library/reporter"],
      ["POST", "/api/team-library/github"],
      ["GET", "/api/org-library/packages/00000000-0000-0000-0000-000000000000"],
      ["POST", "/api/org-library/skills"],
      ["POST", "/api/teams/export"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads a bot's prompt preview and nothing that changes it", () => {
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/system-prompt"],
      ["GET", "/api/bots/bot_123/system-prompt/extra"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("switches the Bot API and makes a new key, and never makes the key act as the owner", () => {
    expect(ask("GET", "/api/bots/bot_123/bot-api", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/bot-api/acts-as-owner"],
      ["GET", "/api/bots/bot_123/bot-api/new-key"],
      ["DELETE", "/api/bots/bot_123/bot-api"],
      ["PATCH", "/api/bots/bot_123/bot-api"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("adds library skills to a bot, and keeps the library itself on the computer", () => {
    for (const [method, path] of [
      ["GET", "/api/bots/bot_123/skills-library"],
      ["DELETE", "/api/bots/bot_123/skills-library/notes"],
      ["GET", "/api/skills-library"],
      ["POST", "/api/skills-library"],
      ["GET", "/api/skills-library/notes"],
      ["PATCH", "/api/skills-library/notes"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("lists, reads and removes Skill Burgers, and saves, renames or edits none", () => {
    expect(ask("GET", "/api/skill-burgers", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/skill-burgers"],
      ["PATCH", "/api/skill-burgers/weekly-report"],
      ["GET", "/api/skill-burgers/weekly-report/runs"],
      ["POST", "/api/skill-burgers/weekly-report/fix"],
      ["POST", "/api/skill-burgers/weekly-report/paths"],
      ["GET", "/api/skill-burgers/weekly-report%2Fruns"],
      ["DELETE", "/api/skill-burgers/Weekly_Report"],
      ["POST", "/api/skill-burger-summary"],
      ["POST", "/api/skill-burger-draft"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads and clears a bot's signed-in sites, and nothing else of the browser's", () => {
    expect(allowed("GET", "/api/browser-sites")).toBe(true);
    expect(allowed("POST", "/api/browser-sites/sign-out")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/browser-sites"],
      ["DELETE", "/api/browser-sites"],
      ["GET", "/api/browser-sites/sign-out"],
      ["POST", "/api/browser-sites/sign-out/all"],
      ["POST", "/api/browser-engine/install"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads a bot's quick actions and nothing else under them", () => {
    expect(ask("GET", "/api/bots/bot_123/quick-actions", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/quick-actions"],
      ["PUT", "/api/bots/bot_123/quick-actions"],
      ["DELETE", "/api/bots/bot_123/quick-actions"],
      ["GET", "/api/bots/bot_123/quick-actions/0"],
      ["GET", "/api/bots/bot_123/../quick-actions"],
      ["GET", "/api/quick-actions"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("discards one uploaded file by its generated name, never a path", () => {
    expect(ask("DELETE", "/api/attachments/3f2c9a1e-photo.jpg", false)?.status).toBe(401);
    for (const path of [
      "/api/attachments",
      "/api/attachments/../config.json",
      "/api/attachments/..%2Fconfig.json",
      "/api/attachments/sub/photo.jpg",
      "/api/attachments/photo",
      "/api/attachments/.hidden",
      "/api/attachments/photo.jpg.",
    ]) {
      expect(allowed("DELETE", path), path).toBe(false);
    }
  });

  it("keeps endpoint refresh authenticated and exact-method only", () => {
    expect(ask("GET", "/api/companion/endpoints", false)?.status).toBe(401);
    expect(ask("GET", "/api/companion/endpoints")).toBeNull();
    expect(ask("POST", "/api/companion/endpoints")?.status).toBe(403);
    expect(ask("GET", "/api/companion/endpoints/extra")?.status).toBe(403);
  });

  it("describes only refused routine operations as computer-only", () => {
    for (const [method, path] of [
      ["GET", "/api/routines/routine_1"],
      ["PUT", "/api/routines/routine_1"],
      ["POST", "/api/routines/routine_1/cancel"],
    ] as Array<[string, string]>) {
      const denial = ask(method, path);
      expect(denial, `${method} ${path}`).toEqual({
        status: 403,
        error: "this routine operation is only available on your computer",
      });
    }
    expect(ask("GET", "/api/routines")).toBeNull();
    expect(ask("POST", "/api/routines/routine_1/run")).toBeNull();
  });

  it("keeps the unpaired-phone notice for the companion alone", () => {
    expect(ask("POST", "/api/live/device-revoked")?.status).toBe(404);
    expect(ask("POST", "/api/live/device-revoked", false)?.status).toBe(401);
    expect(isCompanionNotice("POST", "/api/live/device-revoked")).toBe(true);
    expect(isCompanionNotice("GET", "/api/live/device-revoked")).toBe(false);
    expect(isCompanionNotice("POST", "/api/live/device-revoked/x")).toBe(false);
    expect(isCompanionNotice("POST", "/api/live/call/end")).toBe(false);
  });

  it("denies the peer-agent endpoints exist at all", () => {
    expect(ask("GET", "/api/internal/peers")?.status).toBe(404);
    expect(ask("POST", "/api/internal/ask-bot")?.status).toBe(404);
  });

  it("does not serve the desktop UI", () => {
    expect(ask("GET", "/")?.status).toBe(404);
    expect(ask("GET", "/index.html")?.status).toBe(404);
  });

  it("opens and previews only an explicitly granted cloud viewer", () => {
    expect(allowed("POST", "/api/bots/bot_123/computer/join")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/computer/control")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/computer/screenshot")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/computer/viewer-close")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/computer")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/computer/control")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/computer/viewer-close")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/exec")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/computer/provision")).toBe(false);
  });

  it("previews a Local VM without reaching its lifecycle", () => {
    expect(allowed("POST", "/api/bots/bot_123/local-computer/screenshot")).toBe(true);
    expect(isCloudDesktopAccess("POST", "/api/bots/bot_123/local-computer/screenshot")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/local-computer/screenshot")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/local-computer")).toBe(false);
    for (const action of ["run", "stop", "remove"]) {
      expect(allowed("POST", `/api/bots/bot_123/local-computer/${action}`)).toBe(false);
    }
    expect(allowed("POST", "/api/local-computer/screenshot")).toBe(false);
  });

  it("joins a Local VM's live desktop only behind computer access", () => {
    expect(allowed("POST", "/api/bots/bot_123/local-computer/join")).toBe(true);
    expect(isCloudDesktopAccess("POST", "/api/bots/bot_123/local-computer/join")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/local-computer/join")).toBe(false);
    expect(allowed("POST", "/api/local-computer/join")).toBe(false);
  });

  it("allows only the exact encrypted credential submission verb", () => {
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/provide")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/secret-cards/message_1/provide")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/provided")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/provide/extra")).toBe(false);
  });

  it("allows a typed custom secret only through the exact save verb", () => {
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/save")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/secret-cards/message_1/save")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/save/extra")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/saved")).toBe(false);
  });

  it("allows a path only for the methods it was allowed for", () => {
    expect(allowed("GET", "/api/bots")).toBe(true);
    expect(allowed("DELETE", "/api/bots")).toBe(false);
    expect(allowed("POST", "/api/threads/th_1/messages")).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/messages/msg_2/file")).toBe(false);
    expect(allowed("POST", "/api/threads/th_1/messages/msg_2/file/extra")).toBe(false);
    expect(allowed("GET", "/api/groups/room-1")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123")).toBe(false);
    expect(allowed("PUT", "/api/bots/bot_123")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/extra")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/../other")).toBe(false);
    expect(ask("PATCH", "/api/bots/bot_123", false)?.status).toBe(401);
    expect(allowed("GET", "/api/bots/bot_123/model")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/model")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/model/extra")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/overview")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/overview/extra")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/profile/execution-policy")).toBe(false);
    expect(allowed("GET", "/api/sidebar-sections")).toBe(false);
    expect(allowed("POST", "/api/sidebar-sections/extra")).toBe(false);
    expect(allowed("PATCH", "/api/config")).toBe(false);
    expect(allowed("GET", "/api/attachments/../config.json")).toBe(false);
    expect(allowed("GET", "/api/files")).toBe(false);
    expect(allowed("POST", "/api/files/anything")).toBe(false);
    expect(allowed("GET", "/api/routine-runs/run_1/cancel")).toBe(false);
    expect(allowed("POST", "/api/routine-runs/run_1/retry")).toBe(false);
    expect(allowed("DELETE", "/api/connectors/slack")).toBe(false);
    expect(allowed("GET", "/api/connectors/connected/all")).toBe(false);
    expect(allowed("DELETE", "/api/connectors/slack/accounts/ca_123")).toBe(true);
    expect(allowed("DELETE", "/api/connectors/slack/accounts/../gmail")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/msg_2/provided")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/sign-in-cards/msg_3/resume")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/sign-in-cards/msg_3/done")).toBe(false);
    expect(allowed("PUT", "/api/groups/room-1")).toBe(false);
    expect(allowed("POST", "/api/groups/room-1/threads/summary")).toBe(false);
    expect(allowed("GET", "/api/groups/room-1/threads")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/threads")).toBe(false);
    expect(allowed("DELETE", "/api/bots/bot_123/threads/th_1")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/threads/follow-model")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/threads/follow-model")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/threads/th_1/extra")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/threads/../config")).toBe(false);
    expect(allowed("GET", "/api/limit-resets/continue")).toBe(false);
    expect(allowed("DELETE", "/api/limit-resets/continue")).toBe(false);
    expect(allowed("POST", "/api/limit-resets")).toBe(false);
    expect(allowed("POST", "/api/limit-resets/release")).toBe(false);
    expect(allowed("POST", "/api/limit-resets/after-reset")).toBe(false);
  });

  it("lets a phone add, rename, hide and remove engine accounts and servers, and look for Ollama", () => {
    for (const [method, path] of [
      ["GET", "/api/instances/hidden"],
      ["GET", "/api/instances/ollama"],
      ["POST", "/api/instances/claude-accounts"],
      ["POST", "/api/instances/chatgpt-accounts"],
      ["POST", "/api/instances/antigravity-accounts"],
      ["POST", "/api/instances/openai-compat"],
      ["POST", "/api/instances/claude-endpoint"],
      ["POST", "/api/instances/codex-endpoint"],
      ["POST", "/api/instances/claude-bedrock"],
      ["PATCH", "/api/instances/claude-0b6c/claude-endpoint"],
      ["PATCH", "/api/instances/codex-endpoint-0b6c/codex-endpoint"],
      ["PATCH", "/api/instances/claude-0b6c/claude-bedrock"],
      ["PATCH", "/api/instances/claude"],
      ["PATCH", "/api/instances/claude.work"],
      ["DELETE", "/api/instances/openai-compat-0b6c"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it("keeps the rest of engine settings on the computer", () => {
    for (const [method, path] of [
      ["GET", "/api/instances/claude/claude-update"],
      ["POST", "/api/instances/../claude-update"],
      ["POST", "/api/instances/.../claude-update"],
      ["POST", "/api/instances/%2e%2e/claude-update"],
      ["POST", "/api/instances/../install"],
      ["POST", "/api/instances/%2e%2e/install"],
      ["GET", "/api/instances/antigravity/install"],
      ["PATCH", "/api/instances/.."],
      ["DELETE", "/api/instances/."],
      ["DELETE", "/api/instances/%2e%2e"],
      ["PATCH", "/api/instances/../claude-endpoint"],
      ["PATCH", "/api/instances/a/b"],
      ["POST", "/api/instances/claude"],
      ["PUT", "/api/instances/claude"],
      ["DELETE", "/api/instances/claude/claude-endpoint"],
      ["POST", "/api/instances/claude/claude-endpoint"],
      ["PATCH", "/api/instances/claude/icon"],
      ["GET", "/api/instances/claude"],
      ["POST", "/api/instances/ollama"],
      ["POST", "/api/instances/hidden"],
      ["POST", "/api/instances/codex/refresh-models"],
      ["POST", "/api/instances/codex/check"],
      ["GET", "/api/instances/antigravity/leftover-files"],
      ["GET", "/api/cli-candidates"],
      ["POST", "/api/cli-test"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("lets a phone set provider keys and sign engines in, and nothing wider", () => {
    for (const [method, path] of [
      ["PUT", "/api/config"],
      ["POST", "/api/keys/test"],
      ["POST", "/api/instances/codex/auth/start"],
      ["POST", "/api/instances/claude.work/auth/complete"],
      ["POST", "/api/instances/codex/auth/cancel"],
      ["POST", "/api/instances/codex/auth/sign-out"],
      ["GET", "/api/instances/codex/auth/status"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(true);
    }
    for (const [method, path] of [
      ["POST", "/api/instances/../auth/start"],
      ["GET", "/api/instances/codex/auth/start"],
      ["POST", "/api/instances/codex/auth/status"],
      // Opens a terminal on the computer itself, for a person sitting at it: never from a phone.
      ["POST", "/api/instances/claude/auth/terminal"],
      ["PUT", "/api/config/extra"],
      ["PATCH", "/api/config"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
    expect(ask("PATCH", "/api/config")?.error).toBe("this setting is changed on your computer");
  });

  it("allows a rung phone's answer and nothing else under /api/live/ring", () => {
    expect(allowed("POST", "/api/live/ring/ring_abc-123")).toBe(true);
    expect(allowed("GET", "/api/live/ring/ring_1")).toBe(false);
    expect(allowed("PUT", "/api/live/ring/ring_1")).toBe(false);
    expect(allowed("DELETE", "/api/live/ring/ring_1")).toBe(false);
    expect(allowed("POST", "/api/live/ring")).toBe(false);
    expect(allowed("POST", "/api/live/ring/")).toBe(false);
    expect(allowed("POST", "/api/live/ring/ring_1/answer")).toBe(false);
    expect(allowed("POST", "/api/live/ring/../session")).toBe(false);
    expect(allowed("POST", "/api/live/rings/ring_1")).toBe(false);
  });

  it("allows only the five Live call routes, never the key", () => {
    expect(ask("POST", "/api/live/summary")?.status).toBe(404);
    expect(ask("PATCH", "/api/config")?.status).toBe(403);
    expect(allowed("PUT", "/api/live/settings")).toBe(false);
    expect(allowed("GET", "/api/live/settings")).toBe(false);
    expect(allowed("GET", "/api/live/session")).toBe(false);
    expect(allowed("POST", "/api/live/call")).toBe(false);
    expect(allowed("POST", "/api/live/call/end/extra")).toBe(false);
    expect(allowed("GET", "/api/live/relay")).toBe(false);
    expect(allowed("POST", "/api/live/relay/x")).toBe(false);
  });

  it("allows an app's document, rpc and context and nothing else of apps", () => {
    for (const [method, path] of [
      ["POST", "/api/threads/th_1/messages/msg_2/app"],
      ["GET", "/api/bots/bot_123/apps/msg_2/rpc"],
      ["GET", "/api/bots/bot_123/apps/msg_2/context"],
      ["POST", "/api/bots/bot_123/apps/msg_2"],
      ["POST", "/api/bots/bot_123/apps/msg_2/delete"],
      ["POST", "/api/bots/bot_123/apps/msg_2/rpc/extra"],
      ["POST", "/api/bots/bot_123/apps/../rpc"],
      ["GET", "/api/threads/th_1/messages/msg_2/app/../../../config"],
    ] as const) expect(allowed(method, path), `${method} ${path}`).toBe(false);
  });

  it("keeps saved apps read-only for a paired device without a personal session", () => {
    expect(ask("POST", "/api/local-apps", false)?.status).toBe(401);
    expect(allowed("POST", "/api/local-apps")).toBe(false);
    expect(allowed("GET", "/api/local-apps")).toBe(true);
    expect(allowed("GET", "/api/local-apps/la_ABCDEFGHijklmn_-/app")).toBe(true);
    expect(allowed("GET", "/api/published-apps")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/local-apps/"],
      ["POST", "/api/local-apps/la_ABCDEFGHijklmn_-"],
      ["POST", "/api/local-apps/la_ABCDEFGHijklmn_-/app"],
      ["PUT", "/api/local-apps"],
      ["GET", "/api/local-apps/la_ABCDEFGHijklmn_-"],
      ["PATCH", "/api/local-apps/la_ABCDEFGHijklmn_-"],
      ["DELETE", "/api/local-apps/la_ABCDEFGHijklmn_-"],
      ["GET", "/api/local-apps/la_short/app"],
      ["GET", "/api/local-apps/la_ABCDEFGHijklmn_-/app/../../config"],
      ["GET", "/api/published-apps/framing"],
      ["POST", "/api/published-apps/delete"],
    ] as const) expect(allowed(method, path), `${method} ${path}`).toBe(false);
  });

  it("lists pinned home-screen widgets and removes one, and pins none", () => {
    expect(allowed("GET", "/api/home-widgets")).toBe(true);
    expect(allowed("DELETE", "/api/home-widgets/hwAbC123xyz0987654")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/home-widgets"],
      ["GET", "/api/home-widgets/hwAbC123xyz0987654"],
      ["PATCH", "/api/home-widgets/hwAbC123xyz0987654"],
      ["DELETE", "/api/home-widgets"],
      ["DELETE", "/api/home-widgets/hw-short"],
      ["DELETE", "/api/home-widgets/hwAbC123/../../config"],
      ["POST", "/api/internal/home-widgets/pin"],
      ["POST", "/api/internal/home-widgets/unpin"],
    ] as const) expect(allowed(method, path), `${method} ${path}`).toBe(false);
  });

  it("reads a bot's Data and nothing that runs, changes or exports it", () => {
    expect(allowed("GET", "/api/bots/bot_123/data")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/data/page")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/data/cards/c_2/image")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/data/run"],
      ["POST", "/api/bots/bot_123/data/cancel"],
      ["POST", "/api/bots/bot_123/data/export"],
      ["PATCH", "/api/bots/bot_123/data/cards/c_2"],
      ["DELETE", "/api/bots/bot_123/data/cards/c_2"],
      ["GET", "/api/bots/bot_123/data/tables/orders/stats"],
      ["POST", "/api/bots/bot_123/data"],
      ["GET", "/api/bots/bot_123/data/page"],
      ["GET", "/api/bots/bot_123/data/cards/../../config"],
      ["GET", "/api/bots/bot_123/data/cards/c_2/image/extra"],
    ] as const) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
    expect(ask("GET", "/api/bots/bot_123/data", false)?.status).toBe(401);
  });

  it("lets a paired phone delete one bot, and nothing beside it", () => {
    expect(allowed("DELETE", "/api/bots/bot_123")).toBe(true);
    expect(allowed("DELETE", "/api/bots")).toBe(false);
    expect(allowed("DELETE", "/api/bots/bot_123/extra")).toBe(false);
    expect(allowed("DELETE", "/api/bots/../config")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123")).toBe(false);
    expect(ask("DELETE", "/api/bots/bot_123", false)?.status).toBe(401);
  });

  it("pauses and wakes bots and stops their work, and nothing beside it", () => {
    expect(allowed("GET", "/api/paused")).toBe(true);
    expect(allowed("POST", "/api/paused")).toBe(true);
    expect(allowed("POST", "/api/turns/stop")).toBe(true);
    for (const [method, path] of [
      ["PUT", "/api/paused"],
      ["DELETE", "/api/paused"],
      ["POST", "/api/paused/all"],
      ["GET", "/api/turns/stop"],
      ["POST", "/api/turns"],
      ["POST", "/api/turns/stop/bot_123"],
      ["POST", "/api/starter/awake"],
      ["POST", "/api/paused/../config"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
    expect(ask("POST", "/api/paused", false)?.status).toBe(401);
    expect(ask("POST", "/api/turns/stop", false)?.status).toBe(401);
  });

  it("lets a paired phone add and wipe the notifications it shares, and nothing beside them", () => {
    expect(allowed("POST", "/api/phones/self/notifications")).toBe(true);
    expect(allowed("DELETE", "/api/phones/self/notifications")).toBe(true);
    expect(ask("POST", "/api/phones/self/notifications", false)?.status).toBe(401);
    for (const [method, path] of [
      ["GET", "/api/phones/self/notifications"],
      ["PUT", "/api/phones/self/notifications"],
      ["POST", "/api/phones/self/notifications/n1"],
      ["POST", "/api/phones/other/notifications"],
      ["DELETE", "/api/phones/self/notifications/../../self"],
      ["DELETE", "/api/phones/companion%3Ad1"],
      ["GET", "/api/phones"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("adds and removes one saved command permission, and nothing beside it", () => {
    expect(ask("GET", "/api/bots/bot_123/command-allowlist", false)?.status).toBe(401);
    for (const [method, path] of [
      ["DELETE", "/api/bots/bot_123/command-allowlist"],
      ["POST", "/api/bots/bot_123/command-allowlist/rule_1"],
      ["PATCH", "/api/bots/bot_123/command-allowlist/rule_1"],
      ["PUT", "/api/bots/bot_123/command-allowlist"],
      ["DELETE", "/api/bots/bot_123/command-allowlist/../../config"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("keeps pairing, the Local VM and engine command paths on the Mac", () => {
    for (const [method, path] of [
      ["POST", "/api/devices/pair"],
      ["DELETE", "/api/devices/d1"],
      ["POST", "/api/companion/pairing"],
      ["POST", "/api/local-computer/setup"],
      ["POST", "/api/instances/claude/auth/terminal"],
      ["POST", "/api/cli-test"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("is not fooled by a prefix", () => {
    expect(allowed("GET", "/api/bots/bot_123/computer")).toBe(false);
    expect(allowed("GET", "/api/botsandthensome")).toBe(false);
    expect(allowed("GET", "/api/events/all")).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/messages/msg_2/image/../../../config")).toBe(false);
    expect(allowed("GET", "/api/bots%2f..%2fwebhooks")).toBe(false);
    expect(allowed("GET", "/api/groups/room-1/threads/summary/extra")).toBe(false);
    expect(allowed("GET", "/api/groups/room-1/../room-2/threads/summary")).toBe(false);
  });

  it("denies a route it has never heard of", () => {
    for (const path of [
      "/api/whatever-ships-next",
      "/api/bots/bot_123/some-new-verb",
      "/api/secrets",
    ]) {
      expect(allowed("GET", path), path).toBe(false);
      expect(allowed("POST", path), path).toBe(false);
      expect(allowed("DELETE", path), path).toBe(false);
    }
  });
});

it("opens Settings › Bots' presets, New bot defaults and away emails, and nothing beside them", () => {
  for (const [method, path] of [
    ["POST", "/api/bot-presets/preset_1"], ["DELETE", "/api/bot-presets"], ["DELETE", "/api/bot-presets/a/b"], ["DELETE", "/api/bot-presets/../config"],
    ["PUT", "/api/bot-defaults"], ["PATCH", "/api/bot-defaults"], ["POST", "/api/bot-defaults/skills/preview"], ["POST", "/api/bot-defaults/skills"],
    ["DELETE", "/api/me/away-emails"], ["POST", "/api/me/away-emails"], ["GET", "/api/me/away-emails/x"],
  ] as Array<[string, string]>) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

it("opens a bot's tool budget, app tools, bulk access copy and owner, and nothing beside them", () => {
  for (const [method, path] of [
    ["PUT", "/api/bots/bot_123/tool-budget"], ["GET", "/api/bots/bot_123/tool-budget/x"], ["POST", "/api/connectors/tools"], ["GET", "/api/connectors/tools/github"],
    ["POST", "/api/bots/access/bulk-redo"], ["GET", "/api/bots/access/bulk-apply"], ["POST", "/api/bots/access/bulk-apply/x"],
    ["GET", "/api/bots/bot_123/reports-to"], ["PUT", "/api/team/reports-to"], ["PUT", "/api/bots/bot_123/reports-to/x"],
  ] as Array<[string, string]>) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

it("opens using a skill on every bot and reviewing a conversation now, and nothing beside them", () => {
  for (const [method, path] of [
    ["GET", "/api/bots/bot_123/skills/release-notes/all-bots"], ["PUT", "/api/bots/bot_123/skills/release-notes/all-bots"], ["POST", "/api/bots/bot_123/skills/release-notes/all-bots/x"],
    ["POST", "/api/bots/bot_123/skills/Release_Notes/all-bots"], ["GET", "/api/bots/bot_123/skill-review"], ["POST", "/api/bots/bot_123/skill-review/x"],
  ] as Array<[string, string]>) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

it("opens duplicating a bot, and nothing beside it", () => {
  for (const [method, path] of [["GET", "/api/bots/bot_123/duplicate"], ["PUT", "/api/bots/bot_123/duplicate"], ["POST", "/api/bots/bot_123/duplicate/x"], ["POST", "/api/bots/duplicate"]] as Array<[string, string]>) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

describe("browser control", () => {
  it("allows the live stream and the action channel, and nothing else under browser/", () => {
    expect(allowed("GET", "/api/bots/b1/browser/live")).toBe(true);
    expect(allowed("POST", "/api/bots/b1/browser/action")).toBe(true);
    expect(allowed("POST", "/api/bots/b1/browser/live")).toBe(false);
    expect(allowed("GET", "/api/bots/b1/browser/action")).toBe(false);
    expect(allowed("POST", "/api/bots/b1/browser/restart")).toBe(false);
    expect(allowed("GET", "/api/bots/b1/browser")).toBe(false);
  });

  it("classifies exactly the browser routes as needing the browser capability", () => {
    expect(isBrowserControlAccess("GET", "/api/bots/b1/browser/live")).toBe(true);
    expect(isBrowserControlAccess("POST", "/api/bots/b1/browser/action")).toBe(true);
    expect(isBrowserControlAccess("GET", "/api/groups/room-1/browser-previews")).toBe(true);
    expect(isBrowserControlAccess("GET", "/api/groups/room-1/browser-previews/th_1/b1")).toBe(true);
    expect(isBrowserControlAccess("POST", "/api/groups/room-1/browser-previews")).toBe(false);
    expect(isBrowserControlAccess("GET", "/api/bots/b1/messages")).toBe(false);
    expect(isBrowserControlAccess("POST", "/api/bots/b1/computer/join")).toBe(false);
    expect(isCloudDesktopAccess("GET", "/api/bots/b1/browser/live")).toBe(false);
  });

  it("anchors the bot id so a traversal cannot reach another route", () => {
    expect(allowed("GET", "/api/bots/b1/browser/live/../../config")).toBe(false);
    expect(allowed("GET", "/api/bots/b1/browser/live?x=1")).toBe(false);
    expect(isBrowserControlAccess("GET", "/api/bots/b1/browser/live/extra")).toBe(false);
  });
});

it("opens a room's delete, order, fork and browser stills, and nothing beside them", () => {
  for (const [method, path] of [
    ["DELETE", "/api/groups/room-1"],
    ["PUT", "/api/groups/order"],
    ["POST", "/api/groups/room-1/tasks/th_1/forks"],
    ["GET", "/api/groups/room-1/browser-previews"],
    ["GET", "/api/groups/room-1/browser-previews/th_1/b1"],
  ] as Array<[string, string]>) {
    expect(ask(method, path, false)?.status, `${method} ${path}`).toBe(401);
    expect(allowed(method, path), `${method} ${path}`).toBe(true);
  }
  for (const [method, path] of [
    ["DELETE", "/api/groups/order"],
    ["POST", "/api/groups/order"],
    ["PUT", "/api/groups/room-1/order"],
    ["DELETE", "/api/groups/room-1/tasks"],
    ["POST", "/api/groups/room-1/tasks/th_1/forks/x"],
    ["GET", "/api/groups/room-1/browser-previews/th_1"],
    ["GET", "/api/groups/room-1/browser-previews/th_1/b1/x"],
    ["POST", "/api/groups/room-1/browser-previews/th_1/b1"],
    ["GET", "/api/groups/room-1/browser-previews/../../config"],
  ] as Array<[string, string]>) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

it("limits paired speech to direct posts and the room audience and send routes", () => {
  for (const [method, path] of [["POST", "/api/bots/a/point-destination"], ["POST", "/api/bots/a/speech"], ["GET", "/api/groups/r/speech"], ["POST", "/api/groups/r/speech"]]) {
    expect(ask(method, path, false)?.status).toBe(401);
    expect(allowed(method, path)).toBe(true);
    expect(allowed(method, path + "/extra")).toBe(false);
  }
  expect(allowed("GET", "/api/bots/a/point-destination")).toBe(false);
  expect(allowed("GET", "/api/bots/a/speech")).toBe(false);
  expect(allowed("DELETE", "/api/groups/r/speech")).toBe(false);
});

it("opens trigger recipes and the owner's automation folders, and nothing beside them", () => {
  for (const path of ["/api/trigger-recipes", "/api/automation-folders"]) {
    expect(ask("GET", path, false)?.status).toBe(401);
    expect(allowed("GET", path)).toBe(true);
    expect(allowed("POST", path)).toBe(true);
    expect(allowed("DELETE", path)).toBe(false);
    expect(allowed("PATCH", path)).toBe(false);
    expect(allowed("GET", `${path}/x`)).toBe(false);
  }
});

it("opens an Only you page through a one-time link, and nothing else of the page routes", () => {
  const page = "/api/published-pages/abcdefghij0123456789";
  expect(ask("POST", `${page}/open`, false)?.status).toBe(401);
  expect(allowed("POST", `${page}/open`)).toBe(true);
  for (const [method, path] of [["GET", `${page}/open`], ["POST", `${page}/unpublish`], ["GET", `${page}/`], ["POST", "/api/published-pages/short/open"], ["POST", `${page}/open/extra`], ["POST", `${page}/../open`]]) {
    expect(allowed(method, path)).toBe(false);
  }
});

it("sets up the built-in app connections with a password, but never reuses a saved one at a new address", () => {
  for (const [method, path] of [
    ["GET", "/api/email"],
    ["POST", "/api/email/accounts"],
    ["DELETE", "/api/email/accounts/me%40example.com"],
    ["POST", "/api/email/accounts/me%40example.com/test"],
    ["GET", "/api/icloud-calendar"],
    ["POST", "/api/icloud-calendar"],
    ["DELETE", "/api/icloud-calendar"],
    ["GET", "/api/telegram"],
    ["POST", "/api/telegram"],
    ["DELETE", "/api/telegram"],
    ["GET", "/api/mcp/google"],
    ["PUT", "/api/mcp/google"],
    ["DELETE", "/api/mcp/google"],
    ["POST", "/api/mcp/google/check"],
    ["GET", "/api/x/status"],
    ["GET", "/api/postiz"],
    ["DELETE", "/api/postiz"],
    ["POST", "/api/postiz/check"],
  ]) {
    expect(ask(method, path, false)?.status, `${method} ${path}`).toBe(401);
    expect(allowed(method, path), `${method} ${path}`).toBe(true);
  }
  for (const [method, path] of [
    ["POST", "/api/email/accounts/me%40example.com/outgoing"],
    ["GET", "/api/email/accounts"],
    ["POST", "/api/email/accounts/me%40example.com"],
    ["PUT", "/api/icloud-calendar"],
    ["PUT", "/api/telegram"],
    ["POST", "/api/postiz/key-check"],
    ["POST", "/api/postiz/sign-in"],
    ["PUT", "/api/postiz"],
    ["POST", "/api/x/status"],
    ["GET", "/api/telegram/../config"],
  ]) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

it("starts, sleeps, resets and recovers a bot's cloud or VPS computer, but never a Local VM's lifecycle", () => {
  for (const action of ["provision", "sleep", "remove", "recovery"]) {
    expect(ask("POST", `/api/bots/bot_123/computer/${action}`, false)?.status).toBe(401);
    expect(allowed("POST", `/api/bots/bot_123/computer/${action}`)).toBe(true);
    expect(allowed("GET", `/api/bots/bot_123/computer/${action}`)).toBe(false);
  }
  for (const [method, path] of [["POST", "/api/bots/bot_123/local-computer/remove"], ["POST", "/api/bots/bot_123/local-computer/start"], ["POST", "/api/local-computer/start"], ["POST", "/api/bots/bot_123/computer/remove/x"]]) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});

it("opens or takes back a set-aside cloud computer and manages remote teammates", () => {
  for (const [method, path] of [
    ["POST", "/api/computers/boxes/box_1/open"],
    ["POST", "/api/computers/boxes/box_1/take-back"],
    ["GET", "/api/remote-teammates"],
    ["POST", "/api/remote-teammates"],
    ["POST", "/api/remote-teammates/0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a/check"],
    ["DELETE", "/api/remote-teammates/0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"],
  ]) {
    expect(ask(method, path, false)?.status, `${method} ${path}`).toBe(401);
    expect(allowed(method, path), `${method} ${path}`).toBe(true);
  }
  for (const [method, path] of [["GET", "/api/computers/boxes/box_1/open"], ["DELETE", "/api/computers/boxes/box_1"], ["PUT", "/api/remote-teammates"], ["DELETE", "/api/remote-teammates/not-a-uuid"], ["GET", "/api/remote-teammates/0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"]]) {
    expect(allowed(method, path), `${method} ${path}`).toBe(false);
  }
});
