import { describe, expect, it } from "vitest";
import { buildMyWorkQueue, matchesViewer, textMentionsViewer, workQueueDepartments } from "./team-work-queue";
import type { Bot, Group } from "@/state/store";

const viewer = { email: "maya@acme.com", name: "Maya Patel" };

const makeBot = (overrides: Partial<Bot> & { id: string; name: string }): Bot => ({
  threadId: `${overrides.id}-main`,
  messages: [],
  busy: false,
  ...overrides,
} as Bot);

const makeGroup = (overrides: Partial<Group> & { id: string; name: string }): Group => ({
  memberIds: ["b1"],
  threadId: `${overrides.id}-main`,
  messages: [],
  ...overrides,
} as Group);

describe("team-work-queue", () => {
  it("uses the delivered mention even when the thread is unloaded, and distinguishes namesakes", () => {
    const groups = [makeGroup({ id: "g", name: "Launch", threadId: "current",
      messages: [{ id: "1", at: 5, role: "user", kind: "text", text: "@Maya Singh please review" }],
      tasks: [
        { threadId: "current", createdAt: 1, title: "Check", unread: true },
        { threadId: "old", createdAt: 2, title: "Release" },
        { threadId: "other", createdAt: 3, title: "Ship", owner: { id: "p2", name: viewer.name, email: "someone@acme.com" } },
      ],
    })];
    const input = { groups, bots: [], pendingQueued: {}, viewer };
    expect(buildMyWorkQueue({ ...input, mentions: new Set(["old"]) }).map(row => row.title)).toEqual(["Release"]);
    expect(buildMyWorkQueue({ ...input, mentions: new Set() })).toEqual([]);
  });

  it("shows the blocker on assigned work and drops finished items even when the room thread stays open", () => {
    const groups = [makeGroup({ id: "g", name: "Launch", tasks: [
      { threadId: "publish", title: "Post", createdAt: 2, owner: { id: "p", ...viewer } },
    ] })];
    const input = { groups, bots: [], pendingQueued: {}, viewer };
    expect(buildMyWorkQueue({ ...input, work: new Map([["publish", { kind: "stopped", label: "Blocked by approval" }]]) })[0]?.preview).toBe("Blocked by approval");
    expect(buildMyWorkQueue({ ...input, work: new Map([["publish", { kind: "done", label: "Done" }]]) })).toEqual([]);
  });

  it("follows the current assignee and leaves another person's review out of my work", () => {
    const groups = [makeGroup({ id: "g", name: "Launch", tasks: [
      { threadId: "draft", title: "Post", createdAt: 2 },
      { threadId: "review", title: "Review", createdAt: 3, activity: "waiting-on-you" },
    ] })];
    const rows = buildMyWorkQueue({ groups, bots: [], pendingQueued: {}, viewer, work: new Map([
      ["draft", { kind: "needs", label: "Needs you" }],
      ["review", { kind: "needs", someoneElse: true, label: "Needs Mira" }],
    ]) });
    expect(rows.map(row => row.title)).toEqual(["Post"]);
  });

  it("matches viewer by email, display name, or @handle", () => {
    expect(matchesViewer("maya@acme.com", viewer)).toBe(true);
    expect(matchesViewer("MAYA PATEL", viewer)).toBe(true);
    expect(matchesViewer("@maya", viewer)).toBe(true);
    expect(matchesViewer("alex@acme.com", viewer)).toBe(false);
    expect(matchesViewer(undefined, viewer)).toBe(false);
  });

  it("detects word-boundary @mentions for name, first name, or email", () => {
    expect(textMentionsViewer("Hey @maya can you review?", viewer)).toBe(true);
    expect(textMentionsViewer("Looping in @Maya Patel now", viewer)).toBe(true);
    expect(textMentionsViewer("Ping @maya@acme.com please", viewer)).toBe(true);
    expect(textMentionsViewer("Not @mayank today", viewer)).toBe(false);
    expect(textMentionsViewer("Plain message without mention", viewer)).toBe(false);
  });

  it("collects approvals, idle assigned group threads, and unread mentions/handoffs across departments", () => {
    const bots: Bot[] = [
      makeBot({
        id: "bot-eng",
        name: "Deploy Bot",
        section: "Engineering",
        tasks: [
          { threadId: "t-approve", title: "Prod deploy approval", createdAt: 100, updatedAt: 500, activity: "waiting-on-you" },
          { threadId: "t-routine", title: "Nightly", createdAt: 100, routineRunId: "r1", activity: "waiting-on-you" },
        ],
      }),
      makeBot({
        id: "bot-ops",
        name: "Ops Bot",
        section: "Operations",
        threadId: "t-handoff",
        tasks: [
          {
            threadId: "t-handoff",
            title: "Vendor invoice",
            createdAt: 100,
            updatedAt: 400,
            handoff: { id: "h-1", at: 400, state: "waiting", forPerson: { name: "Maya Patel" } },
          },
        ],
      }),
    ];

    const groups: Group[] = [
      makeGroup({
        id: "g-design",
        name: "Design",
        section: "Design",
        threadId: "g-t2",
        messages: [{ id: "m1", kind: "text", role: "bot", text: "Ready for @maya to check the final mockup", at: 350 }],
        tasks: [
          // Open idle group thread assigned to Maya (should appear even though not busy or unread)
          { threadId: "g-t1", title: "Homepage hero copy", createdAt: 100, updatedAt: 600, owner: { id: "p1", name: "Maya Patel", email: "maya@acme.com" } },
          // Unread thread mentioning Maya
          { threadId: "g-t2", title: "Icon audit", createdAt: 100, updatedAt: 350, unread: true },
          // Closed thread assigned to Maya (must be excluded)
          { threadId: "g-t3", title: "Shipped banner", createdAt: 100, updatedAt: 700, owner: { id: "p1", name: "Maya Patel", email: "maya@acme.com" }, closedAt: 700 },
        ],
      }),
      makeGroup({
        id: "g-dm",
        name: "DM",
        dm: true,
        tasks: [{ threadId: "dm-1", title: "DM", createdAt: 100, owner: { id: "p1", name: "Maya Patel", email: "maya@acme.com" }, activity: "waiting-on-you" }],
      }),
    ];

    const items = buildMyWorkQueue({ bots, groups, pendingQueued: {}, viewer });
    expect(items.map((item) => [item.key, item.reason, item.department])).toEqual([
      ["bot:bot-eng:t-approve", "approval", "Engineering"],
      ["group:g-design:g-t1", "assigned", "Design"],
      ["bot:bot-ops:t-handoff", "mention", "Operations"],
      ["group:g-design:g-t2", "mention", "Design"],
    ]);
    expect(workQueueDepartments(items)).toEqual(["Engineering", "Design", "Operations"]);
  });

  it("prioritizes approval over assigned when a thread matches both", () => {
    const groups: Group[] = [
      makeGroup({
        id: "g-eng",
        name: "Engineering",
        section: "Engineering",
        tasks: [
          { threadId: "g-1", title: "Release", createdAt: 100, updatedAt: 200, owner: { id: "p1", name: "Maya Patel", email: "maya@acme.com" }, activity: "waiting-on-you" },
        ],
      }),
    ];
    const items = buildMyWorkQueue({ bots: [], groups, pendingQueued: {}, viewer });
    expect(items).toHaveLength(1);
    expect(items[0]!.reason).toBe("approval");
  });
});
