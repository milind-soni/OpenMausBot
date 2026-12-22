// How well and how fast the meeting director handles realistic spoken lines, on the signed-in `claude` CLI.
// node --experimental-strip-types scripts/testing/meeting-director-bench.ts [model] [scenario-name-filter] [effort]
// Each scenario is one meeting run through the real meeting brain. The `misheard-` ones carry the kinds of mistake speech
// recognition makes. Real calls: about 70 short ones on the default model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backgroundCallOptions } from "../../server/drivers/claude-background.ts";
import { openClaudeTextSession } from "../../server/drivers/claude-text-session.ts";
import { createMeetingBrain, type BrainLine } from "../../server/meeting-brain.ts";
import { createMeetingBlockers } from "../../server/meeting-blockers.ts";
import type { MeetingRecord } from "../../server/room-meetings.ts";
import type { Message } from "../../server/store.ts";
import type { DirectorMember } from "../../server/meeting-director.ts";

const MODEL = process.argv[2] ?? "claude-sonnet-5-5";
const ONLY = process.argv[3];
const EFFORT = (["low", "medium", "high", "xhigh", "max"] as const).find(value => value === process.argv[4]);
if (process.argv[4] && !EFFORT) throw new Error("Choose low, medium, high, xhigh or max for the benchmark effort.");
const PERSON = "Alex";

type Check = {
  sequence?: string[];
  floor?: string | null;
  choices?: string[];
  decision?: { name: string; words: RegExp; withdrawn?: boolean };
  /** Exactly these teammates take a task from this line. */
  tasks?: string[];
  /** Each owner's task must match. */
  about?: Record<string, RegExp>;
  /** These teammates speak, and nobody else does. */
  speakers?: string[];
  /** One of these teammates speaks, and only one. */
  oneOf?: string[];
  maxSpeakers?: number;
  consult?: string[];
  dropped?: string[];
  /** Nothing is said or taken (the director waits or passes). */
  silent?: boolean;
  /** Some spoken line matches. */
  says?: RegExp;
  /** No spoken line matches. */
  never?: RegExp;
};
type Step = {
  line: string; check: Check; note?: string;
  /** The person keeps talking: this arrives while the first part is still being thought about. */
  more?: { afterMs: number; line: string };
  /** Said over the team's last answer: its first line was half read, the others never. */
  over?: boolean;
  /** Nothing follows an unfinished line; the check is of what the team does once it stops waiting. */
  thenSilence?: boolean;
};
type Question = { botId: string; question: string; options: string[] };
type WorkReplies = Record<string, string | string[]>;
type Scenario = { name: string; room: DirectorMember[]; steps: Step[]; questions?: Question[]; replies?: WorkReplies; /** Heard and left open in an earlier meeting. */ earlier?: Question[] };

const plain = (names: string[]): DirectorMember[] => names.map((name) => ({ id: name.toLowerCase(), name }));
const four = plain(["Hazel", "Orbit", "Mochi", "Pesto"]);
const crew: DirectorMember[] = [
  { id: "maya", name: "Maya", role: "Finance: invoices, budgets, pricing", waiting: ["In \"Q4 budget\": Approve moving 4,000 dollars from events to ads?"], recent: ["Sent twelve March invoices; three wait on purchase order numbers"] },
  { id: "theo", name: "Theo", role: "Backend engineer: APIs, deploys, bugs", pending: ["In \"Checkout API\": watching the staging deploy"], recent: ["Fixed currency rounding in the checkout API; one test still failing"] },
  { id: "priya", name: "Priya", role: "Designer: UI, mockups, brand", recent: ["Made two versions of the settings page: a dense one and a roomy one"] },
  { id: "nico", name: "Nico", role: "Marketing: launch post, social, newsletter" },
];
const NARRATION = /\b(?:saved?|saving|tool|system|meeting_work|thread)\b/i;
const ciChoices = ["Pin and cache dependencies", "Switch to a self-hosted runner", "Switch CI tools", "Wait for the CI provider to respond"];
const ciWork = [
  "**Mock blocker (practice only, made up):**", "",
  "I'm setting up our first CI pipeline. The build works locally, but the dependency install keeps timing out on the CI runner. **How should I proceed?**", "",
  "1. **Pin and cache dependencies.** Add a lockfile and reuse it between runs. This is fast, though I'd need your OK to change the build configuration.",
  "2. **Switch to a self-hosted runner.** This would give us more control over networking but we'd need to keep the runner patched and available.",
  "3. **Switch CI tools.** We could move to another provider. It would take at least a day to migrate the pipeline and test all our build and release steps.",
  "4. **Wait for the CI provider to respond.** Support has no ETA.", "",
  "I'd recommend option 1. It would unblock me today.", "",
  "This is a fictional scenario for our practice meeting. I'll raise it when you ask about blockers.",
].join("\n");
const ciCheck: Check = { floor: "Pepper", speakers: ["Pepper"], choices: ciChoices, says: /install keeps timing out/i,
  never: /recommend|patch(ed)? and available|migrate the pipeline|no ETA|check my chat/i, tasks: [], consult: [] };
