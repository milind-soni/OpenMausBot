import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activeLocale, loadLocale, setLocale, t } from "./i18n";
import {
  assembleComposerSlashCommands,
  composerSlashTrigger,
  goalTextFromComposer,
  initialSlashCommandIndex,
  scheduleTextFromComposer,
  replaceComposerSlashTrigger,
  sessionSlashCommands,
  skillSlashCommands,
  slashCommandMatches,
  newThreadPrompt,
  threadCommandFromComposer,
  sideQuestionFromComposer, SIDE_QUESTION_ALIASES,
  builtInCommandText,
} from "./composer-commands";
import { enabledSlashSkills, sharedSlashSkills } from "./use-slash-skills";

describe("composer slash commands", () => {
  it("opens command search for the unfinished slash token at the caret", () => {
    expect(composerSlashTrigger("/", 1)).toEqual({ query: "", start: 0, end: 1 });
    expect(composerSlashTrigger("/go", 3)).toEqual({ query: "go", start: 0, end: 3 });
    expect(composerSlashTrigger("/goal write", 11)).toBeNull();
  });

  it("opens command search for a slash token later in the message", () => {
    expect(composerSlashTrigger("hello /go", 9)).toEqual({ query: "go", start: 6, end: 9 });
    expect(composerSlashTrigger("first line\n/", 12)).toEqual({ query: "", start: 11, end: 12 });
    expect(composerSlashTrigger("use /stand later", 10)).toEqual({ query: "stand", start: 4, end: 10 });
    expect(composerSlashTrigger("a/b", 3)).toBeNull();
    expect(composerSlashTrigger("see http://x/", 13)).toBeNull();
    expect(
      replaceComposerSlashTrigger("use /stand later", { query: "stand", start: 4, end: 10 }, "/standup "),
    ).toEqual({ text: "use /standup  later", caret: 13 });
  });

  it("does not open inside code, and opens again after it", () => {
    expect(composerSlashTrigger("```\n/st", 7)).toBeNull();
    expect(composerSlashTrigger("`a /st` b", 6)).toBeNull();
    expect(composerSlashTrigger("```\nx\n```\n/st", 13)).toEqual({ query: "st", start: 10, end: 13 });
  });

  describe("localized search", () => {
    let previousLocale: string;
    beforeEach(() => { previousLocale = activeLocale(); });
    afterEach(() => { setLocale(previousLocale); });

    it.each([["zh", "让这"], ["zh-tw", "讓這"]])("finds the translated goal description for %s without translating the command", async (locale, query) => {
      expect(await loadLocale(locale)).toBe(locale);
      const text = `/${query}`;
      const trigger = composerSlashTrigger(text, text.length);
      expect(trigger).toEqual({ query, start: 0, end: text.length });
      expect(slashCommandMatches({ kind: "command", id: "goal", label: "/goal", description: t("composer.command.goalBotDesc") }, trigger!.query)).toBe(true);
      expect(goalTextFromComposer(text)).toBeNull();
      expect(skillSlashCommands([{ name: query, description: "Not an executable skill name" }])).toEqual([]);
    });

    it("keeps localized queries out of URLs and code", () => {
      expect(composerSlashTrigger("https://host/让这", 15)).toBeNull();
      expect(composerSlashTrigger("```\n/讓這", 7)).toBeNull();
      expect(composerSlashTrigger("`a /让这`", 6)).toBeNull();
    });
  });

  it("replaces the active token without losing text after the caret", () => {
    expect(
      replaceComposerSlashTrigger("/go later", { query: "go", start: 0, end: 3 }, ""),
    ).toEqual({ text: " later", caret: 0 });
    expect(
      replaceComposerSlashTrigger("/se", { query: "se", start: 0, end: 3 }, "/setup "),
    ).toEqual({ text: "/setup ", caret: 7 });
  });

  it("turns a manually typed goal command into a goal request", () => {
    expect(goalTextFromComposer("/goal ship the release")).toBe("ship the release");
    expect(goalTextFromComposer("/GOAL\n  investigate the failure")).toBe(
      "investigate the failure",
    );
    expect(goalTextFromComposer("/goalie says hello")).toBeNull();
    expect(goalTextFromComposer("discuss /goal later")).toBeNull();
  });

  it("reads a scheduled room message command without treating lookalikes as commands", () => {
    expect(scheduleTextFromComposer("/schedule")).toBe("");
    expect(scheduleTextFromComposer("/SCHEDULE\n@everyone share the plan")).toBe("@everyone share the plan");
    expect(scheduleTextFromComposer("/scheduled hello")).toBeNull();
    expect(scheduleTextFromComposer("please /schedule hello")).toBeNull();
  });

  it("reads a whole /archive or /delete as a command on the conversation", () => {
    expect(threadCommandFromComposer("/archive")).toBe("archive");
    expect(threadCommandFromComposer("/ARCHIVE  ")).toBe("archive");
    expect(threadCommandFromComposer("/delete")).toBe("delete");
    expect(threadCommandFromComposer("/archive this")).toBeNull();
    expect(threadCommandFromComposer("please /delete")).toBeNull();
    expect(threadCommandFromComposer("/deleted")).toBeNull();
    expect(threadCommandFromComposer("/new")).toBe("new");
    expect(threadCommandFromComposer("/NEW  ")).toBe("new");
    expect(threadCommandFromComposer("/new ship the notes")).toBe("new");
    expect(newThreadPrompt("/new ship the notes")).toBe("ship the notes");
    expect(newThreadPrompt("/new")).toBe("");
    expect(threadCommandFromComposer("/newer")).toBeNull();
    expect(threadCommandFromComposer("please /new")).toBeNull();
  });

  it("opens on a skill name with digits", () => {
    expect(composerSlashTrigger("/weekly-2", 9)).toEqual({ query: "weekly-2", start: 0, end: 9 });
  });

  it("lists enabled skills as rows after the built-ins, never shadowing one", () => {
    const rows = skillSlashCommands([
      { name: "standup", description: "Writes the weekly standup note." },
      { name: "goal", description: "A skill that happens to be called goal." },
      { name: "release-notes", description: "Drafts release notes." },
    ]);
    expect(rows).toEqual([
      { kind: "skill", id: "release-notes", label: "/release-notes", description: "Drafts release notes." },
      { kind: "skill", id: "standup", label: "/standup", description: "Writes the weekly standup note." },
    ]);
    expect(slashCommandMatches(rows[1]!, "sta")).toBe(true);
    expect(slashCommandMatches(rows[1]!, "WEEKLY")).toBe(true);
    expect(slashCommandMatches(rows[1]!, "release")).toBe(false);
    expect(
      replaceComposerSlashTrigger("/sta", { query: "sta", start: 0, end: 4 }, `${rows[1]!.label} `),
    ).toEqual({ text: "/standup ", caret: 9 });
  });

  it("finds a skill by any word of its hyphenated name, not only the start", () => {
    const help = { kind: "skill", id: "poteto-help", label: "/poteto-help", description: "Guides setup." } as const;
    const pr = { kind: "skill", id: "hbu-pr-babysit", label: "/hbu-pr-babysit", description: "Watches a merge request." } as const;
    expect(slashCommandMatches(help, "help")).toBe(true);
    expect(slashCommandMatches(help, "HE")).toBe(true);
    expect(slashCommandMatches(help, "poteto-help")).toBe(true);
    expect(slashCommandMatches(pr, "pr")).toBe(true);
    expect(slashCommandMatches(pr, "bab")).toBe(true);
    expect(slashCommandMatches(help, "eto")).toBe(false);
    expect(slashCommandMatches(help, "zzz")).toBe(false);
    expect(slashCommandMatches({ kind: "command", id: "goal", label: "/goal", description: "Starts a new plan" }, "oal")).toBe(false);
  });

  it("matches every skill whose name has the word, once each", () => {
    const skills = skillSlashCommands([
      { name: "poteto-help", description: "Guides setup." },
      { name: "help", description: "Answers a question." },
    ]);
    const matches = skills.filter((row) => slashCommandMatches(row, "help"));
    expect(matches.map((row) => row.id)).toEqual(["help", "poteto-help"]);
  });

  it("reads only enabled, named skills from the skills listing", () => {
    expect(enabledSlashSkills({ skills: [
      { name: "standup", description: "Writes the note.", enabled: true },
      { name: "draft", description: "Off for now.", enabled: false },
      { name: 7, description: "broken", enabled: true },
      { name: "bare", enabled: true },
    ] })).toEqual([
      { name: "standup", description: "Writes the note." },
      { name: "bare", description: "" },
    ]);
    expect(enabledSlashSkills(null)).toEqual([]);
  });
});

