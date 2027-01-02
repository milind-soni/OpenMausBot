import { type ServerText } from "../../../shared/server-text.ts";
import type { ModelCatalog, ModelVariantOption, SendTurnInput } from "../../contracts.ts";
import { decodeInjectId } from "../local-inject.ts";
import { acpModelOption, acpVariantOption, offeredModels } from "./config-options.ts";
import type { AcpSupport } from "./core.ts";
import type { AcpLimitFacts } from "./failure-words.ts";
import type { AcpSession } from "./turn-state.ts";

export interface AcpModelSelection {
  configId: string;
  /** A saved passthrough id that leaves the native session's model unchanged. */
  agentDefault?: string;
  /** Accept ACP's legacy models state and session/set_model when no model config option exists. */
  allowLegacy?: boolean | "configure";
  /** With `allowLegacy: true`: call session/set_model even when the session lists no models. */
  setModelWhenUnlisted?: boolean;
  /** Ids a successful set confirms by leaving `currentValue` unset. Every other id still needs the string. */
  unsetIds?: readonly string[];
}

interface ModelControlsInput {
  selection?: AcpModelSelection;
  variants: boolean;
  displayName: string;
  model(): string | undefined;
  reportedModel(): string | undefined;
  state(): any;
  store(result: any): void;
  report(model: string, variants: { options: ModelVariantOption[]; currentValue?: string }): void;
}

type Request = (method: string, params: unknown, timeoutMs: number, receive?: (result: any) => void) => Promise<any>;

export function receiveConfigOptionUpdate(
  session: Pick<AcpSession, "sessionId" | "current" | "appliedConfig" | "sessionConfigResult">,
  sessionId: unknown,
  update: { configOptions?: unknown },
): void {
  if (!session.sessionId || sessionId !== session.sessionId) return;
  const { current } = session;
  if (current && !current.state.settled) return current.receiveModelVariants(update);

  session.appliedConfig.clear();
  if (Array.isArray(update.configOptions)) {
    session.sessionConfigResult = { ...session.sessionConfigResult, configOptions: update.configOptions, notifiedModeId: undefined };
  }
}

export class SessionModelControls {
  private revision = 0;
  private readonly input: ModelControlsInput;
  constructor(input: ModelControlsInput) { this.input = input; }

  usesAgentDefault(): boolean {
    return this.input.selection?.agentDefault !== undefined
      && this.input.model() === this.input.selection.agentDefault;
  }

  private modelOption(result: any) {
    const configId = this.input.selection?.configId ?? "model";
    return (Array.isArray(result?.configOptions) ? result.configOptions : [])
      .find((entry: any) => entry?.id === configId);
  }

  modelOf(result: any): string | null {
    const selection = this.input.selection;
    if (selection?.allowLegacy === true) return acpModelOption(result, selection.configId)?.currentValue ?? null;
    const option = this.modelOption(result);
    if (!option && selection?.allowLegacy === "configure") {
      return typeof result?.models?.currentModelId === "string" ? result.models.currentModelId : null;
    }
    return typeof option?.currentValue === "string" ? option.currentValue : null;
  }

  receive(result: any, replace = false): void {
    if (!replace && !Array.isArray(result?.configOptions) && !result?.models) return;
    const state = replace
      ? result
      : { ...this.input.state(), ...result, ...(Array.isArray(result?.configOptions) ? { notifiedModeId: undefined } : {}) };
    this.input.store(state);
    this.revision++;
    this.reportVariants(state);
  }

  reportRetainedVariants(): void {
    if (this.revision === 0) this.reportVariants(this.input.state());
  }

  private reportVariants(state: unknown): void {
    if (!this.input.variants) return;
    const model = this.input.model();
    const nativeModel = this.usesAgentDefault() ? model : this.modelOf(state) ?? model;
    if (!nativeModel) return;
    const option = acpVariantOption(state);
    this.input.report(nativeModel === model ? this.input.reportedModel() ?? nativeModel : nativeModel, {
      options: option?.options ?? [],
      ...(option?.currentValue !== undefined ? { currentValue: option.currentValue } : {}),
    });
  }

