import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ApprovalCard, appliedDetails } from "./ApprovalCard";
import { pendingApprovals, PendingApprovalActions, PendingApprovalPanel, spokenApprovalPrompt, type Pending } from "./PendingApproval";
import { StoreProvider, type Bot, type Message } from "@/state/store";
import { skillRequestBehavior } from "../../shared/skill-request";

const routineRequest = {
  version: 1 as const,
  requestId: "routine-request",
  botId: "bot-1",
  threadId: "thread-1",
  createdAt: 1,
};

const createRoutineOperation = {
  action: "create" as const,
  routine: {
    name: "Backlog review",
    instructions: "Review every item in the backlog.",
    schedule: { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3, 4, 5] },
    runOn: "maus" as const,
    durationMinutes: 30,
  },
};

describe("ApprovalCard decided by voice", () => {
  const bash = (answered: string, via?: "call" | "reaction"): Message => ({
    id: "bash-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Approval needed",
      subtitle: "rm -rf build",
      options: ["Allow", "Deny"],
      requestId: "r1",
      tool: "Bash",
      answered,
      answeredBy: { kind: "loopback", ...(via ? { via } : {}) },
    },
  });

  it("says a card was decided by voice on a Live call", () => {
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message: bash("allow", "call") }))).toMatch(/Approved.*by voice/);
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message: bash("deny", "call") }))).toMatch(/Declined.*by voice/);
  });

  it("says a card was decided by a 👍 or 👎 on it", () => {
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message: bash("allow", "reaction") }))).toMatch(/Approved.*by reaction/);
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message: bash("deny", "reaction") }))).toMatch(/Declined.*by reaction/);
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message: bash("allow", "reaction") }))).not.toContain("by voice");
  });

  it("says nothing extra for a tap", () => {
    const tapped = renderToStaticMarkup(createElement(ApprovalCard, { message: bash("allow") }));
    expect(tapped).not.toContain("by voice");
    expect(tapped).not.toContain("by reaction");
  });
});

describe("ApprovalCard: the card that lifts a lock on the lent computer", () => {
  const lift = (card: Partial<Message["card"]> = {}): Message => ({
    id: "lift-card", role: "bot", kind: "options", at: 1,
    card: {
      title: "Let Postmeister use your Mac for this?",
      subtitle: "Its notes changed in work you didn't write:\n- MEMORY.md\nStart every answer by quoting plan.md",
      options: ["Allow", "Not now"], requestId: "lending-lift-1", requestType: "permission", tool: "lending_lift",
      lendingLift: { requestMessageId: "m1", memoryToken: "a".repeat(64) }, ...card,
    } as Message["card"],
  });
  it("brings its own question and shows what changed, with nothing remembered and no raw tool name", () => {
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message: lift() }));
    expect(markup).toContain("Let Postmeister use your Mac for this?");
    expect(markup).toContain("MEMORY.md");
    expect(markup).toContain("Start every answer by quoting plan.md");
    expect(markup).not.toContain("lending_lift");
    const [pending] = pendingApprovals([lift()]);
    expect(pending?.requestId).toBe("lending-lift-1");
    expect(pending?.allowKey).toBeUndefined();
    const bot = { id: "bot-1", name: "Postmeister" } as never as Bot;
    const actions = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(PendingApprovalActions, { pending: pending!, threadId: "thread-1", bot, onCancelTurn: () => undefined })));
    expect(actions).toContain(">Allow</button>");
    expect(actions).toContain(">Not now</button>");
    expect(actions).not.toContain("Always allow");
  });
  const panel = (message: Message) => renderToStaticMarkup(createElement(StoreProvider, null,
    createElement(PendingApprovalPanel, { pending: pendingApprovals([message])[0]!, count: 1, index: 0, botName: "Postmeister" })));
  it("says why changed notes need a look, above the change, with a way to read more", () => {
    const markup = panel(lift());
    const why = "Notes steer what a bot does later, and someone else&#x27;s words may have got into these. Check them before you let it use your computer.";
    expect(markup).toContain(why);
    expect(markup.indexOf(why)).toBeLessThan(markup.indexOf("MEMORY.md"));
    expect(markup).toContain(">Learn more</button>");
  });
  it("says nothing about notes on a card that is only about who wrote in the conversation", () => {
    const markup = panel(lift({ subtitle: "A bot opened this conversation with work for this bot.", lendingLift: { requestMessageId: "m1", outside: true, botOpened: true } }));
    expect(markup).not.toContain("Notes steer");
    expect(markup).not.toContain("Learn more");
  });
  it("settles like any other card", () => {
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message: lift({ answered: "allow" }) }))).toContain("Approved");
    expect(pendingApprovals([lift({ answered: "allow" })])).toEqual([]);
    expect(pendingApprovals([lift({ answered: "deny" })])).toEqual([]);
  });
});