describe("swarm", () => {
  it("leaves /swarm in the composer for the person to finish, and /goal only flips the mode", () => {
    expect(builtInCommandText("swarm")).toBe("/swarm ");
    expect(builtInCommandText("setup")).toBe("/setup ");
    expect(builtInCommandText("archive")).toBe("/archive ");
    expect(builtInCommandText("delete")).toBe("/delete ");
    expect(builtInCommandText("new")).toBe("/new ");
    expect(builtInCommandText("goal")).toBe("");
    expect(builtInCommandText("schedule")).toBe("/schedule ");
    expect(builtInCommandText("btw")).toBe("/btw ");
  });

  it("reads /btw and its /byb alias as a side question, keeping the whole question", () => {
    expect(sideQuestionFromComposer("/btw what does staging mean?")).toBe("what does staging mean?");
    expect(sideQuestionFromComposer("/BYB  two\nlines ")).toBe("two\nlines");
    expect(sideQuestionFromComposer("/btw")).toBe("");
    expect(sideQuestionFromComposer("/btw   ")).toBe("");
    for (const text of ["/btwx hi", "hi /btw there", " /btw hi", "/by hi", "/fork"]) expect(sideQuestionFromComposer(text)).toBeNull();
  });

  it("finds /btw by its alias in the / menu", () => {
    const btw = { kind: "command", id: "btw", label: "/btw", description: "Ask a side question", aliases: SIDE_QUESTION_ALIASES } as const;
    expect(slashCommandMatches(btw, "by")).toBe(true);
    expect(slashCommandMatches(btw, "bt")).toBe(true);
    expect(slashCommandMatches(btw, "fo")).toBe(false);
  });
});

