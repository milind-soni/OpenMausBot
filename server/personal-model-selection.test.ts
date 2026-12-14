import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelCatalog, PersonalRequestContext, ProviderInstance } from "./contracts.ts";
import { createPersonalModelSelection, MXM_PREFERRED_MODEL } from "./personal-model-selection.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const catalog = (...ids: string[]): ModelCatalog => ({ default: "", options: ids.map((id) => ({ id, label: id })) });
const issuer = "https://login.microsoftonline.com/tenant/v2.0";

function fixture(catalogs: Record<string, string[]>) {
  const dir = mkdtempSync(join(tmpdir(), "omb-personal-selection-"));
  dirs.push(dir);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  const people: Record<string, string> = {};
  const auths: Record<string, RequestAuth> = {};
  for (const [alias, objectId] of Object.entries({ a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab", b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc" })) {
    const issued = sessions.issueEntra({ label: alias, issuer, tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", objectId, role: "admin" });
    const session = sessions.record(issued.session.id)!;
    people[alias] = personKey(session);
    auths[alias] = { kind: "session", session, scopes: ["admin"], via: "bearer" };
  }
  const modelsFor = vi.fn(async (context: PersonalRequestContext) => {
    const alias = context.kind !== "automation" ? Object.entries(people).find(([, person]) => person === context.person)?.[0] ?? "missing" : "missing";
    const models = catalogs[alias];
    if (!models) throw new Error("catalog unavailable");
    return catalog(...models);
  });
  const instance = {
    instanceId: "litellm", driverKind: "openai-compat", displayName: "LiteLLM", enabled: true,
    personalBroker: true as const, models: catalog(), modelsFor,
  } as unknown as ProviderInstance;
  const globalRow = {
    instanceId: "litellm", driverKind: "openai-compat", displayName: "LiteLLM", enabled: true,
    models: catalog(), snapshot: { state: "unavailable" as const, reason: "Personal sign-in required" },
  };
  const otherRow = {
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", enabled: true,
    models: catalog("claude-default"), snapshot: { state: "available" as const, authenticated: true },
  };
  const config = { instances: { litellm: { driver: "openai-compat" } }, defaultModelSelection: null };
  const selection = createPersonalModelSelection({
    registry: {
      get: (id) => id === "litellm" ? instance : null,
      describe: async () => [globalRow, otherRow],
      instances: () => [instance],
    },
    sessions,
    configs: () => config.instances,
  });
  return { selection, modelsFor, people, auths, config, globalRow, otherRow, sessions };
}

describe("caller-scoped personal model selection", () => {
  it("gives two callers their own catalogs and defaults without a global default write", async () => {
    const { selection, auths, config } = fixture({ a: ["other-a", MXM_PREFERRED_MODEL], b: ["first-b", "second-b"] });
    const a = selection.forSession(auths.a!);
    const b = selection.forSession(auths.b!);
    expect(await a.defaultSelection()).toEqual({ instanceId: "litellm", model: MXM_PREFERRED_MODEL });
    expect(await b.defaultSelection()).toEqual({ instanceId: "litellm", model: "first-b" });
    expect(config.defaultModelSelection).toBeNull();
    expect((await a.instances())[0]).toMatchObject({ snapshot: { state: "available" }, models: { options: [{ id: "other-a" }, { id: MXM_PREFERRED_MODEL }] } });
    expect((await b.instances())[0]).toMatchObject({ snapshot: { state: "available" }, models: { options: [{ id: "first-b" }, { id: "second-b" }] } });
  });

  it("caches only inside one operation and validates against that caller's catalog", async () => {
    const { selection, auths, modelsFor } = fixture({ a: ["model-a"], b: ["model-b"] });
    const a = selection.forSession(auths.a!);
    await Promise.all([a.instances(), a.defaultSelection()]);
    expect(modelsFor).toHaveBeenCalledTimes(1);
    expect(a.validateModel({ instanceId: "litellm", model: "model-a" })).toBeNull();
    expect(a.validateModel({ instanceId: "litellm", model: "model-b" })).toMatch("not offered");
    await selection.forSession(auths.b!).instances();
    expect(modelsFor).toHaveBeenCalledTimes(2);
  });

  it("uses only the internal turn's proven requester and exposes no personal catalog without one", async () => {
    const { selection, people } = fixture({ a: [MXM_PREFERRED_MODEL], b: ["model-b"] });
    const turn = { threadId: "thread-a", generation: "generation-a" };
    const acting = selection.forInternal(turn, { requester: () => people.a! });
    expect(await acting.defaultSelection()).toEqual({ instanceId: "litellm", model: MXM_PREFERRED_MODEL });
    expect(acting.context).toEqual({ person: people.a, ...turn });
    const nobody = selection.forInternal(turn, { requester: () => null });
    expect(await nobody.defaultSelection()).toEqual({ instanceId: "", model: "" });
    expect((await nobody.instances())[0]?.models.options).toEqual([]);
  });

  it("fails closed without a live person instead of using another engine", async () => {
    const { selection, auths } = fixture({ a: ["model-a"] });
    const operation = selection.forSession(auths.a!);
    await operation.instances();
    const sessionAuth = auths.a!;
    if (sessionAuth.kind !== "session") throw new Error("session fixture expected");
    const anonymous = selection.forSession({ ...sessionAuth, session: { ...sessionAuth.session, id: "expired" } });
    expect(await anonymous.defaultSelection()).toEqual({ instanceId: "", model: "" });
    expect((await anonymous.instances())[0]).toMatchObject({ snapshot: { state: "unavailable" }, models: { default: "", options: [] } });
  });

  it("keeps the existing global selection behavior where no personal broker is configured", async () => {
    const { selection, auths, otherRow, sessions } = fixture({ a: ["model-a"] });
    const ordinary = createPersonalModelSelection({
      registry: { get: () => null, describe: async () => [otherRow], instances: () => [] },
      sessions,
    });
    expect(await ordinary.forSession(auths.a!).defaultSelection()).toEqual({ instanceId: "claude", model: "claude-default" });
    expect(selection.configured()).toBe(true);
    expect(ordinary.configured()).toBe(false);
  });
});