  confirms(model: string | undefined): boolean {
    if (!model || this.usesAgentDefault()) return true;
    // A driver that sets its own model (no selection) may only have ACP's legacy models state to confirm against: the
    // model its session/set_model was acknowledged with, even when the CLI lists no availableModels.
    const state = this.input.state();
    const legacy = typeof state?.models?.currentModelId === "string" && state.models.currentModelId ? state.models.currentModelId : null;
    const selected = this.input.selection ? this.modelOf(state) : acpModelOption(state)?.currentValue ?? legacy;
    return selected === model || (selected === null && this.input.selection?.unsetIds?.includes(model) === true);
  }

  usageLimit(resolve: (model: string | undefined) => AcpLimitFacts) {
    const model = this.modelOf(this.input.state()) ?? this.input.model();
    const facts = resolve(model);
    if (facts.limit === "engine") return facts;
    const models = facts.limitModels?.length ? facts.limitModels : model ? [model] : [];
    const selection = this.input.model();
    // A hold is looked up by the thread's selection. When that is the agent default the engine resolves to the model that
    // refused ("agent-default" → "openai-codex/gpt-6.1"), both ids are held, so either lookup finds it.
    const alias = selection && selection === this.input.selection?.agentDefault && models.includes(model ?? "") ? selection : undefined;
    const held = [...new Set([...models.map((id) => id === selection ? this.input.reportedModel() ?? id : id), ...(alias ? [alias] : [])])];
    return { ...facts, ...(held.length ? { limitModels: held } : {}) };
  }

  variant(value: string | undefined): NonNullable<ReturnType<typeof acpVariantOption>> {
    if (!this.input.variants) throw new Error(`${this.input.displayName} does not support model variants`);
    const option = acpVariantOption(this.input.state());
    if (!option || !option.options.some((entry) => entry.id === value)) {
      throw new Error(`${this.input.displayName} does not advertise variant ${value} for this model`);
    }
    return option;
  }

  async select(request: Request, sessionId: string, timeoutMs: number): Promise<string | null> {
    const selection = this.input.selection;
    if (selection?.allowLegacy === "configure" && !this.modelOption(this.input.state())) return null;
    const wanted = this.input.model();
    let selected = this.modelOf(this.input.state());
    if (!wanted || this.usesAgentDefault() || wanted === selected) return selected;
    const configId = selection?.configId ?? "model";
    const option = selection?.allowLegacy === true ? acpModelOption(this.input.state(), configId) : undefined;
    if (selection?.allowLegacy === true && option?.configId === undefined
      && (option !== undefined || selection.setModelWhenUnlisted === true)) {
      const unlisted = selection.setModelWhenUnlisted === true && (!option || option.options.length === 0);
      if (option && !unlisted && !option.options.some((entry) => entry.id === wanted)) {
        throw new Error(`${this.input.displayName} does not advertise model ${wanted}`);
      }
      const before = this.revision;
      await request("session/set_model", { sessionId, modelId: wanted }, timeoutMs, (response) => {
        if (response?.models || Array.isArray(response?.configOptions)) {
          this.receive(response, true);
          return;
        }
        if (this.modelOf(this.input.state()) === wanted) return;
        const listed = (option?.options ?? []).map(({ id, label }) => ({ modelId: id, name: label }));
        if (this.revision === before) {
          // ACP's legacy set_model succeeds with an empty result; it does not confirm the new model's thought options.
          this.receive({ models: { availableModels: listed, currentModelId: wanted } }, true);
          return;
        }
        const state = this.input.state() ?? {};
        const availableModels = Array.isArray(state.models?.availableModels) ? state.models.availableModels : listed;
        this.receive({ ...state, models: { ...state.models, availableModels, currentModelId: wanted } }, true);
      });
    } else {
      await request("session/set_config_option", { sessionId, configId: option?.configId ?? configId, value: wanted }, timeoutMs,
        (response) => this.receive(response));
    }
    selected = this.modelOf(this.input.state());
    if (!this.confirms(wanted)) {
      throw new Error(`${this.input.displayName} did not switch to ${wanted} (still ${selected ?? "unknown"})`);
    }
    return selected ?? wanted ?? null;
  }
}

