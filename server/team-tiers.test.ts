import { afterEach, expect, it } from "vitest";
import { personKey } from "./person-key.ts";
import { setTeamTiers, teamTierFor, tierAllowsApp, tierAllowsModel } from "./team-tiers.ts";

const ada = personKey({ id: "", email: "ada@acme.test" }), cleo = personKey({ id: "", email: "cleo@acme.test" }), olive = personKey({ id: "", email: "olive@acme.test" });
const admin = (person: string) => person === olive;
afterEach(() => setTeamTiers(null));

it("finds each person's tier: named, the default, none, an admin never, and nothing for a tier that isn't listed", () => {
  setTeamTiers({ list: [{ id: "junior", name: "Junior", apps: ["slack"] }], people: { "ada@acme.test": "junior", "olive@acme.test": "junior" } });
  expect(teamTierFor(ada, admin)?.id).toBe("junior");
  expect(teamTierFor(cleo, admin)).toBeNull();
  expect(teamTierFor(olive, admin), "an admin is never held to a tier").toBeNull();
  expect(teamTierFor(null, admin)).toBeNull();
  setTeamTiers({ list: [{ id: "junior", name: "Junior", apps: ["slack"] }], people: {}, default: "junior" });
  expect(teamTierFor(cleo, admin)?.id).toBe("junior");
  setTeamTiers({ list: [], people: { "ada@acme.test": "gone" } });
  const none = teamTierFor(ada, admin);
  expect([tierAllowsApp(none, "slack"), tierAllowsModel(none, "claudeAgent", "claude-sonnet-5")]).toEqual([false, false]);
});

it("allows a model by its name and its versions, and an engine by its kind", () => {
  const tier = { id: "t", name: "T", apps: "all" as const, engines: ["claudeAgent"], models: ["claude-sonnet", "gpt-5.1-mini"] };
  expect(tierAllowsModel(tier, "claudeAgent", "claude-sonnet")).toBe(true);
  expect(tierAllowsModel(tier, "claudeAgent", "claude-sonnet-4-5")).toBe(true);
  expect(tierAllowsModel(tier, "claudeAgent", "Claude-Sonnet-5")).toBe(true);
  expect(tierAllowsModel(tier, "claudeAgent", "claude-sonnetish")).toBe(false);
  expect(tierAllowsModel(tier, "claudeAgent", "claude-opus-5")).toBe(false);
  expect(tierAllowsModel(tier, "claudeAgent", undefined), "a model list allows nothing unnamed").toBe(false);
  expect(tierAllowsModel(tier, "codex", "claude-sonnet")).toBe(false);
  expect(tierAllowsModel({ id: "t", name: "T", apps: "all" }, "codex", undefined)).toBe(true);
  expect(tierAllowsModel(null, "codex", "anything")).toBe(true);
});