describe("sharedSlashSkills", () => {
  it("keeps only the skills every bot in a room has, in the first bot's order", () => {
    const standup = { name: "standup", description: "Writes the standup." };
    const release = { name: "release", description: "Prepares a release." };
    const notes = { name: "notes", description: "Takes notes." };
    expect(sharedSlashSkills([[standup, release, notes], [notes, { ...standup, description: "Other text." }], [standup, notes]])).toEqual([standup, notes]);
    expect(sharedSlashSkills([[standup], []])).toEqual([]);
    expect(sharedSlashSkills([])).toEqual([]);
  });
});

describe("session slash commands and collision handling", () => {
  const ANTIGRAVITY_COMMANDS = [
    { name: "goal", description: "Single-turn goal" },
    { name: "boost", description: "Deep reasoning mode", input: { hint: "task" } },
    { name: "swarm", description: "Shared-board swarm" },
    { name: "burst", description: "Legacy burst alias" },
    { name: "teamwork", description: "Multi-agent teamwork", input: { hint: "goal" } },
    { name: "run-workflow", description: "Run a workflow script", input: { hint: "script" } },
    { name: "plan", description: "Plan before coding" },
    { name: "grill-me", description: "Interactive design interview" },
    { name: "compact", description: "Compact context" },
    { name: "new", description: "New conversation" },
    { name: "schedule", description: "Schedule a task" },
    { name: "browser", description: "Browse the web" },
    { name: "learn", description: "Persist a learned rule" },
    { name: "usage", description: "Show usage summary" },
    { name: "byb", description: "Collides with /btw alias" },
    { name: "openmausbot-agy", description: "Staged enabled skill echoed by agent" },
  ];

  it("deduplicates active built-ins, aliases, burst, /new, and enabled skills in 1:1 chats while surfacing non-colliding AI commands", () => {
    const rows = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: true,
      canFork: true,
      canSide: true,
      canRefine: true,
      threadCommands: [
        { kind: "command", id: "new", label: "/new", description: "Start a new conversation" },
        { kind: "command", id: "archive", label: "/archive", description: "Archive" },
        { kind: "command", id: "delete", label: "/delete", description: "Delete" },
        { kind: "command", id: "compact", label: "/compact", description: "Compact" },
        { kind: "command", id: "context", label: "/context", description: "Context" },
      ],
      skills: [{ name: "openmausbot-agy", description: "Staged skill" }],
      sessionCommands: ANTIGRAVITY_COMMANDS,
    });

    const sessionIds = rows.filter((row) => row.kind === "session").map((row) => row.id);
    expect(sessionIds).toEqual([
      "boost",
      "teamwork",
      "run-workflow",
      "plan",
      "grill-me",
      "schedule",
      "browser",
      "learn",
      "usage",
    ]);
    expect(rows.filter((row) => row.kind === "skill").map((row) => row.id)).toEqual(["openmausbot-agy"]);
  });

  it("hides session commands in multi-bot rooms and mid-message", () => {
    const inRoom = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: true,
      isDm: false,
      supportsAgents: true,
      canFork: false,
      canSide: true,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands: ANTIGRAVITY_COMMANDS,
    });
    expect(inRoom.some((row) => row.kind === "session")).toBe(false);

    const midMessage = assembleComposerSlashCommands({
      query: "boost",
      atStart: false,
      inGroup: false,
      isDm: false,
      supportsAgents: true,
      canFork: false,
      canSide: true,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands: ANTIGRAVITY_COMMANDS,
    });
    expect(midMessage.some((row) => row.kind === "session")).toBe(false);
  });

  it("supports hyphen-word prefix search and keeps sections contiguous on exact matches", () => {
    const workflow = assembleComposerSlashCommands({
      query: "workflow",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands: ANTIGRAVITY_COMMANDS,
    });
    expect(workflow.map((row) => row.label)).toEqual(["/run-workflow"]);

    const me = assembleComposerSlashCommands({
      query: "me",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands: ANTIGRAVITY_COMMANDS,
    });
    expect(me.filter((row) => row.kind === "session").map((row) => row.label)).toEqual(["/grill-me"]);

    // Exact match within a section must not split or repeat section kinds.
    const sections = assembleComposerSlashCommands({
      query: "plan",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [{ name: "plan-review", description: "Review a plan" }],
      sessionCommands: [
        { name: "plan-draft", description: "Draft plan" },
        { name: "plan", description: "Plan steps" },
      ],
    });
    const kinds = sections.map((row) => row.kind);
    const transitions = kinds.filter((kind, i) => i === 0 || kinds[i - 1] !== kind);
    expect(new Set(transitions).size).toBe(transitions.length);
    expect(sections.filter((row) => row.kind === "session").map((row) => row.id)).toEqual(["plan", "plan-draft"]);
  });

  it("maps input hints onto session slash command entries", () => {
    expect(sessionSlashCommands([
      { name: "boost", description: "Deep mode", input: { hint: "task" } },
      { name: "usage", description: "Usage" },
    ])).toEqual([
      { kind: "session", id: "boost", label: "/boost", description: "Deep mode", hint: "task" },
      { kind: "session", id: "usage", label: "/usage", description: "Usage" },
    ]);
  });

  it("reserves only offered skillRows so skills filtered out by offersSkillCommand do not suppress session commands", () => {
    const rows = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [
        { name: "schedule", description: "Filtered out by BUILT_IN_SLASH_COMMANDS" },
        { name: "my_tool", description: "Filtered out by isSkillName (underscore)" },
        { name: "offered-skill", description: "Valid offered skill" },
      ],
      sessionCommands: [
        { name: "schedule", description: "Agent schedule command" },
        { name: "my_tool", description: "Agent underscore command" },
        { name: "offered-skill", description: "Collides with offered skill" },
      ],
    });
    expect(rows.filter((row) => row.kind === "skill").map((row) => row.id)).toEqual(["offered-skill"]);
    expect(rows.filter((row) => row.kind === "session").map((row) => row.id)).toEqual(["schedule", "my_tool"]);
  });

  it("preserves /chat at start and mid-message while reserving /chat against colliding ACP session commands", () => {
    const chatCommand = { kind: "command" as const, id: "chat" as const, label: "/chat" as const, description: "Add another chat as context" };
    const atStart = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      chatCommand,
      skills: [],
      sessionCommands: [
        { name: "chat", description: "Colliding agent chat command" },
        { name: "boost", description: "Deep reasoning mode" },
      ],
    });
    expect(atStart.filter((row) => row.kind === "command").map((row) => row.id)).toEqual(["goal", "chat"]);
    expect(atStart.filter((row) => row.kind === "session").map((row) => row.id)).toEqual(["boost"]);

    const midMessage = assembleComposerSlashCommands({
      query: "ch",
      atStart: false,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      chatCommand,
      skills: [{ name: "check", description: "Run checks" }],
      sessionCommands: [{ name: "chat", description: "Colliding agent chat command" }, { name: "check-deep", description: "Deep check" }],
    });
    expect(midMessage.map((row) => `${row.kind}:${row.id}`)).toEqual(["command:chat", "skill:check"]);

    const withoutOtherChats = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      chatCommand: null,
      skills: [],
      sessionCommands: [
        { name: "chat", description: "Colliding agent chat command" },
        { name: "boost", description: "Deep reasoning mode" },
      ],
    });
    expect(withoutOtherChats.filter((row) => row.kind === "session").map((row) => row.id)).toEqual(["boost"]);
  });

  it("picks an exact ID or alias match across sections while keeping section order", () => {
    const jobRows = assembleComposerSlashCommands({
      query: "job",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: true,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [{ name: "job", description: "Run a custom job" }],
    });
    expect(jobRows.map((row) => row.label)).toEqual(["/swarm", "/job"]);
    expect(initialSlashCommandIndex(jobRows, "job")).toBe(1);
    expect(initialSlashCommandIndex(jobRows, "JOB")).toBe(1);
    expect(initialSlashCommandIndex(jobRows, "jo")).toBe(0);
    expect(initialSlashCommandIndex(jobRows, "")).toBe(0);
    expect(initialSlashCommandIndex([], "job")).toBe(0);

    const sessionJobRows = assembleComposerSlashCommands({
      query: "job",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: true,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands: [{ name: "job", description: "Agent job command" }],
    });
    expect(sessionJobRows.map((row) => row.label)).toEqual(["/swarm", "/job"]);
    expect(initialSlashCommandIndex(sessionJobRows, "job")).toBe(1);

    const aliasRows = assembleComposerSlashCommands({
      query: "side",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: true,
      canFork: false,
      canSide: true,
      canRefine: false,
      threadCommands: [],
      skills: [{ name: "side-note", description: "Take a side note" }],
    });
    const btwIndex = aliasRows.findIndex((row) => row.id === "btw");
    expect(btwIndex).toBeGreaterThanOrEqual(0);
    expect(initialSlashCommandIndex(aliasRows, "side")).toBe(btwIndex);
  });

  it("hides engine-advertised /btw and its aliases when side questions are unavailable and lets built-in /btw win when available", () => {
    const sessionCommands = [
      { name: "btw", description: "Engine side note" },
      { name: "BYB", description: "Engine alias collision" },
      { name: "boost", description: "Deep reasoning mode" },
    ];
    const unavailable = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands,
    });
    expect(unavailable.some((row) => row.id.toLowerCase() === "btw" || row.id.toLowerCase() === "byb")).toBe(false);
    expect(unavailable.filter((row) => row.kind === "session").map((row) => row.id)).toEqual(["boost"]);

    const available = assembleComposerSlashCommands({
      query: "",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: true,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands,
    });
    expect(available.filter((row) => row.id.toLowerCase() === "btw")).toEqual([
      expect.objectContaining({ kind: "command", id: "btw", label: "/btw" }),
    ]);
    expect(available.filter((row) => row.kind === "session").map((row) => row.id)).toEqual(["boost"]);
  });

  it("retains dotted engine command candidates when typing /my. in the slash picker", () => {
    const trigger = composerSlashTrigger("/my.", 4);
    expect(trigger).toEqual({ query: "my.", start: 0, end: 4 });
    const sessionCommands = [
      { name: "my.cmd", description: "Run dotted command" },
      { name: "boost", description: "Deep reasoning mode" },
    ];
    const rows = assembleComposerSlashCommands({
      query: trigger!.query,
      atStart: trigger!.start === 0,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands,
    });
    expect(rows.map((row) => `${row.kind}:${row.id}`)).toEqual(["session:my.cmd"]);

    const segmentRows = assembleComposerSlashCommands({
      query: "cmd",
      atStart: true,
      inGroup: false,
      isDm: false,
      supportsAgents: false,
      canFork: false,
      canSide: false,
      canRefine: false,
      threadCommands: [],
      skills: [],
      sessionCommands,
    });
    expect(segmentRows.map((row) => `${row.kind}:${row.id}`)).toEqual(["session:my.cmd"]);
  });
});
