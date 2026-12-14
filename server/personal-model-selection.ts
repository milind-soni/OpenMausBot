import { AsyncLocalStorage } from "node:async_hooks";

import type { InstanceConfigMap, ModelCatalog, ModelSelection, PersonalRequestContext, ProviderInstance } from "./contracts.ts";
import { selectDefaultModelSelection, withInstanceConfig, type DefaultSelectionContext, type SelectableInstance } from "./default-model-selection.ts";
import { liveEntraPrincipal, PersonalLiteLLMError } from "./personal-litellm.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRegistry } from "./sessions.ts";

export const MXM_PREFERRED_MODEL = "musixmatch/kimi";

export type DescribedPersonalInstance = SelectableInstance & { displayName: string };

type Registry = {
  get(instanceId: string): ProviderInstance | null | undefined;
  describe(): Promise<readonly DescribedPersonalInstance[]>;
  instances?(): readonly ProviderInstance[];
};
type Sessions = Pick<SessionRegistry, "isLive" | "list" | "record">;
type ActingPeople = { requester(threadId: string, generation?: string): string | null };
type Turn = { threadId: string; generation: string };

export interface PersonalModelSelectionDeps {
  registry: Registry;
  sessions: Sessions;
  configs?(): InstanceConfigMap;
  selectionContext?: DefaultSelectionContext;
}

export function personalContextForSession(auth: RequestAuth, sessions: Sessions): PersonalRequestContext | undefined {
  if (auth.kind !== "session" || !sessions.isLive(auth.session.id)) return undefined;
  const person = personKey(auth.session);
  try {
    liveEntraPrincipal(sessions, person);
    return { person };
  } catch {
    return undefined;
  }
}

export function personalContextForInternal(turn: Turn, actingPeople: ActingPeople, sessions: Sessions): PersonalRequestContext | undefined {
  const person = actingPeople.requester(turn.threadId, turn.generation);
  if (!person) return undefined;
  try {
    liveEntraPrincipal(sessions, person);
    return { person, threadId: turn.threadId, generation: turn.generation };
  } catch {
    return undefined;
  }
}

const unavailable = (reason: string) => ({
  models: { default: "", options: [] },
  snapshot: { state: "unavailable" as const, authenticated: false, reason },
});

export class PersonalModelOperation {
  readonly #deps: PersonalModelSelectionDeps;
  readonly #context: PersonalRequestContext | undefined;
  readonly #catalogs = new Map<string, Promise<ModelCatalog>>();
  #lastRows: readonly SelectableInstance[] | undefined;

  constructor(deps: PersonalModelSelectionDeps, context: PersonalRequestContext | undefined) {
    this.#deps = deps;
    this.#context = context;
  }

  get person(): string | undefined {
    return this.#context?.kind === "automation" ? undefined : this.#context?.person;
  }

  get context(): PersonalRequestContext | undefined {
    return this.#context;
  }

  #catalog(instance: ProviderInstance): Promise<ModelCatalog> {
    let pending = this.#catalogs.get(instance.instanceId);
    if (!pending) {
      pending = (async () => {
        if (!this.#context) throw new PersonalLiteLLMError(401, "Sign in to use personal LiteLLM.");
        if (this.#context.kind === "automation") throw new PersonalLiteLLMError(409, "Automation grants are not interactive catalog authority.");
        liveEntraPrincipal(this.#deps.sessions, this.#context.person);
        return instance.modelsFor!(this.#context);
      })();
      this.#catalogs.set(instance.instanceId, pending);
    }
    return pending;
  }

  async describeInstancesFor<T extends SelectableInstance>(described: readonly T[]): Promise<T[]> {
    const rows = await Promise.all(described.map(async (row) => {
      const instance = this.#deps.registry.get(row.instanceId);
      if (!instance?.modelsFor) return row;
      try {
        const models = await this.#catalog(instance);
        return { ...row, models, snapshot: { state: "available" as const, authenticated: true, version: null, billing: "metered" as const } };
      } catch (error) {
        return { ...row, ...unavailable(error instanceof Error ? error.message : "Personal LiteLLM is unavailable.") };
      }
    }));
    this.#lastRows = rows;
    return rows;
  }

  async instances(): Promise<readonly DescribedPersonalInstance[]> {
    return this.describeInstancesFor(await this.#deps.registry.describe());
  }

  async prepare(): Promise<void> {
    await this.instances();
  }

  personalized(instanceId: string): SelectableInstance | undefined {
    return this.#lastRows?.find((row) => row.instanceId === instanceId);
  }

  validateModel(selection: ModelSelection): string | null {
    const target = this.#deps.registry.get(selection.instanceId);
    if (!target) return `model instance "${selection.instanceId}" is unavailable`;
    if (!target.modelsFor) return null;
    const row = this.personalized(selection.instanceId);
    const offered = row?.models.default === selection.model || row?.models.options.some((option) => option.id === selection.model);
    return offered ? null : `model "${selection.model}" is not offered by instance "${selection.instanceId}"`;
  }

  async defaultSelection(saved: ModelSelection | null = null, described?: readonly SelectableInstance[]): Promise<ModelSelection> {
    const rows = await this.describeInstancesFor(described ?? await this.#deps.registry.describe());
    const configs = this.#deps.configs?.() ?? {};
    const context = this.#deps.selectionContext ?? {};
    const personal = rows.filter((row) => this.#deps.registry.get(row.instanceId)?.modelsFor);
    if (!personal.length) {
      return selectDefaultModelSelection(withInstanceConfig(rows, configs), saved ?? undefined, context);
    }
    const choices = personal.map((row) => {
      const preferred = row.models.options.find((option) => option.id === MXM_PREFERRED_MODEL)
        ?? row.models.options.find((option) => option.id.trim());
      return { ...row, models: { ...row.models, default: preferred?.id ?? "" } };
    });
    return selectDefaultModelSelection(withInstanceConfig(choices, configs), undefined, context);
  }

  enter(): void {
    operationStorage.enterWith(this);
  }
}

const operationStorage = new AsyncLocalStorage<PersonalModelOperation>();

export function currentPersonalModelOperation(): PersonalModelOperation | undefined {
  return operationStorage.getStore();
}

export function createPersonalModelSelection(deps: PersonalModelSelectionDeps) {
  const registry = deps.registry;
  const configured = () => registry.instances?.().some((instance) => instance.modelsFor) ?? false;
  return {
    forSession(auth: RequestAuth): PersonalModelOperation {
      return new PersonalModelOperation(deps, personalContextForSession(auth, deps.sessions));
    },
    forInternal(turn: Turn, actingPeople: ActingPeople): PersonalModelOperation {
      return new PersonalModelOperation(deps, personalContextForInternal(turn, actingPeople, deps.sessions));
    },
    configured,
    configuredIn(described: readonly SelectableInstance[]): number {
      return described.filter((row) => registry.get(row.instanceId)?.modelsFor).length;
    },
  };
}

export type PersonalModelSelection = ReturnType<typeof createPersonalModelSelection>;
