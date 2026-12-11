import { existsSync, readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";
import type { RuleSignalKind } from "./memory-capture.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Message } from "./store.ts";

export interface MissedRule { kind: RuleSignalKind; task: string; evidence: string; at: number; shown: number }

export const MAX_MISSED_RULES = 3;
export const MISSED_RULE_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_SHOWS = 2;

/** Rules the person stated that the bot did not record in a skill; the next 1:1 turn reminds it, a couple of times at most. */
export function createMissedRules(opts: { path: string; held: (botId: string, evidence: string) => boolean; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const read = (): Record<string, MissedRule[]> => {
    try {
      const all: unknown = existsSync(opts.path) ? JSON.parse(readFileSync(opts.path, "utf8")) : {};
      if (!all || typeof all !== "object" || Array.isArray(all)) return {};
      return Object.fromEntries(Object.entries(all).map(([botId, rules]) => [botId, Array.isArray(rules)
        ? rules.filter((rule): rule is MissedRule => typeof rule?.task === "string" && typeof rule.evidence === "string") : []]));
    } catch { return {}; }
  };
  const write = (all: Record<string, MissedRule[]>) => writeFileAtomic(opts.path, JSON.stringify(all), { mode: 0o600 });
  const save = (all: Record<string, MissedRule[]>, botId: string, rules: MissedRule[]) => {
    if (rules.length) all[botId] = rules; else delete all[botId];
    write(all);
  };
  return {
    add(botId: string, rule: Pick<MissedRule, "kind" | "task" | "evidence">): void {
      const all = read();
      const evidence = redactSecretsInText(rule.evidence, botId);
      const rules = all[botId] ?? [];
      if (rules.some((have) => have.evidence === evidence)) return;
      save(all, botId, [...rules, { kind: rule.kind, task: redactSecretsInText(rule.task, botId), evidence, at: now(), shown: 0 }].slice(-MAX_MISSED_RULES));
    },
    note(botId: string): string {
      const all = read();
      const rules = (all[botId] ?? []).filter((rule) => now() - rule.at < MISSED_RULE_TTL_MS && rule.shown < MAX_SHOWS && !opts.held(botId, rule.evidence));
      if (!rules.length) {
        if (all[botId]) save(all, botId, []);
        return "";
      }
      save(all, botId, rules.map((rule) => ({ ...rule, shown: rule.shown + 1 })));
      return [
        "Earlier the person told you how to do a kind of task, and none of your skills holds it yet. Before you answer, record it the way your skill rules say (patch that task's learned skill, or create one with person_rules true), then carry on. Their words:",
        ...rules.map((rule) => `- ${rule.task}: "${rule.evidence}"`),
      ].join("\n");
    },
    dropBot(botId: string): void {
      const all = read();
      if (all[botId]) { delete all[botId]; write(all); }
    },
  };
}

/** Skill cards carry no turnId, so a card counts by place: from the person's line before the first reply of these turns to their next line after the last. */
export function skillCardInTurns(path: readonly Message[], turnIds: readonly string[], botId: string): boolean {
  const reply = (message: Message) => message.role === "bot" && message.kind === "text" && message.turnId !== undefined && turnIds.includes(message.turnId);
  const personLine = (message: Message) => message.role === "user" && message.kind === "text";
  const first = path.findIndex(reply), last = path.findLastIndex(reply);
  if (first < 0) return false;
  const next = path.findIndex((message, i) => i > last && personLine(message));
  return path.slice(Math.max(path.slice(0, first).findLastIndex(personLine), 0), next < 0 ? path.length : next)
    .some((message) => message.card?.skillRequest?.botId === botId || message.card?.skillBatch?.botId === botId);
}