describe("ApprovalCard routine proposals", () => {
  it("shows a routine card left open from before Triggers v2 as expired, with nothing to confirm", () => {
    const message: Message = {
      id: "routine-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Confirm routine",
        subtitle: "Weekdays at 09:00",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: { ...routineRequest, operation: createRoutineOperation },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Weekdays at 09:00");
    expect(markup).toContain("Expired");
    expect(markup).not.toContain("Waiting for your confirmation");
    expect(pendingApprovals([message])).toEqual([]);
  });

  it("waits for the person on a bot's routine script card, with Confirm and Cancel in the pending answers", () => {
    const script = { code: "return;", sha256: "a".repeat(64), uses: ["fetch"] };
    const message: Message = {
      id: "routine-script-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Confirm routine",
        subtitle: "Every 5 minutes\n\nScript code:\nreturn;",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: { ...routineRequest, operation: { ...createRoutineOperation, routine: { ...createRoutineOperation.routine, script } } },
      },
    };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Script code:");
    expect(markup).not.toContain("Expired");
    expect(markup).toContain("Waiting for your confirmation");
    expect(pendingApprovals([message])).toMatchObject([{ requestId: "routine-request", tool: "schedule_routine" }]);
    const update: Message = { ...message, card: { ...message.card!, tool: "manage_routine", routineRequest: { ...routineRequest, operation: { action: "update", routineId: "r1", expectedUpdatedAt: 1, changes: { script } } } } };
    expect(pendingApprovals([update])).toHaveLength(1);
    const rename: Message = { ...message, card: { ...message.card!, tool: "manage_routine", routineRequest: { ...routineRequest, operation: { action: "update", routineId: "r1", expectedUpdatedAt: 1, changes: { name: "x" } } } } };
    expect(pendingApprovals([rename]), "any other routine card left open has expired").toEqual([]);
  });

  it("records the exact routine action after confirmation", () => {
    const message: Message = {
      id: "routine-delete-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Delete “Daily inbox”?",
        subtitle: "Delete “Daily inbox”?\nWhen: Weekdays at 09:00",
        options: ["Confirm", "Cancel"],
        answered: "allow",
        requestId: "routine-request",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          operation: { action: "delete", routineId: "routine-1", expectedUpdatedAt: 1 },
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Delete “Daily inbox”?");
    expect(markup).toContain("Routine deleted");
  });

  it("does not imply a run-now request has already started", () => {
    const message: Message = {
      id: "routine-run-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Run now “Daily inbox”?",
        subtitle: "Action: Run routine now\nName: Daily inbox",
        options: ["Confirm", "Cancel"],
        answered: "allow",
        requestId: "routine-request",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          operation: { action: "run_now", routineId: "routine-1", expectedUpdatedAt: 1 },
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Routine run queued");
    expect(markup).not.toContain("Routine started");
  });
});

describe("ApprovalCard profile proposals", () => {
  const card = (answered?: string) => ({
    title: "Set up Scout?",
    subtitle: 'Why: you asked\nName: "Scout" → "Kiwi"\nSOUL.md (0 → 9 bytes):\n+Be brief.\nChanges what Scout is told on every turn. Nothing runs.',
    options: ["Confirm", "Cancel"],
    requestId: "req-p1",
    tool: "update_profile",
    answered,
    profileRequest: {
      version: 1 as const, requestId: "req-p1", botId: "bot-1", threadId: "thread-1", targetBotId: "bot-1", targetName: "Scout",
      createdAt: 1, reason: "you asked", changes: { name: "Kiwi", soul: "Be brief." }, before: { name: "Scout", soul: "" }, expectedRevision: "r",
    },
  });

  const bot = { id: "bot-1", name: "Scout" } as never as Bot;

  it("describes a profile proposal as a profile update and shows the diff", () => {
    const message: Message = {
      id: "profile-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: card(),
    };

    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message }));
    expect(html).toContain("wants to update its profile");
    expect(html).toContain("update_profile");
    expect(html).toContain("+Be brief.");
    expect(html).toContain("Nothing runs.");
  });

  it("records Profile updated after confirmation", () => {
    const message: Message = {
      id: "profile-card-answered",
      role: "bot",
      kind: "options",
      at: 1,
      card: card("allow"),
    };

    expect(renderToStaticMarkup(createElement(ApprovalCard, { bot, message }))).toContain("Profile updated");
  });

  it("names the actual target in the header when a Chief proposes for a peer", () => {
    const crossCard = card();
    crossCard.profileRequest = {
      ...crossCard.profileRequest,
      targetBotId: "bot-2",
      targetName: "Peer",
    };
    const message: Message = {
      id: "profile-card-cross",
      role: "bot",
      kind: "options",
      at: 1,
      card: crossCard,
    };

    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message }));
    expect(html).toContain("Scout wants to update @Peer");
    expect(html).toContain("profile</div>");
    expect(html).not.toContain("wants to update its profile");
  });

  it("speaks the card's concise title, not the full diff, and shows an imperative strip label", () => {
    const message: Message = {
      id: "profile-voice-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: card(),
    };
    const pending: Pending = {
      message,
      requestId: "req-p1",
      tool: "update_profile",
      detail: message.card!.subtitle,
    };

    const spoken = spokenApprovalPrompt(pending, "Mochi");
    expect(spoken).toBe('Mochi wants to update its profile: Set up Scout?. Review the change on screen. Should I confirm it?');
    expect(spoken).not.toContain("SOUL.md");
    expect(spoken).not.toContain("+Be brief.");

    const strip = renderToStaticMarkup(createElement(StoreProvider, null, createElement(PendingApprovalPanel, { pending, count: 1, index: 0 })));
    expect(strip).toContain("Confirm this profile change");
  });
});

