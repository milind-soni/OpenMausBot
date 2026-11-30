import { beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const fixture = vi.hoisted(() => ({
  invalidate: vi.fn(),
  select: vi.fn(),
}));
vi.mock("../skill-router/index-store.ts", () => ({
  createSkillIndexStore: () => ({ invalidate: fixture.invalidate }),
  invalidateOnAssignedSkills: vi.fn(),
}));
vi.mock("../skill-router/prompt.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../skill-router/prompt.ts")>(),
  createSkillPromptRouter: () => ({ select: fixture.select }),
}));
vi.mock("../skill-router/index-sources.ts", () => ({ skillIndexSources: () => [] }));
vi.mock("../skill-router/router.ts", () => ({ createSkillRouter: vi.fn() }));
vi.mock("../skill-router/openai-provider.ts", () => ({ createConfiguredSkillEmbeddingProvider: vi.fn() }));

import { createSkillRoutingHost } from "./skill-router.ts";

beforeEach(() => {
  fixture.invalidate.mockReset();
  fixture.select.mockReset().mockResolvedValue({ names: [], routed: true });
});

it("routes goal-step and assignment instructions before unrelated room messages", async () => {
  const host = createSkillRoutingHost({
    store: { bot: () => ({ assignedSkills: [] }), onChange: vi.fn() },
    cfg: () => ({ features: { skillRouter: true } }),
    libraryOn: () => false,
  });
  await host.roomNames("bot", "thread", "room transcript", "Verify the invoice", "How is the weather?");
  expect(fixture.select).toHaveBeenCalledWith({ botId: "bot", threadId: "thread", message: "Verify the invoice" });
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  expect(source).toContain("systemInstructions: args.instructions, skillRoutingText: args.instructions");
  expect(source).toContain("orchestration?.skillRoutingText ?? orchestration?.turnInstructions");
});

it("invalidates every bot's index when library mode changes", async () => {
  let libraryOn = false;
  const host = createSkillRoutingHost({
    store: { bot: () => ({ assignedSkills: [] }), onChange: vi.fn() },
    cfg: () => ({ features: { skillRouter: true } }),
    libraryOn: () => libraryOn,
  });
  await host.names("first", "t1", "invoice");
  libraryOn = true;
  await host.names("first", "t1", "invoice");
  await host.names("second", "t2", "invoice");
  expect(fixture.invalidate.mock.calls).toEqual([[]]);
});

it("uses the full index if library mode changes during selection", async () => {
  let libraryOn = true;
  let finish: (value: { names: string[]; routed: boolean }) => void = () => {};
  fixture.select.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const host = createSkillRoutingHost({
    store: { bot: () => ({ assignedSkills: [] }), onChange: vi.fn() },
    cfg: () => ({ features: { skillRouter: true } }),
    libraryOn: () => libraryOn,
  });
  const pending = host.names("bot", "thread", "invoice");
  libraryOn = false;
  finish({ names: ["stale"], routed: true });
  expect(await pending).toBeUndefined();
});
