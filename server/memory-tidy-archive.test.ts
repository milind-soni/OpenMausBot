import { describe, expect, it } from "vitest";

import { ARCHIVE_CHECK_ENTRIES, tidyArchive, type ArchiveTidyInput, type ArchiveTidyState } from "./memory-tidy-archive.ts";
import type { ArchiveFile } from "./workspace.ts";

const TODAY = "2026-09-25";
const entry = (day: number, text: string) => `- 2026-08-${String(1 + (day % 28)).padStart(2, "0")} · ${text} · moved 2026-09-01`;

function archive(name: string, text: string) {
  const file = { name, stamp: "", text, read: () => file.text } as ArchiveFile & { text: string };
  return file;
}

function run(files: readonly ArchiveFile[], answers: string[], opts: Partial<ArchiveTidyInput> = {}) {
  const prompts: string[] = [];
  const state: ArchiveTidyState = opts.state ?? { cursors: {}, checked: {}, sweeps: {} };
  const input: ArchiveTidyInput = {
    today: TODAY, files, state, memory: () => "", checksLeft: 4, deadline: Date.now() + 60_000,
    ask: async (prompt) => { prompts.push(prompt); return answers.shift() ?? '{"pairs": []}'; },
    stopped: () => false,
    locked: async (write) => write(),
    save: (file, text) => { (file as ArchiveFile & { text: string }).text = text; },
    ...opts,
  };
  return { prompts, state, done: tidyArchive(input) };
}

describe("archive tidy", () => {
  it("starts the next window at the first entry not yet checked, after strikes shrink the list", async () => {
    const file = archive("archive.md", `${Array.from({ length: ARCHIVE_CHECK_ENTRIES + 10 }, (_, n) => entry(n, `Visited museum ${n}`)).join("\n")}\n`);
    const first = run([file], ['{"pairs":[{"a":0,"b":1,"keep":"b"},{"a":2,"b":3,"keep":"b"},{"a":4,"b":5,"keep":"b"}]}']);
    await first.done;
    const second = run([file], [], { state: first.state });
    await second.done;
    expect(second.prompts[0]).toMatch(/^\[0\] \(2026-08-\d\d\) Visited museum 120$/m);
  });

  it("checks a window again while a contradiction waits on the budget, and never stamps it checked", async () => {
    const file = archive("archive.md", `${[entry(0, "Has a cat"), entry(1, "Has a dog"), entry(2, "Drives a Honda"), entry(3, "Drives a Volvo")].join("\n")}\n`);
    const first = run([file], ['{"pairs":[{"a":0,"b":1,"keep":"b"},{"a":2,"b":3,"keep":"b"}]}']);
    expect(await first.done).toMatchObject({ superseded: 1, deferred: 1 });
    expect(first.state.checked).toEqual({});
    const second = run([file], [], { state: first.state });
    await second.done;
    expect(second.prompts).toHaveLength(1);
  });

  it("stamps the MEMORY.md it checked against, so a note saved during the call is checked next time", async () => {
    const file = archive("archive.md", `${entry(0, "Office is in Pune")}\n`);
    let memory = "- 2026-09-20 · Office is in Mumbai\n";
    const first = run([file], [], { memory: () => memory, ask: async () => { memory += "- 2026-09-24 · Office is in Delhi\n"; return '{"pairs": []}'; } });
    await first.done;
    const second = run([file], [], { state: first.state, memory: () => memory });
    await second.done;
    expect(second.prompts).toHaveLength(1);
  });

  it("strikes nothing when MEMORY.md changed while the model answered", async () => {
    const file = archive("archive.md", `${entry(0, "Office is in Pune")}\n`);
    let memory = "- 2026-09-20 · Office is in Mumbai\n";
    const { done } = run([file], [], { memory: () => memory, ask: async () => { memory = ""; return '{"pairs":[{"a":0,"b":1,"keep":"b"}]}'; } });
    expect(await done).toMatchObject({ superseded: 0, deferredChecks: 1 });
    expect(file.text).not.toContain("~~");
  });

  it("counts a sweep complete only against the MEMORY.md it began with", async () => {
    const file = archive("archive.md", `${Array.from({ length: ARCHIVE_CHECK_ENTRIES + 1 }, (_, n) => entry(n, `Visited museum ${n}`)).join("\n")}\n`);
    let memory = "- 2026-09-20 · Office is in Mumbai\n";
    const first = run([file], [], { memory: () => memory });
    await first.done;
    memory += "- 2026-09-24 · Visited museum 0 again\n";
    const second = run([file], [], { state: first.state, memory: () => memory });
    await second.done;
    expect(second.state.checked).toEqual({});
    const third = run([file], [], { state: second.state, memory: () => memory });
    await third.done;
    expect(third.prompts[0]).toMatch(/^\[0\] \(2026-08-01\) Visited museum 0$/m);
  });

  it("never overwrites an archive that changed while it waited to write", async () => {
    const file = archive("archive.md", `${entry(0, "Office is in Pune")}\n`);
    const changed = `${entry(0, "Office is in Pune")}\n${entry(1, "Desk: 4B")}\n`;
    const { done } = run([file], ['{"pairs":[{"a":0,"b":1,"keep":"b"}]}'], {
      memory: () => "- 2026-09-20 · Office is in Mumbai\n",
      locked: async (write) => { file.text = changed; return write(); },
    });
    expect(await done).toMatchObject({ superseded: 0, deferredChecks: 1 });
    expect(file.text).toBe(changed);
  });

  it("checks a single archived entry against MEMORY.md, and one MEMORY.md entry can win against several", async () => {
    const one = archive("archive.md", `${entry(0, "Office is in Pune")}\n`);
    const single = run([one], ['{"pairs":[{"a":0,"b":1,"keep":"b"}]}'], { memory: () => "- 2026-09-20 · Office is in Mumbai\n" });
    expect(await single.done).toMatchObject({ checks: 1, superseded: 1 });
    expect(one.text).toContain("~~Office is in Pune~~");
    const filler = Array.from({ length: 8 }, (_, n) => entry(n + 2, `Visited museum ${n}`));
    const two = archive("archive.md", `${[entry(0, "Office is in Pune"), entry(1, "Office is in Delhi"), ...filler].join("\n")}\n`);
    const both = run([two], ['{"pairs":[{"a":0,"b":10,"keep":"b"},{"a":1,"b":10,"keep":"b"}]}'], { memory: () => "- 2026-09-20 · Office is in Mumbai\n" });
    expect(await both.done).toMatchObject({ superseded: 2 });
    expect(two.text).toContain("~~Office is in Pune~~");
    expect(two.text).toContain("~~Office is in Delhi~~");
  });

  it("keeps each archive file's place apart", async () => {
    const notes = (label: string) => `${Array.from({ length: ARCHIVE_CHECK_ENTRIES + 5 }, (_, n) => entry(n, `${label} ${n}`)).join("\n")}\n`;
    const first = run([archive("archive-2026-10.md", notes("Old note")), archive("archive-2026-11.md", notes("New note"))], []);
    await first.done;
    expect(first.state.cursors).toEqual({ "archive-2026-10.md": ARCHIVE_CHECK_ENTRIES, "archive-2026-11.md": ARCHIVE_CHECK_ENTRIES });
    expect(first.prompts[1]).toMatch(/^\[0\] \(2026-08-01\) New note 0$/m);
  });
});