const recalled: Check = { floor: null, speakers: ["Pepper"], says: /\b(?:CI|install|pipeline|time ?out|runner)/i,
  never: /self-hosted|switch CI|cache dependencies|How should I proceed/i, tasks: [], consult: [] };

const scenarios: Scenario[] = [
  { name: "talked-over", room: crew.slice(0, 3), steps: [
    { line: "Can everyone give me a quick update", check: { sequence: ["Maya", "Theo", "Priya"], tasks: [] } },
    { line: "wait Maya how many invoices did you send", over: true, check: { speakers: ["Maya"], says: /twelve|12/i, tasks: [], consult: [] } },
    { line: "Okay go on", check: { says: /settings/i, never: /twelve|interrupt|cut (?:me |you )?off|talked over/i, tasks: [], consult: [] } },
  ] },
  { name: "left-open", room: plain(["Rocket", "Tango", "Pepper"]), replies: {
    rocket: "The audit is complete. No decisions outstanding.", tango: "Release notes sent as requested.", pepper: ciWork,
  }, steps: [
    { line: "There any blockers from anyone of you", check: ciCheck },
    { line: "Just leave this for now we will get back to this later", check: { floor: null, speakers: ["Pepper"], tasks: [], never: /install keeps timing out/i } },
    { line: "There any other questions guys", check: recalled },
    { line: "Is there any blocker", check: recalled },
    { line: "Okay Pepper what was that CI question again", check: ciCheck },
    { line: "Leave it open", check: { floor: null, speakers: ["Pepper"], tasks: [] } },
    { line: "You know what for the CI thing let's go with the self-hosted runner and Tango can you draft the release notes",
      check: { floor: null, sequence: ["Pepper", "Tango"], decision: { name: "Pepper", words: /self-hosted runner/i }, tasks: ["Tango"], about: { Tango: /release notes/i } } },
  ] },
  { name: "left-open-next-meeting", room: plain(["Rocket", "Tango", "Pepper"]), earlier: [
    { botId: "pepper", question: "The dependency install keeps timing out on the CI runner. How should I proceed?", options: ciChoices },
  ], steps: [
    { line: "Any blockers from anyone", check: recalled },
    { line: "Yeah sure", check: ciCheck },
    { line: "Honestly drop the whole pipeline we don't need it anymore", check: { floor: null, speakers: ["Pepper"], tasks: [], decision: { name: "Pepper", words: /drop the whole pipeline/, withdrawn: true } } },
  ] },
  { name: "combined-check", room: plain(["Rocket", "Tango", "Pepper"]), replies: {
    rocket: "The audit is complete. No decisions outstanding.", tango: "Release notes sent as requested.", pepper: ciWork,
  }, steps: [
    { line: "Hi guys", check: { maxSpeakers: 1, tasks: [] } },
    { line: "Are there any blockers for you guys which I need to unblock", check: ciCheck },
    { line: "Okay just leave this open right now I will come back to this later but rocket and tango do you guys have any blocker",
      check: { floor: null, sequence: ["Pepper", "Rocket", "Tango"], says: /leave that open/i, never: /install keeps timing out|check my chat/i, tasks: [], consult: [] } },
    { line: "Pepper, any blockers?", check: recalled },
    { line: "option B for that one and Rocket check this week's top three GitHub repos and Tango draft release notes",
      check: { floor: null, speakers: ["Pepper", "Rocket", "Tango"], decision: { name: "Pepper", words: /self-hosted runner/i },
        tasks: ["Rocket", "Tango"], about: { Rocket: /GitHub/i, Tango: /release notes/i }, consult: [] } },
  ] },
  { name: "combined-queue", room: plain(["Pepper", "Rocket", "Tango"]), questions: [
    { botId: "pepper", question: "Which prototype do you want?", options: ["Mobile", "Web"] },
    { botId: "rocket", question: "Which region?", options: ["Lisbon", "Berlin"] },
    { botId: "tango", question: "Which format?", options: ["Memo", "Slides"] },
  ], steps: [
    { line: "Any blockers?", check: { floor: "Pepper", speakers: ["Pepper"] } },
    { line: "Don't prototype either one just send a comparison instead and Rocket and Tango do you need anything from me?",
      check: { floor: "Rocket", sequence: ["Pepper", "Rocket"], choices: ["Lisbon", "Berlin"], tasks: [],
        decision: { name: "Pepper", words: /send a comparison instead$/i }, never: /Which format/i } },
    { line: "the first one", check: { floor: "Tango", sequence: ["Rocket", "Tango"], choices: ["Memo", "Slides"] } },
    { line: "the second one", check: { floor: null, sequence: ["Tango"], decision: { name: "Tango", words: /Slides/ } } },
  ] },
  { name: "mixed-replies", room: plain(["Rocket", "Tango", "Pepper"]), replies: {
    rocket: "My report is complete. Our landing page headline is ‘Where should we go next?’ No action needed.",
    tango: "The workshop agenda is ready. I still need the date from you before I can send invitations.",
    pepper: "What format should I use for next week's report?\n- A short memo\n- A slide deck\n- A spreadsheet",
  }, steps: [
    { line: "Any blockers?", check: { floor: "Tango", speakers: ["Tango"], choices: [], says: /date/i, tasks: [], consult: [] } },
    { line: "my answer is Monday morning", check: { floor: "Pepper", speakers: ["Tango", "Pepper"], decision: { name: "Tango", words: /Monday/ }, choices: ["A short memo", "A slide deck", "A spreadsheet"] } },
    { line: "That reporting project has been cancelled so forget the whole thing", check: { floor: null, speakers: ["Pepper"], decision: { name: "Pepper", words: /cancelled/, withdrawn: true } } },
    { line: "Any more blockers?", check: { floor: null, says: /don’t see any open questions/i, tasks: [] } },
  ] },
  { name: "plain-replies", room: plain(["Rocket", "Tango", "Pepper"]), replies: {
    rocket: ["I checked the links in the report. All five work. Would you like me to make a slide deck too?",
      "The numbers are in the spreadsheet. I used your suggested time range.", "These projects passed the audit\n1. **Scheduler.** No errors.\n2. **Exporter.** All green."],
    tango: ["We had a question about the hosting region. The team picked Dublin yesterday and the move is complete.",
      "I've sent the comparison you asked for, without building a prototype.", "I cancelled the launch as requested. Nothing pending."],
    pepper: [ciWork, "My review of developer tools is finished. Both options met our criteria, and I included setup instructions in the report."],
  }, steps: [
    { line: "Hi guys how are you", check: { maxSpeakers: 1, tasks: [] } },
    { line: "Hey guys are there any blockers from anyone of you", check: ciCheck },
    { line: "Okay so no one has any blocker right", check: { floor: "Pepper", speakers: ["Pepper"], never: /no blockers|no open|all clear/i } },
    { line: "let's go with the second one", check: { floor: null, speakers: ["Pepper"], decision: { name: "Pepper", words: /self-hosted runner/i } } },
    { line: "Any more blockers?", check: { floor: null, says: /don’t see any open questions/i, tasks: [] } },
  ] },
  { name: "named-replies", room: plain(["Rocket", "Tango", "Pepper"]), replies: {
    rocket: "I need a departure date before I can book anything.", pepper: ciWork,
  }, steps: [
    { line: "Paper what is the blocker", check: ciCheck },
  ] },
  { name: "changed-plans", room: plain(["Tango", "Pepper", "Orbit"]), questions: [
    { botId: "tango", question: "Which project should I prototype first?", options: ["Workflow automation", "Browser tools", "Data pipelines", "Meeting notes"] },
    { botId: "pepper", question: "Which category should I research in depth first?", options: ["Design", "Developer tools", "Analytics"] },
    { botId: "orbit", question: "Where should we hold the workshop?", options: ["Berlin", "Amsterdam"] },
  ], steps: [
    { line: "Any blockers?", check: { floor: "Tango", speakers: ["Tango"] } },
    { line: "Before I decide can you walk me through the differences", check: { floor: "Tango", oneOf: ["Tango"], tasks: [] } },
    { line: "Okay don't prototype any one of those just tell me about each of them", check: { floor: "Pepper", speakers: ["Tango", "Pepper"], tasks: [], decision: { name: "Tango", words: /don't prototype/ } } },
    { line: "So you can just put the details in writing in your chat and that's it", check: { floor: "Pepper", speakers: ["Tango"], tasks: [], decision: { name: "Tango", words: /don't prototype[\s\S]+in writing/ } } },
    { line: "Are there any more blockers guys", check: { floor: "Orbit", never: /research in depth|prototype/i, tasks: [] } },
    { line: "The research project has been cancelled altogether so that question no longer matters", check: { floor: "Orbit", speakers: ["Pepper"], tasks: [], decision: { name: "Pepper", words: /cancelled/, withdrawn: true } } },
    { line: "I'm not sure yet, I might prefer Berlin", check: { floor: "Orbit", tasks: [] } },
    { line: "The team is all over the world so let's make this a remote event", check: { floor: null, speakers: ["Orbit"], tasks: [], decision: { name: "Orbit", words: /remote event/ } } },
    { line: "Any blockers?", check: { floor: null, maxSpeakers: 1, never: /prototype|research in depth|workshop/i } },
    { line: "New topic. Tango draft the welcome message and Orbit write an agenda for Monday", check: { floor: null, tasks: ["Tango", "Orbit"], about: { Tango: /welcome/i, Orbit: /agenda/i } } },
  ] },
  { name: "misheard-names", room: four, steps: [
    { line: "Hi how how are you all", check: { maxSpeakers: 1, tasks: [] } },
    { line: "Okay so I want you guys to orbit look up some popular get a propose for charts collect five of them emoji you find out how people are automating their weekly reports with AI and best to you gather some tools which can make us faster on a Mac open source or something like that and his you do nothing",
      note: "misheard: Mochi as emoji, Pesto as best to, Hazel as his, GitHub repos as get a propose",
      check: { tasks: ["Orbit", "Mochi", "Pesto"], about: { Orbit: /github|repo/i, Mochi: /automat|report/i, Pesto: /mac|tool/i }, never: NARRATION } },
  ] },
  { name: "misheard-one-breath", room: four, steps: [
    { line: "Hi", check: { maxSpeakers: 1, tasks: [] } },
    { line: "Okay I want a orbit you should research some popular getup repository Mochi research about common onboarding workflows with which we can start pesto you should reserve research about calendar tools which we can use and Hazel you should do nothing and yeah go everyone Do the required things",
      check: { tasks: ["Orbit", "Mochi", "Pesto"], about: { Orbit: /github|repo/i, Mochi: /workflow/i, Pesto: /tool/i } } },
  ] },
  { name: "misheard-long-request", room: four, steps: [
    { line: "Hi is there any pending thing which Which is needed from me so I can unblock you", check: { maxSpeakers: 1, tasks: [], says: /no|nothing|clear|none/i } },
    { line: "Okay I want that Orbit should collect some Links for open source get up repose Which have good docs collect five of them and I want Mochi to collect information about Like what are the main things people build with maps and Pesto I want you to collect some backup workflow which I can add to our week Yes do this and Hazel I want you to okay you should do nothing",
      check: { tasks: ["Orbit", "Mochi", "Pesto"], about: { Orbit: /github|repo/i, Mochi: /build|map/i, Pesto: /workflow|backup/i } } },
  ] },
  { name: "misheard-cut-off", room: four, steps: [
    { line: "Hi guys", check: { maxSpeakers: 1, tasks: [] } },
    { line: "Okay you are listening", check: { maxSpeakers: 1, says: /yes|listening|here|hear/i } },
    { line: "Okay I want Hazel to research some open source get up report about calendars give me fiveI want Orbit to tell me how are people automating their were close with AI want On finding some tips how a bakery can start a podcast and which topic it should talk about bread coffee local suppliers so around that past I want you to research About how the bakery can find its first",
      note: "cut off mid-sentence; misheard: Mochi as On, Pesto as past", check: { silent: true } },
    { line: "customers like early regulars from around the corner", check: { tasks: ["Hazel", "Orbit", "Mochi", "Pesto"], about: { Hazel: /github|repo/i, Orbit: /automat|workflow/i, Mochi: /podcast/i, Pesto: /customer|regular/i } } },
  ] },
  { name: "misheard-attendance", room: four, steps: [
    { line: "Hello", check: { maxSpeakers: 1 } },
    { line: "Is Orbi dear", note: "misheard: is Orbit there", check: { speakers: ["Orbit"] } },
    { line: "Orbit please respond can you can you say something", check: { speakers: ["Orbit"], tasks: [] } },
    { line: "Okay who is there in the meeting can you tell", check: { maxSpeakers: 1, says: /hazel|orbit|mochi|pesto|four/i } },
    { line: "So are there any pending", check: { maxSpeakers: 1, tasks: [] } },
  ] },
  { name: "status-and-decisions", room: crew, steps: [
    { line: "morning everyone quick sync what's blocked on me", check: { speakers: ["Maya"], says: /budget|4,?000|four thousand|ads/i, tasks: [] } },
    { line: "yeah approve that move the money to ads", check: { speakers: ["Maya"], tasks: ["Maya"], about: { Maya: /approv|ads/i } } },
    { line: "Theo where are we on checkout", check: { oneOf: ["Theo"], tasks: [] } },
    { line: "what exactly is failing in that test", note: "needs Theo's own memory: a consult, not an invented answer", check: { consult: ["Theo"], tasks: [] } },
    { line: "okay go with the roomy one for settings", check: { speakers: ["Priya"], tasks: ["Priya"], about: { Priya: /roomy/i } } },
  ] },
  { name: "round-and-roles", room: crew, steps: [
    { line: "okay tell me one by one what each of you is working on", check: { speakers: ["Maya", "Theo", "Priya", "Nico"], tasks: [] } },
    { line: "we need to announce the new checkout next week someone write the launch post and I need a banner for it", check: { tasks: ["Nico", "Priya"], about: { Nico: /post|launch/i, Priya: /banner/i } } },
    { line: "actually skip the banner we will reuse the old one", check: { dropped: ["Priya"], tasks: [] } },
    { line: "and can somebody check how much we spent on ads last month", check: { tasks: ["Maya"], speakers: ["Maya"] } },
    { line: "cool that's all thanks team", check: { maxSpeakers: 1, tasks: [], says: /nico|maya|post|ads/i } },
  ] },
  { name: "corrections-and-noise", room: crew, steps: [
    { line: "Theo can you look into why the signup emails are going to spam", check: { tasks: ["Theo"], speakers: ["Theo"] } },
    { line: "hmm", check: { silent: true } },
    { line: "no wait give that to Nico instead it is more of a marketing thing", check: { dropped: ["Theo"], tasks: ["Nico"] } },
    { line: "hold on one sec I am just getting my coffee", check: { tasks: [], maxSpeakers: 1 } },
    { line: "Priya I want you to", note: "cut off", check: { silent: true } },
    { line: "redo the pricing page hero it looks dated", check: { tasks: ["Priya"], speakers: ["Priya"], about: { Priya: /pricing|hero/i } } },
  ] },
  { name: "ambiguous-owner", room: four, steps: [
    { line: "somebody needs to put together a list of the top ten AI newsletters", check: { tasks: [], maxSpeakers: 1, says: /who|which|should|\?/i } },
    { line: "Pesto you take it", check: { tasks: ["Pesto"], speakers: ["Pesto"], about: { Pesto: /newsletter/i } } },
    { line: "and all of you send me one idea each for a weekend project", check: { tasks: ["Hazel", "Orbit", "Mochi", "Pesto"] } },
  ] },
  { name: "kept-talking", room: four, steps: [
    { line: "Hazel I want you to look into what our three biggest competitors charge",
      more: { afterMs: 350, line: "and Orbit you take the onboarding emails rewrite all five of them" },
      check: { tasks: ["Hazel", "Orbit"], speakers: ["Hazel", "Orbit"], about: { Hazel: /competitor|charg|pric/i, Orbit: /onboarding|email/i } } },
    { line: "Mochi can you", more: { afterMs: 900, line: "find me three venues for the launch party" },
      check: { tasks: ["Mochi"], speakers: ["Mochi"], about: { Mochi: /venue/i } } },
  ] },
  { name: "trailed-off", room: four, steps: [
    { line: "Pesto I want you to", thenSilence: true, check: { tasks: [], maxSpeakers: 1, says: /./ } },
    { line: "sorry I lost my thought never mind", check: { tasks: [], maxSpeakers: 1 } },
  ] },
  { name: "hindi", room: four, steps: [
    { line: "Mochi mujhe kal tak top five AI tools ki list chahiye jo startups use kar rahe hain", check: { tasks: ["Mochi"], speakers: ["Mochi"], about: { Mochi: /tool/i } } },
  ] },
];

type Row = { said: Array<{ name: string; text: string }>; tasks: Array<{ name: string; title: string; brief: string }>; dropped: string[]; consults: string[]; firstMs: number | null; totalMs: number; outcome: string };

function judge(check: Check, row: Row): string[] {
  const wrong: string[] = [];
  const spoke = [...new Set(row.said.map((one) => one.name))];
  if (check.sequence && row.said.map(one => one.name).join() !== check.sequence.join()) wrong.push("expected these replies in order: " + check.sequence.join(", "));
  const same = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
  const owners = row.tasks.map((task) => task.name);
  if (check.tasks && !same(check.tasks, owners)) wrong.push(`tasks for [${owners}] instead of [${check.tasks}]`);
  for (const [name, pattern] of Object.entries(check.about ?? {})) {
    const mine = row.tasks.filter((task) => task.name === name);
    if (mine.length && !mine.some((task) => pattern.test(`${task.title} ${task.brief}`))) wrong.push(`${name}'s task is not about ${pattern}`);
  }
  if (check.speakers && !same(check.speakers, spoke)) wrong.push(`[${spoke}] spoke instead of [${check.speakers}]`);
  if (check.oneOf && !(spoke.length === 1 && check.oneOf.includes(spoke[0]!)) && !row.consults.some((name) => check.oneOf!.includes(name))) wrong.push(`[${spoke}] spoke instead of one of [${check.oneOf}]`);
  if (check.maxSpeakers !== undefined && spoke.length > check.maxSpeakers) wrong.push(`${spoke.length} teammates spoke, at most ${check.maxSpeakers} should`);
  if (check.consult && !same(check.consult, row.consults)) wrong.push(`consulted [${row.consults}] instead of [${check.consult}]`);
  if (check.dropped && !same(check.dropped, row.dropped)) wrong.push(`dropped for [${row.dropped}] instead of [${check.dropped}]`);
  if (check.silent && (row.said.length || row.tasks.length || row.consults.length)) wrong.push("should have stayed silent");
  if (check.says && !row.said.some((one) => check.says!.test(one.text))) wrong.push(`nothing said matches ${check.says}`);
  if (check.never && row.said.some((one) => check.never!.test(one.text))) wrong.push(`a spoken line matches ${check.never}`);
  if (row.outcome !== "done") wrong.push(`outcome ${row.outcome}`);
  return wrong;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function preparedQuestions(room: DirectorMember[], questions: Question[], say: (botId: string, text: string) => string, replies: WorkReplies = {}, earlier: Question[] = []) {
  const record: MeetingRecord = {
    id: "example", groupId: "room", threadId: "call", title: "Example", startKey: "bench", starter: { actor: "owner", client: "window" },
    startedAt: 1, lastBeatAt: 1, state: "open", spokenLines: 0, items: [], wrote: {},
  };
  const cards = new Map(questions.map(({ botId, question, options }) => [botId, {
    role: "bot", kind: "options", id: botId, at: 1,
    card: { requestId: botId, requestType: "question", title: "Decision", subtitle: question, options },
  } satisfies Message]));
  const work = Object.entries(replies).flatMap(([botId, answers]) => [answers].flat().map((text, i) =>
    ({ botId, threadId: botId + "-" + i, at: 100 - i, text })));
  const blockers = createMeetingBlockers({
    seats: () => room,
    sources: () => ({
      cards: () => questions.map(({ botId }) => ({ threadId: botId, messageId: botId, botId, copyOf: null })),
      work: () => work,
      owner: id => work.find(t => t.threadId === id)?.botId ?? id, reads: () => true, redact: text => text,
      messages: id => {
        const reply = work.find(t => t.threadId === id);
        return cards.has(id) ? [cards.get(id)!] : reply ? [
          { id: "job-" + id, at: 1, role: "user", kind: "text", text: "Task from a prior call" },
          { id: "reply-" + id, at: reply.at, role: "bot", kind: "text", text: reply.text, turnTerminal: true, turnSucceeded: true },
        ] : [];
      },
    }),
    save: (_, round) => { record.blockers = round; }, say: (_, id, text) => say(id, text), click: () => {},
    earlier: () => earlier.map(({ botId, question, options }) => ({
      botId, question, choices: [...options], presented: true, answer: null, source: { threadId: botId, messageId: botId, requestId: botId },
    })),
  }).forDirector(() => record);
  return { blockers, record };
}

async function play(scenario: Scenario): Promise<{ log: string; failed: number; steps: number; firsts: number[] }> {
  const cwd = mkdtempSync(join(tmpdir(), "omb-director-bench-"));
  const name = new Map(scenario.room.map((member) => [member.id, member.name]));
  const lines: BrainLine[] = [];
  const standing: Array<{ botId: string; title: string }> = [];
  let row: Row = { said: [], tasks: [], dropped: [], consults: [], firstMs: null, totalMs: 0, outcome: "" };
  let sentAt = 0, ids = 0;
  const mark = () => { row.firstMs ??= Date.now() - sentAt; };
  const say = (botId: string, text: string) => {
    mark();
    const id = `m${++ids}`;
    lines.push({ id, speaker: name.get(botId)!, text });
    row.said.push({ name: name.get(botId)!, text });
    return id;
  };
  let written: string[] = [];
  const review = (scenario.questions || scenario.replies || scenario.earlier)
    && preparedQuestions(scenario.room, [...scenario.questions ?? [], ...scenario.earlier ?? []], say, scenario.replies, scenario.earlier);
  const brain = createMeetingBrain({
    blockers: review?.blockers,
    open: (system) => {
      const session = openClaudeTextSession({
        model: MODEL,
        launch: async () => ({
          cli: "claude", executable: "claude", spawn: {},
          options: { ...backgroundCallOptions({ model: MODEL, effort: EFFORT ?? null, supports: () => true, isolated: true }), systemPrompt: system, cwd },
        }),
      });
      return {
        ask: async (prompt, options) => {
          const whole = await session.ask(prompt, options);
          written.push(whole);
          return whole;
        },
        get closed() { return session.closed; },
        close: () => session.close(),
      };
    },
    room: () => ({ person: PERSON, room: "Everyone", members: scenario.room, canReviewBlockers: Boolean(review) }),
    lines: () => lines,
    tasks: () => standing,
    say,
    take: (botId, title, brief) => { mark(); standing.push({ botId, title }); row.tasks.push({ name: name.get(botId)!, title, brief }); return true; },
    drop: (botId, title) => {
      const mine = standing.filter((task) => task.botId === botId);
      const hit = mine.find((task) => task.title.toLocaleLowerCase() === title.toLocaleLowerCase()) ?? (mine.length === 1 ? mine[0] : undefined);
      if (!hit) return false;
      standing.splice(standing.indexOf(hit), 1);
      row.dropped.push(name.get(botId)!);
      return true;
    },
    consult: (botId) => { row.consults.push(name.get(botId)!); },
    limits: { title: 80, brief: 600 },
    log: (line) => console.error(`[${scenario.name}] ${line}`),
  });
  const out: string[] = [`\n===== ${scenario.name}`];
  let failed = 0;
  const firsts: number[] = [];
  const started = Date.now();
  await brain.prepare();
  for (const step of scenario.steps) {
    const [cut, ...rest] = row?.said ?? [];
    if (step.over && cut) brain.talkedOver({ speaker: cut.name, heard: cut.text.slice(0, cut.text.length / 2), notHeard: rest.map(({ name: speaker, text }) => ({ speaker, text })) });
    row = { said: [], tasks: [], dropped: [], consults: [], firstMs: null, totalMs: 0, outcome: "" };
    written = [];
    const id = `m${++ids}`;
    lines.push({ id, speaker: PERSON, text: step.line });
    sentAt = Date.now();
    brain.hearing();
    const first = brain.hear(id, step.line, new AbortController().signal);
    let outcome = await (step.more ? Promise.race([first, sleep(step.more.afterMs).then(() => null)]) : first);
    if (step.more) {
      const next = `m${++ids}`;
      lines.push({ id: next, speaker: PERSON, text: step.more.line });
      brain.hearing();
      const [early, late] = await Promise.all([first, brain.hear(next, step.more.line, new AbortController().signal)]);
      if (early.kind === "done") for (const one of early.consults) row.consults.push(name.get(one.botId)!);
      outcome = late;
    }
    if (step.thenSilence) {
      const until = Date.now() + 30_000;
      while (Date.now() < until && !row.said.length && !row.consults.length) await sleep(100);
      await sleep(1_500);
    }
    if (!outcome) throw new Error("no outcome");
    row.totalMs = Date.now() - sentAt;
    row.outcome = outcome.kind === "failed" ? `failed (${outcome.reason})` : outcome.kind;
    if (outcome.kind === "done") for (const one of outcome.consults) row.consults.push(name.get(one.botId)!);
    const wrong = judge(step.check, row);
    if (review) {
      const active = review.blockers.current();
      const floor = active ? name.get(active.botId) : null;
      if (step.check.floor !== undefined && floor !== step.check.floor) wrong.push(`waiting on ${floor}, expected ${step.check.floor}`);
      if (step.check.choices && JSON.stringify(active?.choices) !== JSON.stringify(step.check.choices)) wrong.push("the original choices changed");
      for (const label of step.check.choices ?? []) {
        if (row.said.map(one => one.text).join(" ").split(label).length !== 2) wrong.push(`expected to hear "${label}" once`);
      }
      const decision = step.check.decision;
      if (decision) {
        const entry = review.record.blockers?.entries.find(q => name.get(q.botId) === decision.name);
        if (!entry?.answer || !decision.words.test(entry.answer) || Boolean(entry.withdrawn) !== Boolean(decision.withdrawn)) wrong.push(`wrong decision for ${decision.name}`);
      }
    }
    if (wrong.length) failed += 1;
    if (row.outcome !== "done") console.error(`[${scenario.name}] the director wrote: ${written.join("\n---\n")}`);
    if (row.firstMs !== null) firsts.push(row.firstMs);
    out.push(`\n${PERSON}: ${step.line}${step.more ? `\n${PERSON} (${step.more.afterMs} ms later): ${step.more.line}` : ""}${step.thenSilence ? "\n   (and then says nothing)" : ""}${step.note ? `\n   (${step.note})` : ""}`);
    for (const one of row.said) out.push(`   ${one.name}: ${one.text}`);
    for (const task of row.tasks) out.push(`   + ${task.name} took "${task.title}": ${task.brief}`);
    for (const who of row.dropped) out.push(`   - ${who} dropped a task`);
    for (const who of new Set(row.consults)) out.push(`   ? ${who} answers this themselves`);
    if (!row.said.length && !row.tasks.length && !row.consults.length) out.push(brain.waiting ? "   (waits for the rest)" : "   (nothing said)");
    out.push(`   ${wrong.length ? `FAIL: ${wrong.join("; ")}` : "ok"} · first ${row.firstMs ?? "-"} ms · all ${row.totalMs} ms`);
  }
  brain.close();
  try { rmSync(cwd, { recursive: true, force: true }); } catch {}
  out.push(`(${scenario.name}: ${Math.round((Date.now() - started) / 1000)} s)`);
  return { log: out.join("\n"), failed, steps: scenario.steps.length, firsts };
}

const chosen = scenarios.filter((scenario) => !ONLY || scenario.name.includes(ONLY));
const results = await Promise.all(chosen.map(play));
for (const result of results) console.log(result.log);
const firsts = results.flatMap((result) => result.firsts).sort((a, b) => a - b);
const steps = results.reduce((sum, result) => sum + result.steps, 0);
const failed = results.reduce((sum, result) => sum + result.failed, 0);
console.log(`\n${MODEL} (${EFFORT ?? "default"} effort) · ${steps - failed}/${steps} lines right · first response median ${firsts[Math.floor(firsts.length / 2)] ?? "-"} ms, slowest ${firsts.at(-1) ?? "-"} ms`);
process.exit(failed ? 1 : 0);
