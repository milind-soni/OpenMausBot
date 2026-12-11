import { z } from "zod";

/** Tier-1 behavior eval fixtures. Scenarios are pure data and never contain
 * code, so a fixture cannot reach around the harness under test. */

export const scriptedToolCallSchema = z.object({
  /** Defaults to coordinate_bots, the fixture's workhorse. */
  tool: z.string().optional(),
  arguments: z.record(z.string(), z.unknown()).default({}),
  /** The scripted model asks for something the harness refuses. */
  expectError: z.boolean().optional(),
});

export const scriptedTurnSchema = z.object({
  /** Tool calls the scripted model makes, in order. */
  steps: z.array(scriptedToolCallSchema).optional(),
  /** The text the model answers with once its steps (and gate) are done. */
  reply: z.string().optional(),
  /** Hold the turn open until the named gate file exists. This is how a
   * scenario keeps a bot deterministically busy without timing sleeps. */
  gate: z.string().optional(),
  delayMs: z.number().optional(),
  fail: z.boolean().optional(),
});

/** A fixture skill: the user-skill manifest plus the SKILL.md body. User skills
 * hot-load every turn, so later sends in the same run see it. */
export const fixtureSkillSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  defaultEnabled: z.boolean().default(true),
  triggerTerms: z.array(z.string()).min(1),
  requiredCapabilities: z.array(z.string()).default([]),
  skillMd: z.string(),
});

export const scenarioBotSchema = z.object({
  /** Referenced from steps and scripted arguments as "@key". */
  key: z.string(),
  name: z.string(),
  section: z.string().optional(),
  chiefOfStaff: z.boolean().optional(),
  managedSections: z.array(z.string()).optional(),
  acknowledgePeerScope: z.boolean().optional(),
  computer: z.enum(["vm", "browser", "off"]).optional(),
  browser: z.boolean().optional(),
  /** The scripted turns this bot replays, in order. */
  turns: z.array(scriptedTurnSchema),
});

export const stepSchema = z.discriminatedUnion("kind", [
  /** `thread`: a chat a newThread step opened; the bot's active chat otherwise. */
  z.object({ kind: z.literal("send"), bot: z.string(), text: z.string(), thread: z.string().optional() }),
  /** Opens a fresh chat with the bot, named `thread` for later sends and assertions. */
  z.object({ kind: z.literal("newThread"), bot: z.string(), thread: z.string() }),
  /** Saves the bot's SKILL.md of that name (null when it has none) and its MEMORY.md as an observation. */
  z.object({ kind: z.literal("readSkillState"), bot: z.string(), skill: z.string(), saveAs: z.string() }),
  /** A shared skills library entry on for every bot, written where the server reads its library. */
  z.object({ kind: z.literal("installLibrarySkill"), name: z.string(), description: z.string(), body: z.string() }),
  /** The skills library's use counts (usage.json), saved as an observation. */
  z.object({ kind: z.literal("readSkillUsage"), saveAs: z.string() }),
  z.object({ kind: z.literal("waitForTurns"), bot: z.string(), count: z.number().int(), timeoutMs: z.number().optional() }),
  z.object({ kind: z.literal("waitForNodeStatus"), bot: z.string(), status: z.string(), timeoutMs: z.number().optional() }),
  z.object({ kind: z.literal("waitForBusy"), bot: z.string(), busy: z.boolean(), timeoutMs: z.number().optional() }),
  z.object({ kind: z.literal("waitForActivity"), bot: z.string(), namePrefix: z.string(), timeoutMs: z.number().optional() }),
  z.object({ kind: z.literal("createRoutine"), routine: z.string(), bot: z.string(), prompt: z.string() }),
  z.object({ kind: z.literal("runRoutine"), routine: z.string() }),
  z.object({ kind: z.literal("snapshotRoutineRun"), routine: z.string(), saveAs: z.string() }),
  z.object({ kind: z.literal("waitForRoutineRun"), routine: z.string(), status: z.string(), timeoutMs: z.number().optional() }),
  z.object({ kind: z.literal("writeGate"), gate: z.string() }),
  /** Materializes a fixture skill as a user skill under the world's data dir. */
  z.object({ kind: z.literal("installSkill"), skill: fixtureSkillSchema }),
  /** Applied before the first turn: pins admission preconditions (for
   * example threads.maxConcurrentPerBot) the scenario's behavior needs. */
  z.object({ kind: z.literal("setConfig"), config: z.record(z.string(), z.unknown()) }),
  /** Replaces a bot's library skill assignments wholesale (the Skills
   * surface's PUT), so a scenario can prove an assignment change alters
   * what the next turn sees. */
  z.object({ kind: z.literal("setSkillAssignment"), bot: z.string(), skills: z.array(z.string()) }),
  z.object({ kind: z.literal("setVmState"), state: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal("consumeDump"), timeoutMs: z.number().optional() }),
  z.object({ kind: z.literal("captureComputer"), bot: z.string() }),
  z.object({ kind: z.literal("pollComputerGate"), bot: z.string(), saveAs: z.string() }),
]);

