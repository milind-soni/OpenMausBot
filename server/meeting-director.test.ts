import { describe, expect, it } from "vitest";

import {
  createDirectorReader, directorCatchUpPrompt, directorLinePrompt, directorMember, directorSystemPrompt, DIRECTOR_MARKER,
  type DirectorMember,
} from "./meeting-director.ts";

const members: DirectorMember[] = [
  { id: "b1", name: "Hazel", role: "Research lead" },
  { id: "b2", name: "Orbit" },
  { id: "b3", name: "Mochi" },
  { id: "b4", name: "Pesto Verde" },
];
const limits = { title: 40, brief: 60 };
const read = (script: string) => {
  const reader = createDirectorReader(members, limits);
  return { actions: [...reader.push(script), ...reader.end()], unread: reader.unread };
};

describe("the director's prompt", () => {
  it("seats each teammate with its role, open items and recent work", () => {
    const prompt = directorSystemPrompt({
      person: "Alex", room: "Launch",
      members: [
        { id: "b1", name: "Hazel", role: "Research lead", waiting: ["Which vendor?  Two\nquotes are in"], pending: ["Watching the build"], recent: ["Shipped the audit"] },
        { id: "b2", name: "Orbit" },
      ],
      away: [{ name: "Pesto", why: "on hold" }],
    });
    expect(prompt.startsWith(DIRECTOR_MARKER)).toBe(true);
    expect(prompt).toContain('in the room "Launch"');
    expect(prompt).toContain("1. Hazel: Research lead\n   Waiting on an answer: Which vendor? Two quotes are in\n   Also pending: Watching the build\n   Recent work: Shipped the audit");
    expect(prompt).toContain("2. Orbit\n   Open items: none.\n   Recent work: nothing recorded.");
    expect(prompt).toContain("Not on the call: Pesto (on hold).");
  });

  it("frames a line, a continued line and a line that was never finished", () => {
    expect(directorLinePrompt({ person: "Alex", text: "  hi\n team " })).toBe("Alex: hi team");
    expect(directorLinePrompt({ person: "Alex", text: "and Orbit ship it", since: [{ speaker: "Hazel", text: "Two are open." }], note: "continued" }))
      .toBe("[Hazel said: Two are open.]\n[Alex kept talking. This is the whole message so far; answer all of it, once.]\nAlex: and Orbit ship it");
    expect(directorLinePrompt({ person: "Alex", text: "Hazel I want you to", note: "complete" }))
      .toBe("[Alex said nothing more. This is the whole message; take it as it stands and answer it now.]\nAlex: Hazel I want you to");
  });

  it("catches a new conversation up on what was said and taken, and says nothing for an empty meeting", () => {
    expect(directorCatchUpPrompt({ person: "Alex", lines: [], tasks: [] })).toBe("");
    expect(directorCatchUpPrompt({ person: "Alex", lines: [{ speaker: "Alex", text: "Hazel audit the site" }, { speaker: "Hazel", text: "On it." }], tasks: [{ name: "Hazel", title: "Audit the site" }] }))
      .toBe("[The meeting is already under way. What was said so far, oldest first:\nAlex: Hazel audit the site\nHazel: On it.\nWork taken so far:\nHazel: Audit the site\n]");
  });
});

describe("naming a teammate in the script", () => {
  it.each([
    ["Hazel", "b1"], ["hazel ", "b1"], ["HAZEL.", "b1"], ["Hazle", "b1"], ["Pesto", "b4"], ["Pesto Verde", "b4"], ["Móchi", "b3"],
  ])("reads %j as its teammate", (name, id) => {
    expect(directorMember(name, members)?.id).toBe(id);
  });

  it.each(["", "everyone", "Basil", 7, null])("reads %j as nobody", (name) => {
    expect(directorMember(name, members)).toBeNull();
  });

  it("does not choose between two teammates a name fits equally", () => {
    const twins = [{ id: "a", name: "Maya" }, { id: "b", name: "Mara" }];
    expect(directorMember("Mata", twins)).toBeNull();
    expect(directorMember("Maya", twins)?.id).toBe("a");
  });
});