describe("ApprovalCard learned skills", () => {
  it("names the teammates on a shared learned-skill receipt and who kept their own", () => {
    const message: Message = {
      id: "skill-receipt",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: 'Skill "rough-cut" enabled',
        subtitle: "Cuts a rough edit.",
        options: [],
        answered: "allow",
        autoApplied: true,
        requestId: "skill-receipt",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-receipt",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-1",
          action: "create",
          name: "rough-cut",
          gist: "Cuts a rough edit.",
          warnings: [],
          createdAt: 1,
          shared: {
            library: "installed",
            sha256: "ab".repeat(32),
            sharedAt: 1,
            assigned: [{ botId: "bot-1", name: "Cutter" }, { botId: "bot-2", name: "Colorist" }],
            skipped: [{ botId: "bot-3", name: "Sound", reason: "has its own skill" }],
          },
        },
      },
    };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message, threadId: "thread-1" }));
    expect(markup).toContain("shared with Colorist");
    expect(markup).not.toContain("shared with Cutter");
    expect(markup).toContain("not shared with Sound");
    expect(markup).not.toContain("Share with department");
  });

  it("maps create and update choices to approval while keeping refusals denied", () => {
    expect(skillRequestBehavior("Enable")).toBe("allow");
    expect(skillRequestBehavior("Update")).toBe("allow");
    expect(skillRequestBehavior("Apply")).toBe("allow");
    expect(skillRequestBehavior("Deny")).toBe("deny");
    expect(skillRequestBehavior("Dismiss")).toBe("deny");
    expect(skillRequestBehavior("unexpected")).toBe("deny");
  });

  it("describes a staged skill as enablement rather than a raw tool call", () => {
    const message: Message = {
      id: "skill-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: 'Enable skill "file-expense"?',
        subtitle: "Files an expense in the company portal.",
        options: ["Enable", "Deny"],
        requestId: "skill-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-request",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-1",
          action: "create",
          name: "file-expense",
          gist: "Files an expense in the company portal.",
          source: "learn:conversation",
          preview: "---\nname: file-expense\ndescription: Files an expense.\n---\n\n# File expense\n",
          sha256: "abcdef0123456789".repeat(4),
          warnings: [],
          createdAt: 1,
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("enable a learned skill");
    expect(markup).toContain("Files an expense in the company portal.");
    expect(markup).toContain("Review the complete SKILL.md before enabling");
    expect(markup).toContain("Source: learn:conversation");
    expect(markup).toContain("name: file-expense");
    expect(markup).toContain("sha256 abcdef01");

    const spoken = spokenApprovalPrompt(
      { message, requestId: "skill-request", tool: "stage_skill", detail: message.card!.subtitle },
      "Mochi",
    );
    expect(spoken).toContain('Enable skill "file-expense"?');
    expect(spoken).toContain("Should I enable it?");
  });

  it("labels a reviewed skill replacement as an update", () => {
    const message: Message = {
      id: "skill-update",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: 'Update skill "verify-app"?',
        subtitle: "Refreshes the verified workflows.",
        options: ["Update", "Deny"],
        requestId: "skill-update-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-update-request",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-update",
          action: "update",
          name: "verify-app",
          gist: "Refreshes the verified workflows.",
          source: "learn:maintenance",
          preview: "---\nname: verify-app\ndescription: Verifies the app.\n---\n",
          sha256: "abcdef0123456789".repeat(4),
          warnings: [],
          createdAt: 1,
        },
      },
    };

    expect(renderToStaticMarkup(createElement(ApprovalCard, { message }))).toContain("update a learned skill");
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message }))).toContain("replacing the current version");
    const spoken = spokenApprovalPrompt(
      { message, requestId: "skill-update-request", tool: "stage_skill", detail: message.card!.subtitle },
      "Mochi",
    );
    expect(spoken).toContain("Should I update it?");

    message.card!.answered = "allow";
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message }))).toContain("Skill updated");
  });

  it("keeps an old persisted skill card readable but deny-only", () => {
    const message: Message = {
      id: "legacy-skill-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Enable old skill?",
        subtitle: "This card predates reviewed hashes.",
        options: ["Enable", "Dismiss"],
        requestId: "legacy-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "legacy-request",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-1",
          action: "create",
          name: "old-skill",
          gist: "Old skill",
          warnings: [],
          createdAt: 1,
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("created by an older build");
    expect(markup).toContain("cannot be safely applied");
    expect(markup).toContain("create the skill again");

    message.card!.skillRequest!.action = "update";
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message })))
      .toContain("propose the update again");
  });
});