export interface SessionModelPick {
  turn: SendTurnInput;
  variant: string | undefined;
  /** The picker id the session's thought options are reported under. */
  reportedModel: string | undefined;
  /** The models this session offered, kept for the next launch's default-model env; null leaves the set alone. */
  accountModels: ReadonlySet<string> | null;
  /** A process that ran before this turn and lacks a catalog model: the turn moves to a new one rather than run another model. */
  staleProcess: boolean;
  /** Tell the person the session runs another model than the one picked; once per session for each such swap. */
  notice: string | null;
  noticeText?: ServerText;
}

/** The model this turn asks the live session for, before the setter runs: a legacy id the driver maps
 * onto the session's catalog, or the driver's fallback for a model the session no longer offers. */
export function pickSessionModel(
  support: Pick<AcpSupport, "displayName" | "normalizeSessionSelection" | "fallbackModel" | "sessionModelEnv">,
  input: {
    configId: string;
    session: Pick<AcpSession, "sessionConfigResult" | "launchModel" | "fallbackNotice">;
    /** The turn as sent, with picker ids. */
    requested: SendTurnInput;
    /** The turn as the CLI runs it (a resolved wire model). */
    turn: SendTurnInput;
    variant: string | undefined;
    reportedModel: string | undefined;
    catalog: ModelCatalog;
    /** This turn started the session's process, so its model list is not older than the catalog. */
    ownProcess: boolean;
  },
): SessionModelPick {
  const { session, requested, catalog } = input;
  let { turn, variant, reportedModel } = input;
  const offered = offeredModels(session.sessionConfigResult, input.configId);
  const normalized = support.normalizeSessionSelection?.(turn, offered, catalog) ?? turn;
  if (normalized !== turn) {
    turn = normalized;
    variant = turn.variant;
  }
  const wanted = turn.model;
  const accountModels = support.sessionModelEnv && !session.launchModel && offered.length ? new Set(offered) : null;
  // A process missing a catalog model predates the catalog: ask it and respawn when it refuses, never run another (the catalog holds picker ids; `wanted` may be the resolved wire id, so check both).
  const catalogListsModel = catalog.options.some((option) => option.id === wanted || option.id === requested.model);
  const staleProcess = Boolean(wanted && !input.ownProcess && offered.length
    && !offered.includes(wanted) && catalogListsModel);
  let notice: string | null = null;
  let noticeText: ServerText | undefined;
  // A local injected model is never swapped for the account's fallback.
  if (support.fallbackModel && offered.length && !decodeInjectId(requested.model)
      && !staleProcess && (!wanted || !offered.includes(wanted))) {
    const fallback = support.fallbackModel(session.sessionConfigResult, catalog.default, wanted);
    if (fallback && fallback !== wanted && offered.includes(fallback)) {
      if (variant !== undefined && catalogListsModel) throw new Error(`${support.displayName} does not advertise model ${wanted} for variant ${variant}`);
      const noticeKey = wanted ? `${wanted}\n${fallback}` : null;
      if (noticeKey && session.fallbackNotice !== noticeKey) {
        session.fallbackNotice = noticeKey;
        noticeText = { key: "chat.notice.acpModelFallback", params: { displayName: support.displayName, wanted: wanted!, fallback } };
        notice = `${support.displayName} no longer offers ${wanted}, so this conversation uses ${fallback}. ` +
          "Choose another model for this bot to stop seeing this.";
      }
      turn = { ...turn, model: fallback };
      reportedModel = fallback;
      variant = undefined;
    }
  }
  return { turn, variant, reportedModel, accountModels, staleProcess, notice, ...(noticeText ? { noticeText } : {}) };
}