describe("reading the director's script", () => {
  it("targets the bot asked about a blocker and refuses a missing seat", () => {
    const { actions } = read(['{"blockers":"Mochi"}', '{"blockers":"Nobody"}', '{"blockers":false}'].join("\n"));
    expect(actions).toEqual([{ kind: "blockers", botId: "b3" }]);
  });

  it("binds a check to every named seat and keeps the follow-up with the one decision", () => {
    const check = { blockers: ["Orbit", "Mochi"] };
    const { actions } = read([check, { choice: "later", also: [check] }].map(a => JSON.stringify(a)).join("\n"));
    expect(actions).toEqual([
      { kind: "blockers", botIds: ["b2", "b3"] },
      { kind: "handoff", decision: { kind: "choice", value: "later" }, follow: { botIds: ["b2", "b3"] } },
    ]);
  });

  it("rejects unknown or repeated targets, unscoped checks and nested decisions instead of broadening the request", () => {
    const invalid = [
      { blockers: [] }, { blockers: ["Hazel", "Nobody"] }, { blockers: ["Orbit", "Orbit"] },
      { choice: "later", also: [{ blockers: true }] }, { choice: 1, also: [{ choice: 2 }] },
      { choice: "answer", also: [{ blockers: "Orbit" }] }, { choice: "repeat", also: [{ blockers: "Orbit" }] },
      { choice: "later", also: [{ choice: "later", also: [{ blockers: "Orbit" }] }] },
      { choice: 1, also: [{ task: "Orbit", title: "Unexpected" }, { blockers: ["Orbit"] }] },
      { choice: "later", also: [{ say: "Orbit", text: "I am clear" }] },
    ];
    expect(read(invalid.map(a => JSON.stringify(a)).join("\n")).actions).toEqual([]);
  });

  it("only accepts a resolution for a known position with a valid intent and acknowledgement", () => {
    const good = [
      { resolve: "current", as: "alternative", text: "I'll compare them." },
      { resolve: "previous", as: "add", text: "In writing, got it." },
      { resolve: "current", as: "withdraw", text: "We can drop that." },
    ];
    const bad = [
      { ...good[0], as: "add" }, { ...good[0], as: "allow" }, { ...good[1], resolve: "next" },
      { ...good[1], text: "" }, { ...good[0], words: "untrusted answer" }, { ...good[0], choice: 1 },
    ];
    const { actions } = read([...good, ...bad].map(row => JSON.stringify(row)).join("\n"));
    expect(actions).toEqual(good.map(row => ({ kind: "resolve", ...row })));
  });

  it("reads what to recall for each teammate and which left-open question to bring back", () => {
    const members = [{ id: "j", name: "Jo" }, { id: "s", name: "Sam" }];
    const read = (...rows: unknown[]) => {
      const reader = createDirectorReader(members, { title: 80, brief: 600 });
      return [...reader.push(rows.map(row => JSON.stringify(row)).join("\n")), ...reader.end()];
    };
    expect(read({ blockers: true, left: { Jo: "Just the venue.", Nobody: "Hm.", Sam: 4 } })).toEqual([{ kind: "blockers", left: { j: "Just the venue." } }]);
    expect(read({ blockers: true, left: "Jo" })).toEqual([{ kind: "blockers" }]);
    expect(read({ choice: "later" }, { blockers: "Jo", left: { Jo: "The venue." } }, { blockers: "Sam" }))
      .toEqual([{ kind: "handoff", decision: { kind: "choice", value: "later" }, follow: { botIds: ["j", "s"], left: { j: "The venue." } } }]);
    expect(read({ reopen: 2 }, { reopen: 2, choice: 3, part: "take three" }, { resolve: 2, as: "withdraw", text: "Closed." })).toEqual([
      { kind: "reopen", id: 2 }, { kind: "reopen", id: 2, pick: 3, part: "take three" }, { kind: "resolve", resolve: 2, as: "withdraw", text: "Closed." },
    ]);
    expect(read({ reopen: 2, choice: 1, part: "the first", also: [{ say: "Sam", text: "On it." }, { task: "Sam", title: "Draft" }] }).map(row => row.kind))
      .toEqual(["reopen", "say", "task"]);
    for (const bad of [{ reopen: "Jo" }, { reopen: 0 }, { reopen: 1, choice: "later" }, { resolve: 2, as: "add", text: "More." }, { resolve: 1.5, as: "withdraw", text: "No." }]) {
      expect(read(bad)).toEqual([]);
    }
  });

  it("accepts a request for blockers and only well-formed choices", () => {
    const { actions } = read(['{"blockers":true}', '{"choice":2}', '{"choice":"later"}', '{"choice":0}', '{"choice":-3}', '{"choice":1.5}', '{"choice":"allow"}'].join("\n"));
    expect(actions).toEqual([{ kind: "blockers" }, { kind: "choice", value: 2 }, { kind: "choice", value: "later" }]);
  });
  it("reads every kind of action in the order written", () => {
    const { actions, unread } = read([
      '{"say":"Hazel","text":"On it,\\n five competitors."}',
      '{"task":"hazel","title":"Research five competitors","brief":" Find five and compare them. "}',
      '{"drop":"Orbit","title":"Old job"}',
      '{"consult":"Mochi","question":"What shipped yesterday?"}',
      '{"wait":true}',
      '{"pass":true}',
    ].join("\n"));
    expect(actions).toEqual([
      { kind: "say", botId: "b1", text: "On it, five competitors." },
      { kind: "task", botId: "b1", title: "Research five competitors", brief: "Find five and compare them." },
      { kind: "drop", botId: "b2", title: "Old job" },
      { kind: "consult", botId: "b3", question: "What shipped yesterday?" },
      { kind: "wait" },
      { kind: "pass" },
    ]);
    expect(unread).toBe(0);
  });

  it("hands over each action as soon as its line is complete, however the text is cut", () => {
    const reader = createDirectorReader(members, limits);
    expect(reader.push('{"say":"Orb')).toEqual([]);
    expect(reader.push('it","text":"Hi {there}"}\n{"say":"Mochi",')).toEqual([{ kind: "say", botId: "b2", text: "Hi {there}" }]);
    expect(reader.push('"text":"Hello."}')).toEqual([{ kind: "say", botId: "b3", text: "Hello." }]);
    expect(reader.end()).toEqual([]);
    expect(reader.end()).toEqual([]);
  });

  it("releases a complete spoken line without a newline but never an unfinished quotation", () => {
    const text = 'The choices are "a }" and "b \\".';
    const json = JSON.stringify({ text, say: "Hazel" });
    const reader = createDirectorReader(members, limits);
    for (const c of json.slice(0, -1)) expect(reader.push(c)).toEqual([]);
    expect(reader.push("} ")).toEqual([{ kind: "say", botId: "b1", text }]);
    expect(reader.push('\r\n{"task":"Hazel","title":"Build"}')).toEqual([]);
    expect(reader.end()).toEqual([{ kind: "task", botId: "b1", title: "Build", brief: "" }]);
    expect(reader.unread).toBe(0);
  });

  it("keeps decisions and named checks together until every requested teammate is known", () => {
    const reader = createDirectorReader(members, limits);
    for (const chunk of ['{"choice":"later"}', '\n{"blockers":"Mochi"}', '\n{"blockers":"Orbit"}']) {
      expect(reader.push(chunk)).toEqual([]);
    }
    expect(reader.end()).toEqual([
      { kind: "handoff", decision: { kind: "choice", value: "later" }, follow: { botIds: ["b3", "b2"] } },
    ]);
  });

  it("reads through code fences, several objects on a line and stray commas", () => {
    const { actions, unread } = read('```json\n{"say":"Hazel","text":"One."}, {"say":"Orbit","text":"Two."}\n```');
    expect(actions.map((action) => action.kind === "say" && action.botId)).toEqual(["b1", "b2"]);
    expect(unread).toBe(0);
  });

  it("skips what it cannot use and counts it", () => {
    const { actions, unread } = read([
      "Sure, here is the script:",
      '{"say":"Basil","text":"Hi."}',
      '{"say":"Hazel","text":"  "}',
      '{"task":"Hazel"}',
      '{"say":"Hazel","text":"Hi."',
      '{"say":"Orbit","text":"Still here."}',
    ].join("\n"));
    expect(actions).toEqual([{ kind: "say", botId: "b2", text: "Still here." }]);
    expect(unread).toBe(4);
  });

  it("keeps titles and briefs within the meeting's limits", () => {
    const { actions } = read(JSON.stringify({ task: "Hazel", title: "t".repeat(80), brief: "b".repeat(200) }));
    expect(actions).toHaveLength(1);
    const task = actions[0] as { title: string; brief: string };
    expect(task.title).toHaveLength(40);
    expect(task.brief).toHaveLength(60);
  });
});