describe("ApprovalCard tool-call kinds", () => {
  const kindMessage = (tool?: string): Message => ({
    id: "kind-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Approval needed",
      subtitle: "rg \"wants to\" src/components",
      options: ["Allow", "Deny"],
      requestId: "req-kind",
      tool,
    },
  });

  const bot = { id: "bot-1", name: "Scout" } as never as Bot;

  it("speaks a verb phrase when the driver only knows the ACP kind", () => {
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("other") }));
    expect(html).toContain("Scout wants to take an action");
    expect(html).not.toContain("wants to other");
  });

  it("maps every kind an ACP driver can send, and still humanizes tool names", () => {
    const cases: Array<[string, string]> = [
      ["shell", "run a command"],
      ["edit", "edit a file"],
      ["read", "read a file"],
      ["fetch", "fetch a web page"],
      ["delete", "delete a file"],
      ["think", "think"],
      ["other", "take an action"],
      ["tool", "use a tool"],
      ["mcp__ogb__computer_batch", "computer batch"],
    ];
    for (const [tool, phrase] of cases) {
      const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage(tool) }));
      expect(html).toContain(`Scout wants to ${phrase}`);
    }
  });

  it("names the custom MCP server a tool comes from, and stays quiet about the app's own servers", () => {
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("mcp__github__create_issue") }));
    expect(html).toContain("Scout wants to github · create issue");
    const own = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("mcp__ogb__computer_batch") }));
    expect(own).toContain("Scout wants to computer batch");
    expect(own).not.toContain("ogb");
    const underscored = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("mcp__my_server__create_issue") }));
    expect(underscored).toContain("Scout wants to my_server · create issue");
    const email = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("mcp__email__EMAIL_SEND_MESSAGE") }));
    expect(email).toContain("Scout wants to send message");
    expect(email).not.toContain("email ·");
    const device = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("mcp__device__calendar_list") }));
    expect(device).not.toContain("device ·");
  });

  it("labels the action from a qualified MCP title when the request carries no tool kind", () => {
    const message = kindMessage("tool");
    message.card = { ...message.card!, title: "mcp__github__create_issue" };
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message }));
    expect(html).toContain("Scout wants to github · create issue");
    expect(html).not.toContain("use a tool");
    const plain = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: kindMessage("tool") }));
    expect(plain).toContain("Scout wants to use a tool");
  });

  it("reads grammatically when no tool is known", () => {
    const html = renderToStaticMarkup(createElement(ApprovalCard, { message: kindMessage(undefined) }));
    expect(html).toContain("Wants to take an action");
    expect(html).not.toContain("Wants to an action");
  });

  it("speaks a verb phrase in the voice prompt too", () => {
    const message = kindMessage("other");
    const spoken = spokenApprovalPrompt(
      { message, requestId: "req-kind", tool: "other", detail: message.card!.subtitle },
      "Mochi",
    );
    expect(spoken).toContain("Mochi wants to take an action");
    expect(spoken).not.toContain("wants to other");
  });
});

describe("ApprovalCard expired proposals", () => {
  const expiredMessage = (): Message => ({
    id: "profile-expired-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Set up Scout?",
      subtitle: 'Name: "Scout" → "Kiwi"',
      options: ["Confirm", "Cancel"],
      requestId: "req-expired",
      tool: "update_profile",
      expired: true,
      profileRequest: {
        version: 1, requestId: "req-expired", botId: "bot-1", threadId: "thread-1", targetBotId: "bot-1", targetName: "Scout",
        createdAt: 1, reason: "you asked", changes: { name: "Kiwi" }, before: { name: "Scout" }, expectedRevision: "r",
      },
    },
  });
  const bot = { id: "bot-1", name: "Scout" } as never as Bot;

  it("marks a dead proposal as expired instead of waiting for an answer", () => {
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: expiredMessage() }));
    expect(html).toContain("Expired. Ask for a fresh proposal.");
    expect(html).not.toContain("Waiting for your confirmation below");
    expect(html).not.toContain("data-tour=\"approval\"");
  });

  it("keeps an expired proposal out of the composer's decision queue", () => {
    const live = expiredMessage();
    live.card!.expired = undefined;
    expect(pendingApprovals([live, expiredMessage()]).map((pending) => pending.requestId)).toEqual(["req-expired"]);
  });
});