export const assertionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sendNotQueued"), bot: z.string() }),
  z.object({ kind: z.literal("toolCalls"), bot: z.string(), equals: z.array(scriptedToolCallSchema) }),
  /** Ordered tool names for one bot, ignoring arguments: the golden-thread
   * trace shape, and the live tier's argument-agnostic invariant. */
  z.object({ kind: z.literal("toolNames"), bot: z.string(), equals: z.array(z.string()) }),
  z.object({ kind: z.literal("turnOrder"), bots: z.array(z.string()) }),
  /** Model-visible instructions, including Claude's leading volatile-update reminder. */
  z.object({ kind: z.literal("instructionsInclude"), bot: z.string(), turn: z.number().int(), includes: z.string() }),
  z.object({ kind: z.literal("systemPromptIncludes"), bot: z.string(), turn: z.number().int(), includes: z.string() }),
  z.object({ kind: z.literal("systemPromptOmits"), bot: z.string(), turn: z.number().int(), omits: z.string() }),
  z.object({ kind: z.literal("promptIncludes"), bot: z.string(), turn: z.number().int(), includes: z.string() }),
  z.object({
    kind: z.literal("handoffTree"),
    equals: z.array(z.object({ bot: z.string(), status: z.string(), hasParent: z.boolean().optional() })),
  }),
  z.object({ kind: z.literal("transcriptIncludes"), bot: z.string(), thread: z.enum(["active", "node"]), text: z.string() }),
  z.object({
    kind: z.literal("gateAnswer"),
    of: z.string(),
    held: z.boolean().optional(),
    blockedReasonIncludes: z.string().optional(),
    blockedReasonOmits: z.string().optional(),
    /** Pins the HTTP status a saved gate observation answered with, for
     * answers whose failure mode is the status itself (a revoked bridge
     * capability answers 401 with no held or blockedReason body). */
    httpStatus: z.number().int().optional(),
  }),
  z.object({ kind: z.literal("routineRunSnapshot"), of: z.string(), status: z.string(), deferred: z.boolean() }),
  z.object({ kind: z.literal("activitySeen"), bot: z.string(), namePrefix: z.string() }),
  /** A readSkillUsage observation: the library skill was counted as used (or not). */
  z.object({ kind: z.literal("skillUsed"), of: z.string(), skill: z.string(), used: z.boolean() }),
  z.object({ kind: z.literal("noActivityPrefix"), bot: z.string(), prefix: z.string() }),
  /** Pins how many activities with a prefix were recorded. The snapshot merges
   * proven waitForActivity prefixes into the list, so a scenario pinning an
   * exact count must not also waitForActivity on the same prefix. */
  z.object({ kind: z.literal("activityCount"), bot: z.string(), prefix: z.string(), count: z.number().int() }),
  /** One call to `tool` in that turn has every `fields` value, and its `argument` text holds every `includes` (any case). */
  z.object({
    kind: z.literal("toolCallIncludes"), bot: z.string(), turn: z.number().int(), tool: z.string(),
    fields: z.record(z.string(), z.unknown()).default({}), argument: z.string().optional(), includes: z.array(z.string()).default([]),
  }),
  /** No call to `tool`, in that turn or in any. */
  z.object({ kind: z.literal("toolAbsent"), bot: z.string(), turn: z.number().int().optional(), tool: z.string() }),
  /** The tools the turn's engine was listed include these. */
  z.object({ kind: z.literal("toolListed"), bot: z.string(), turn: z.number().int(), tools: z.array(z.string()).min(1) }),
  /** A readSkillState observation: its skill or memory text holds every `includes` (in that order with inOrder) and no `omits`, any case. */
  z.object({
    kind: z.literal("stateIncludes"), of: z.string(), field: z.enum(["skill", "memory"]),
    includes: z.array(z.string()).default([]), inOrder: z.boolean().optional(), omits: z.array(z.string()).default([]),
  }),
  /** The bot's last reply in each named chat has these section headings in this order, `last` as its final heading, and in
   * `items.section` at least one list item, each matching every pattern. With `expect: "absent"` the reply must instead lack
   * at least one of `sections` (a chat the format does not apply to). */
  z.object({
    kind: z.literal("replyFormat"), bot: z.string(), threads: z.array(z.string()).min(1), sections: z.array(z.string()).min(1),
    expect: z.enum(["kept", "absent"]).optional(),
    last: z.string().optional(), items: z.object({ section: z.string(), patterns: z.array(z.string()).min(1) }).optional(),
  }),
]);

export const scenarioSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** One sentence stating the behavior this scenario pins. */
  behavior: z.string(),
  issue: z.number().optional(),
  world: z.enum(["coordination", "localVm"]),
  /** Gate keys the scenario uses; the runner materializes each as a file. */
  gates: z.array(z.string()).default([]),
  /** Library skills the runner installs before any turn (approved, as a
   * reviewed import would be), under features.skillsLibrary. */
  librarySkills: z.array(z.object({ name: z.string(), instructions: z.string() })).default([]),
  bots: z.array(scenarioBotSchema),
  steps: z.array(stepSchema),
  assertions: z.array(assertionSchema),
  /** Present when a tier-2 redactor produced this fixture from a real
   * thread export; pins the pipeline version that must reproduce it. */
  golden: z.object({ from: z.literal("redacted-thread"), redactor: z.number().int() }).optional(),
});

export type ScriptedToolCall = z.infer<typeof scriptedToolCallSchema>;
export type ScriptedTurn = z.infer<typeof scriptedTurnSchema>;
export type FixtureSkill = z.infer<typeof fixtureSkillSchema>;
export type ScenarioBot = z.infer<typeof scenarioBotSchema>;
export type Step = z.infer<typeof stepSchema>;
export type Assertion = z.infer<typeof assertionSchema>;
export type Scenario = z.infer<typeof scenarioSchema>;
