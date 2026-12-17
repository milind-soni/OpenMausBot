import { describe, expect, it } from "vitest";

import { matchSkills, routeLesson } from "./matcher.ts";

describe("which shared skill a request is about", () => {
  const skills = [
    { name: "writing", description: "Copy and wording for client-facing text: openers, tone, headlines, banned words.", mustList: ['Never open with "hey <name>"'], sections: ["Openers", "Words"] },
    { name: "proposal-quotation", description: "Build a client proposal with a quotation: scope, timeline, price table.", triggers: ["quotation", "quote"], sections: ["Price table"] },
  ];

  it("attaches the skill a request is about, and nothing to an ordinary turn", () => {
    expect(matchSkills("Can you draft the proposal and quote for the new client?", skills).map((skill) => skill.name)[0]).toBe("proposal-quotation");
    expect(matchSkills("what's the weather tomorrow?", skills)).toEqual([]);
  });

  it("routes a copy lesson to the writing skill even when the proposal skill was the one named", () => {
    expect(routeLesson("Never open client copy with a greeting like hey <name>; open with the point", "proposal-quotation", skills)?.name).toBe("writing");
    expect(routeLesson("Put one row per deliverable in the price table", "proposal-quotation", skills)?.name).toBe("proposal-quotation");
  });
});

describe("one skill, whole words, short names", () => {
  const skills = [
    { name: "seo", description: "Search titles and meta descriptions for app and web pages." },
    { name: "omb-coding", description: "Build and ship code: branches, tests, pull requests and deploys." },
    { name: "ui-ux", description: "Screens, layout and components.", triggers: ["quote"] },
    { name: "proposal-quotation", description: "Client proposals with a price table.", triggers: ["quote", "quotation"] },
  ];

  it("matches a short name such as seo or ui ux, and returns one winner", () => {
    expect(matchSkills("fix the seo on the pricing page", skills).map((skill) => skill.name)).toEqual(["seo"]);
    expect(matchSkills("tidy the ui ux of the settings screen", skills).map((skill) => skill.name)).toEqual(["ui-ux"]);
    expect(matchSkills("send the quote for the new client", skills)).toHaveLength(1);
  });

  it("attaches nothing to ordinary turns, near-miss words or one part of a two-part name", () => {
    const ordinary = ["Who quoted that?", "quote of the day please", "when is the OMB standup?", "what time is lunch", "thanks, that helps", "can you summarise today's news",
      "remind me to call mum", "is it going to rain", "what did we decide yesterday", "book a table for two", "how are you"];
    for (const text of ordinary) expect([text, matchSkills(text, skills)]).toEqual([text, []]);
  });
});