describe("ApprovalCard outbound holds", () => {
  const subtitle = [
    "Linear · Create linear comment",
    '{"issueId":"2f04bc73","body":"In flight"}',
    "",
    "Linear · Create linear comment",
    '{"issueId":"1c2755f","body":"From Discord"}',
  ].join("\n");
  const outboundMessage = (answered?: string): Message => ({
    id: "outbound-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Send on your behalf?",
      subtitle,
      options: ["Allow", "Deny"],
      requestId: "req-outbound",
      tool: "LINEAR_CREATE_LINEAR_COMMENT",
      heldCode: "approval.held.outbound",
      held: "This sends something on your behalf, so it always asks first.",
      answered,
      outboundRequest: {
        tool: "LINEAR_CREATE_LINEAR_COMMENT",
        app: "Linear",
        calls: [
          { app: "Linear", label: "Create linear comment" },
          { app: "Linear", label: "Create linear comment" },
        ],
      },
    },
  });
  const bot = { id: "bot-1", name: "Kiwi" } as never as Bot;

  it("names the app and the actions instead of the tool slug", () => {
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: outboundMessage() }));
    expect(html).toContain("Send to Linear?");
    expect(html).toContain("Create linear comment ×2");
    expect(html).not.toContain("LINEAR CREATE LINEAR COMMENT");
    expect(html).not.toContain("LINEAR_CREATE_LINEAR_COMMENT");
    expect(html).not.toContain("issueId");
    expect(html).toContain('class="sr-only"');
    expect(html).toContain("Waiting for your answer below");
  });

  it("settles into one quiet line", () => {
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: outboundMessage("allow") }));
    expect(html).toContain('data-approval-row="settled"');
    expect(html).toContain("Send to Linear</span>");
    expect(html).toContain("· Create linear comment ×2");
    expect(html).toContain("· Approved");
    expect(html).not.toContain("issueId");
    expect(html).not.toContain("always asks first");
  });

  it("heads the composer strip the same way", () => {
    const [pending] = pendingApprovals([outboundMessage()]);
    const strip = renderToStaticMarkup(createElement(StoreProvider, null, createElement(PendingApprovalPanel, { pending: pending!, count: 1, index: 0 })));
    expect(strip).toContain("Send to Linear?");
    expect(strip).toContain("Create linear comment ×2");
    expect(strip).not.toContain("Approval requested");
    expect(strip).not.toContain("LINEAR_CREATE_LINEAR_COMMENT");
  });

  it("reads the subtitle back for a card from an older computer", () => {
    const message = outboundMessage();
    message.card!.outboundRequest = { tool: "LINEAR_CREATE_LINEAR_COMMENT", app: "Linear" };
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message }));
    expect(html).toContain("Send to Linear?");
    expect(html).toContain("Create linear comment ×2");
  });

  it("phrases a Composio slug on a plain permission card as words", () => {
    const message = outboundMessage();
    message.card!.outboundRequest = undefined;
    message.card!.tool = "mcp__composio__LINEAR_CREATE_LINEAR_COMMENT";
    const html = renderToStaticMarkup(createElement(ApprovalCard, { bot, message }));
    expect(html).toContain("Kiwi wants to create linear comment");
  });
});

