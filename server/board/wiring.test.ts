import { describe, expect, it } from "vitest";
import { mentionablePeople } from "../../shared/person-mention.ts";
import { createInternalThreadRoutes } from "../routes/internal-threads.ts";
import { callRoute } from "../routes/call-route.ts";
import type { RequestAuth } from "../request-auth.ts";
import { tagsTeammate } from "../team-mentions.ts";
import { lineForHolder } from "./wiring.ts";

describe("a person's line in a thread whose item waits on a person", () => {
  const people = mentionablePeople([{ key: "p_priya", name: "Priya Shah" }, { key: "p_theo", name: "Theo Grant" }]);
  const echo = { name: "Echo" };
  const mentionsPerson = (text: string) => tagsTeammate(text, people, ["Echo", "Quill"]);

  it("goes to the waiting bot when it talks to nobody else", () => {
    expect(lineForHolder("Use the blue one.", echo, mentionsPerson)).toBe("@Echo Use the blue one.");
  });

  it("stays as written when it already names the bot", () => {
    expect(lineForHolder("@Echo use the blue one", echo, mentionsPerson)).toBe("@Echo use the blue one");
    expect(lineForHolder("@Echo ask @Priya first", echo, mentionsPerson)).toBe("@Echo ask @Priya first");
  });

  it("is the teammate's, not the bot's, when it @-tags a person and no bot", () => {
    expect(lineForHolder("@Priya can you pick the hero image?", echo, mentionsPerson)).toBeNull();
    expect(lineForHolder("@Theo Grant the build is yours", echo, mentionsPerson)).toBeNull();
  });
});

describe("close_thread on an open board item", () => {
  it("refuses closing a room thread that still carries an open work item", async () => {
    const bot = { id: "echo", name: "Echo", color: "blue" };
    const route = createInternalThreadRoutes({
      store: {
        groupByThread: (id: string) => id === "t-work" ? { id: "g1", dm: false, memberIds: ["echo"] } : undefined,
        groupTaskByThread: (_g: string, id: string) => id === "t-work" ? { threadId: "t-work", title: "Draft post" } : undefined,
      } as never,
      coordinator: {} as never,
      from: bot as never,
      fromThreadId: "t-work",
      ownsThread: () => true,
      mainThreadTasks: () => [],
      shown: () => true,
      threadBusy: () => false,
      queuedThreadPosition: () => null,
      queuedReason: () => "",
      openBoardItem: (id) => id === "t-work" ? { state: "working" } : null,
      readBody: async () => ({}),
    });
    const res = await callRoute(route, { method: "POST", path: "/api/internal/threads/t-work/close", auth: {} as RequestAuth });
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error).toContain("board_update");
  });
});
