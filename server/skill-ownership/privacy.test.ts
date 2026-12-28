import { describe, expect, it } from "vitest";

import { abstractLesson, freeOf, holdsPrivateName, likelyNames, scrubNames } from "./privacy.ts";

const WRITING = "---\nname: writing\ndescription: Copy and wording for client-facing text.\n---\n# Writing\n\n## Openers\n\nOpen with the point.\n";
const PROPOSAL = "---\nname: proposal-quotation\ndescription: Build a client proposal with a quotation.\n---\n# Proposals\n\n## Price table\n\nOne row per deliverable.\n";

describe("a lesson as it may leave a bot", () => {
  it("takes out a client's name, links, addresses and free-text quotes", () => {
    const lesson = abstractLesson('Never open with "hey Zorvane" — see https://zorvane.example/brief or mail ops@zorvane.example', {
      skillText: WRITING, privateTerms: likelyNames("The Zorvane team liked it. Send it to Zorvane.", WRITING),
    });
    expect("claim" in lesson && lesson.claim).toBe('Never open with "hey <name>" — see or mail');
    expect(freeOf("claim" in lesson ? lesson.claim : "", ["zorvane"])).toBe(true);
  });

  it("catches a private name in lower case once the conversation showed it capitalized", () => {
    expect(abstractLesson("for zorvane keep the price table to one page", { skillText: PROPOSAL, privateTerms: ["Zorvane"] })).toEqual({ claim: "for <name> keep the price table to one page" });
  });

  it("finds a name written with a possessive, so a log line loses it too", () => {
    const terms = likelyNames("Before you commit Lumo's app code, always run the type check.");
    expect(terms).toContain("lumo");
    expect(scrubNames("Saved Lumo's preference.", terms)).toBe("Saved <name>'s preference.");
  });

  it("keeps a line private when a capital that opens it may be a name, and lets ordinary openers through", () => {
    expect(holdsPrivateName("Zorvane requires weekly signoff on every release.", WRITING)).toBe(true);
    expect(abstractLesson("Zorvane requires weekly signoff on every release.", { skillText: WRITING })).toHaveProperty("refused");
    for (const line of ["Reproduce every bug with a red test before patching.", "Squash commits before merging.", "Open with the point, never a greeting."]) {
      expect([line, holdsPrivateName(line, WRITING)]).toEqual([line, false]);
    }
  });

  it("refuses a lesson that is nothing but private detail", () => {
    expect(abstractLesson("Zorvane https://x.example", { skillText: WRITING })).toHaveProperty("refused");
  });
});