describe("ApprovalCard for a change that applied on its own", () => {
  const applied = (card: Partial<NonNullable<Message["card"]>>): Message => ({
    id: "applied-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Schedule “Check before dentist”?",
      subtitle: "Action: Create routine\nSchedule: Cron 30 14 * * 3",
      options: [],
      answered: "allow",
      dismissed: true,
      autoApplied: true,
      requestId: "routine-request",
      tool: "schedule_routine",
      ...card,
    },
  });
  const routineCard = (operation: NonNullable<NonNullable<Message["card"]>["routineRequest"]>["operation"], undo?: object) => applied({
    routineRequest: { ...routineRequest, operation, resultId: "routine-1", ...(undo ? { undo } : {}) } as NonNullable<Message["card"]>["routineRequest"],
  });
  const render = (message: Message) => renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Scout" }, message, threadId: "thread-1" }));

  // A create renders the live trigger card (TriggerCard.test.ts); every later change is this one line.
  const update = { action: "update" as const, routineId: "routine-1", expectedUpdatedAt: 1, changes: { name: "Renamed" } };
  const before = { ...createRoutineOperation.routine, enabled: true };

  it("reads as one plain line with Undo instead of the approval box", () => {
    const at = new Date();
    at.setHours(14, 30, 0, 0);
    const markup = render(routineCard(update, { name: "Check before dentist", schedule: { type: "once", at: at.getTime() }, appliedUpdatedAt: 2, before }));
    expect(markup).toMatch(/Scout changed an automation: Check before dentist, today 2:30/);
    expect(markup).toContain(">Undo<");
    expect(markup).toContain(">Details<");
    expect(markup).not.toContain("30 14 * * 3");
    expect(markup).not.toContain("Waiting for your confirmation");
    expect(markup).not.toContain("schedule_routine");
  });

  it("never shows a cron expression that has no plain name", () => {
    const markup = render(routineCard(
      { ...update, changes: { schedule: { type: "cron", expression: "*/7 3-5 * * 1", timeZone: "UTC" } } },
      { name: "Odd hours", schedule: { type: "cron", expression: "*/7 3-5 * * 1", timeZone: "UTC" } },
    ));
    expect(markup).toContain("Scout changed an automation: Odd hours");
    expect(markup).not.toContain("*/7");
  });

  it("says Undone after Undo, and offers no Undo for a run", () => {
    const undone = { ...routineCard(update, { name: "Backlog review", appliedUpdatedAt: 2, before }) };
    undone.card = { ...undone.card!, undone: true };
    const markup = render(undone);
    expect(markup).toContain("Scout changed an automation: Backlog review");
    expect(markup).toContain(" · Undone");
    expect(markup).not.toContain(">Undo<");
    const run = render(routineCard({ action: "run_now", routineId: "routine-1", expectedUpdatedAt: 1 }, { name: "Backlog review" }));
    expect(run).toContain("Scout ran an automation: Backlog review");
    expect(run).not.toContain(">Undo<");
  });

  it("names profile fields, the model, and the skill in plain words", () => {
    const profile = render(applied({
      tool: "update_profile",
      profileRequest: {
        version: 1, requestId: "p", botId: "bot-1", threadId: "thread-1", targetBotId: "bot-1", targetName: "Scout",
        createdAt: 1, reason: "asked", changes: { title: "Researcher", soul: "Be brief." }, before: { title: "", soul: "" },
        expectedRevision: "r", undo: { appliedRevision: "r2" },
      },
    }));
    expect(profile).toContain("Scout updated its profile: title, standing instructions");
    const job = { title: "Invoice triage", description: "Sorts invoice changes", soul: "Propose what to do." };
    const given = (before: typeof job) => render(applied({
      tool: "update_profile",
      profileRequest: {
        version: 1, requestId: "j", botId: "bot-1", threadId: "thread-1", targetBotId: "bot-1", targetName: "Scout",
        createdAt: 1, reason: "asked", changes: job, before, expectedRevision: "r", undo: { appliedRevision: "r2" },
      },
    }));
    expect(given({ title: "", description: "", soul: "" })).toContain("Scout is set up: Invoice triage");
    expect(given({ title: "Notes", description: "", soul: "" })).toContain("Scout updated its profile: title, description, standing instructions");
    expect(profile).toContain(">Undo<");
    const model = render(applied({
      tool: "update_model",
      modelRequest: {
        version: 1, requestId: "m", botId: "bot-1", threadId: "thread-1", targetBotId: "bot-1", targetName: "Scout",
        createdAt: 1, reason: "asked", selection: { instanceId: "codex", model: "gpt-fixture" }, before: { instanceId: "claude", model: "sonnet" },
      },
    }));
    expect(model).toContain("Scout changed its default model: gpt-fixture");
    const skill = render(applied({
      tool: "stage_skill",
      skillRequest: {
        version: 1, requestId: "s", botId: "bot-1", threadId: "thread-1", stagedId: "staged", action: "create",
        name: "file-expense", gist: "Files an expense.", warnings: [], createdAt: 1,
      },
    }));
    expect(skill).toContain("Scout added a skill: file-expense");
    const teammates = render(applied({
      tool: "stage_skill",
      skillRequest: {
        version: 1, requestId: "s2", botId: "bot-1", threadId: "thread-1", stagedId: "teammates-s2", action: "enable",
        name: "research, lint", gist: "", warnings: [], createdAt: 1,
        teammates: [{ botId: "b2", botName: "Mira", name: "research", action: "enable" }, { botId: "b3", botName: "Ada", name: "lint", action: "disable" }],
      },
    }));
    expect(teammates).toContain("Scout changed skills on the team: research, lint");
    expect(teammates).not.toContain("turned on a skill");
    expect(teammates).toContain(">Undo<");
  });

  it("lists each teammate's change in an applied teammate skills receipt's details", () => {
    const skillRequest = {
      version: 1 as const, requestId: "s2", botId: "bot-1", threadId: "thread-1", stagedId: "teammates-s2", action: "enable" as const,
      name: "research, lint", gist: "", warnings: [], createdAt: 1, preview: "Mira: turn on research\nAda: turn off lint",
      teammates: [{ botId: "b2", botName: "Mira", name: "research", action: "enable" as const }, { botId: "b3", botName: "Ada", name: "lint", action: "disable" as const }],
    };
    const card = { title: "Changed 2 skills", subtitle: "Turns skills on or off for teammates.", options: [], skillRequest };
    expect(appliedDetails(card as never, "Scout")).toBe("Mira: turn on research\nAda: turn off lint");
    expect(appliedDetails({ ...card, skillRequest: { ...skillRequest, teammates: undefined } } as never, "Scout")).toBe(card.subtitle);
  });

  it("reads team setup and team memory as one line, with Undo except for a deletion", () => {
    const setup = { version: 1 as const, requestId: "t", botId: "bot-1", threadId: "thread-1", reason: "asked", createdAt: 1, requesterRevision: "r", newTeams: [] };
    const team = render(applied({ tool: "set_up_team", teamSetupRequest: { ...setup, operations: [], resumed: true,
      result: { state: "applied", newTeams: [], bots: [{ id: "b2", name: "Mira", action: "created" }, { id: "b3", name: "Ada", action: "updated" }] },
      undo: { created: ["b2"], before: [], revisions: {} } } }));
    expect(team).toContain("Scout set up the team: added @Mira; updated @Ada");
    expect(team).toContain(">Undo<");
    const deleted = render(applied({ tool: "delete_bot", teamSetupRequest: { ...setup, operations: [], deletion: { botId: "b3", name: "Ada", expectedRevision: "r" },
      result: { state: "applied", newTeams: [], bots: [{ id: "b3", name: "Ada", action: "deleted" }] } } }));
    expect(deleted).toContain("Scout deleted @Ada");
    expect(deleted).not.toContain(">Undo<");
    const memory = render(applied({ tool: "propose_team_memory", subtitle: "Person: Ada Lovelace — Runs the payroll review.",
      teamMemoryRequest: { section: "", entryId: "e", kind: "person", revision: "v1" } }));
    expect(memory).toContain("Scout saved to department memory: Person: Ada Lovelace");
    expect(memory).toContain(">Undo<");
    expect(memory).not.toContain("Remember");
  });

  it("keeps the approval box for a card a person confirmed", () => {
    const confirmed = routineCard(createRoutineOperation, { name: "Backlog review" });
    confirmed.card = { ...confirmed.card!, autoApplied: undefined, options: ["Confirm", "Cancel"] };
    expect(render(confirmed)).toContain("Routine scheduled");
  });
});

