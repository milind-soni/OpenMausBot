// The model and level a Copilot session is to run, as the config options OpenMausBot's ACP runtime reads and sets.
import type { CopilotSession } from "@microsoft/copilot-sdk";
import { addOwnModel, switchModel, type CompanyModel, type ModelCatalogue, type ModelChoice } from "./models.ts";
import { BridgeError, within } from "./sdk.ts";

const PROVIDER_WAIT_MS = 30_000;

interface Option { id: string; label: string }

export function selectOption(id: string, category: string, currentValue: string, options: readonly Option[]) {
  return { type: "select", id, name: id, category, currentValue, options: options.map((option) => ({ value: option.id, name: option.label })) };
}

export class ModelSelection {
  readonly #models: ModelCatalogue;
  #choice: ModelChoice;
  #level: string | undefined;
  #session: CopilotSession | null = null;
  /** The choice and level the session runs; null once Copilot changed them by itself. */
  #applied: string | null = null;
  readonly #added = new Set<string>();

  constructor(models: ModelCatalogue) {
    this.#models = models;
    this.#choice = models.usual;
  }

  /** Whether the chosen model is the person's own, which needs no GitHub account. */
  get own(): boolean {
    return this.#choice.own === true;
  }

  get options(): unknown[] {
    const { choices, usual } = this.#models;
    const { levels } = this.#choice;
    const level = this.#level;
    return [
      // With no model known there is nothing to offer, but one picked by name is still confirmed.
      ...(choices.length || this.#choice !== usual
        ? [selectOption("model", "model", this.#choice.id, choices.includes(this.#choice) ? choices : [this.#choice, ...choices])] : []),
      ...(levels.length || level
        ? [selectOption("reasoning_effort", "thought_level", level ?? this.#choice.defaultLevel ?? "", !level || levels.some(({ id }) => id === level) ? levels : [...levels, { id: level, label: level }])] : []),
    ];
  }

  pick(id: string): void {
    const choice = this.#models.choices.find((candidate) => candidate.id === id);
    if (!choice && !this.#models.unlisted) throw new BridgeError(-32602, `GitHub Copilot does not offer the model ${id}.`);
    if (id === this.#choice.id) return;
    this.#choice = choice ?? { id, modelId: id, label: id, contextTier: "default", levels: [], images: true };
    this.#level = undefined;
  }

  pickLevel(level: string): void {
    if (!this.#models.unlisted && !this.#choice.levels.some(({ id }) => id === level)) throw new BridgeError(-32602, `${this.#choice.label} has no level ${level}.`);
    this.#level = level;
  }

  /** Copilot runs another model by itself: the next turn picks this one again. */
  forget(): void {
    this.#applied = null;
  }

  async apply(session: CopilotSession, company: () => Promise<CompanyModel>): Promise<void> {
    if (session !== this.#session) {
      this.#session = session;
      this.#applied = null;
      this.#added.clear();
    }
    const wanted = JSON.stringify([this.#choice.id, this.#level]);
    if (wanted === this.#applied) return;
    if (this.#choice.own) await within(addOwnModel(session, this.#models.own, this.#choice.id, this.#added), PROVIDER_WAIT_MS, `${this.#choice.label} did not answer.`);
    await switchModel(session, this.#choice, this.#level, await company());
    this.#applied = wanted;
  }

  /** The picker's name for one of Copilot's own model ids. */
  label(modelId: string): string {
    return this.#models.choices.find((choice) => choice.modelId === modelId)?.label ?? modelId;
  }
}