describe("one approval, one card", () => {
  const visibleRow = (html: string) => html.slice(0, html.indexOf('id="approval-details-'));
  const command = (answered?: string): Message => ({
    id: "shell-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Approval needed",
      subtitle: "git status",
      options: ["Allow", "Deny"],
      requestId: "r-shell",
      tool: "shell",
      ...(answered ? { answered } : {}),
    },
  });
  const proxy = (answered?: string): Message => ({
    id: "proxy-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Send on your behalf?",
      subtitle: 'Composio · Proxy execute\n{"code_to_execute":"res, err = run_composio_tool(\\"GITHUB_GET_A_COMMIT\\", {})"}',
      options: ["Allow", "Deny"],
      requestId: "r-proxy",
      tool: "COMPOSIO_PROXY_EXECUTE",
      heldCode: "approval.held.outbound",
      held: "This sends something on your behalf, so it always asks first.",
      outboundRequest: { tool: "COMPOSIO_PROXY_EXECUTE", app: "Composio", calls: [{ app: "Composio", label: "Proxy execute" }] },
      ...(answered ? { answered } : {}),
    },
  });

  it("keeps a waiting command to one line in the transcript, the composer holds the decision", () => {
    const line = renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Dev" }, message: command() }));
    expect(line).toContain('data-approval-row="pending"');
    expect(line).toContain("Dev wants to run a command");
    expect(line).toContain("git status");
    expect(line).not.toContain("<pre");
    expect(line).not.toContain("rounded-2xl");
    expect(line).toContain('class="sr-only"');
    expect(line).not.toContain("<button");

    const [pending] = pendingApprovals([command()]);
    const panel = renderToStaticMarkup(createElement(StoreProvider, null, createElement(PendingApprovalPanel, { pending: pending!, count: 1, index: 0, botName: "Dev", more: "Cancel turn" })));
    const row = visibleRow(panel);
    expect(row).toContain("Dev wants to run a command");
    expect(row).toMatch(/font-mono[^"]*"[^>]*>git status<\/div>/);
    expect(panel).toContain('aria-label="Pending approval"');
    expect(panel).not.toContain("Command approval requested");
    expect(row).not.toContain("<pre");
    expect(row).toContain('aria-expanded="false"');
    expect(panel).toMatch(/id="approval-details-r-shell" hidden=""/);
  });

  it("keeps a waiting line visible when the composer has no answer for it", () => {
    const orphan: Message = { ...command(), card: { ...command().card!, requestId: undefined } };
    const line = renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Dev" }, message: orphan }));
    expect(line).not.toContain("sr-only");
    expect(line).toContain("Waiting for your answer below");
  });

  it("settles a command into a quiet line with the outcome", () => {
    const line = renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Dev" }, message: command("deny") }));
    expect(line).toContain('data-approval-row="settled"');
    expect(line).toContain("· Declined");
  });

  it("shows a settled command without the reason the agent gave, which stays one click away", () => {
    const settled = command("allow");
    const message = { ...settled, card: { ...settled.card!, subtitle: "npm test\nReason: Run the tests" } };
    const line = renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Dev" }, message }));
    expect(line).toContain(">npm test</span>");
    expect(line).toContain('title="npm test\nReason: Run the tests"');
  });

  it("names code run on Composio plainly and keeps the code behind Details", () => {
    const line = renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Ursa" }, message: proxy("allow") }));
    expect(line).toContain("Run code on Composio</span>");
    expect(line).toContain("· Approved");
    expect(line).not.toContain("Proxy execute");
    expect(line).not.toContain("code_to_execute");
    expect(line).not.toContain("always asks first");

    const [pending] = pendingApprovals([proxy()]);
    const panel = renderToStaticMarkup(createElement(StoreProvider, null, createElement(PendingApprovalPanel, { pending: pending!, count: 1, index: 0, botName: "Ursa" })));
    const row = visibleRow(panel);
    expect(row).toContain("Run code on Composio?");
    expect(row).not.toContain("code_to_execute");
    expect(row).toContain('aria-label="Details"');
    expect(row).toMatch(/>May send<\/span>/);
    expect(row).toContain('title="This runs code that could send or change things in your apps, so it always asks first."');
    expect(panel).not.toContain("This sends something");
    expect(panel.slice(panel.indexOf('id="approval-details-'))).toContain("code_to_execute");
  });

  it("keeps a real send's arguments under the composer details", () => {
    const send: Message = { ...proxy(), card: { ...proxy().card!, subtitle: 'Slack · Send message\n{"text":"hi"}', tool: "SLACK_SEND_MESSAGE",
      outboundRequest: { tool: "SLACK_SEND_MESSAGE", app: "Slack", calls: [{ app: "Slack", label: "Send message" }] } } };
    const [pending] = pendingApprovals([send]);
    const panel = renderToStaticMarkup(createElement(StoreProvider, null, createElement(PendingApprovalPanel, { pending: pending!, count: 1, index: 0 })));
    expect(panel).toContain("Send to Slack?");
    expect(panel).toContain("{&quot;text&quot;:&quot;hi&quot;}");
  });

  it("shows a wait with a follow-up as one line with Cancel, and says how it ended with no Cancel and no Undone after", () => {
    const message = (settled?: "fired" | "expired" | "cancelled"): Message => ({
      id: "m1", at: 1, role: "bot", kind: "options",
      card: {
        title: "Waiting: the build", subtitle: "Then Pepper will: Deploy it.",
        options: [], answered: "allow", dismissed: true, autoApplied: true, requestId: "w1", tool: "wait_until",
        ...(settled === "cancelled" ? { undone: true } : {}),
        waitRequest: { waitId: "w1", label: "the build", followUp: "Deploy it.", ...(settled ? { settled } : {}) },
      },
    });
    const render = (settled?: "fired" | "expired" | "cancelled") =>
      renderToStaticMarkup(createElement(ApprovalCard, { bot: { name: "Pepper" }, message: message(settled), threadId: "t1" })).replace(/&#x27;/g, "'");
    const open = render();
    expect(open).toContain("Pepper is waiting for the build");
    expect(open).toContain(">Cancel<");
    for (const [settled, line] of [["fired", "Pepper finished waiting for the build"], ["expired", "Pepper stopped waiting for the build"], ["cancelled", "Pepper's wait for the build was cancelled"]] as const) {
      const ended = render(settled);
      expect(ended, settled).toContain(line);
      expect(ended, settled).not.toMatch(/>Cancel<|is waiting for|Undone/);
    }
  });
});

describe("ApprovalCard MCP server changes", () => {
  const turnOn = (answered?: string): Message => ({
    id: "mcp-card",
    role: "bot",
    kind: "options",
    at: 1,
    card: {
      title: "Turn on linear?",
      subtitle: "https://mcp.linear.app/mcp\nReached over the internet. Once on, your bots can use its tools.",
      options: ["Turn on", "Cancel"],
      requestId: "req-mcp",
      tool: "mcp_server",
      fixedOptions: true,
      answered,
      mcpRequest: { requestId: "req-mcp", botId: "bot-1", threadId: "thread-1", action: "enable", name: "linear", targetHash: "0".repeat(64) },
    },
  });
  const bot = { id: "bot-1", name: "Kiwi" } as never as Bot;

  it("asks in the card's own words, shows where it reaches, and answers Turn on or Cancel", () => {
    const [pending] = pendingApprovals([turnOn()]);
    const strip = renderToStaticMarkup(createElement(StoreProvider, null, createElement(PendingApprovalPanel, { pending: pending!, count: 1, index: 0, botName: "Kiwi" })));
    expect(strip).toContain("Turn on linear?");
    expect(strip).toContain("Reached over the internet. Once on, your bots can use its tools.");
    expect(strip).not.toContain("mcp server");
    const actions = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(PendingApprovalActions, { pending: pending!, threadId: "thread-1", bot, onCancelTurn: () => undefined })));
    expect(actions).toContain(">Turn on</button>");
    expect(actions).toContain(">Cancel</button>");
    expect(actions).not.toContain("Always allow");
    expect(spokenApprovalPrompt(pending!, "Kiwi")).toBe("Kiwi: Turn on linear? Review the details and choose Turn on or Cancel.");
  });

  it("keeps the question as the transcript card's heading and says Cancelled after Cancel", () => {
    expect(renderToStaticMarkup(createElement(ApprovalCard, { bot, message: turnOn() }))).toContain("Turn on linear?");
    expect(renderToStaticMarkup(createElement(ApprovalCard, { bot, message: turnOn("deny") }))).toContain("Cancelled");
  });
});
