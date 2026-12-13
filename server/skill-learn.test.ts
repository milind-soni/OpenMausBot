import { describe, expect, it } from "vitest";

import {
    LEARN_PROMPT_MARKER,
    LEARN_SOURCE_PREFIX,
    buildLearnPrompt,
    expandLearnTurnText,
    learnSource,
    parseSaveRunRequest,
} from "./skill-learn.ts";
import { SAVE_RUN_AS_SKILL_LINE } from "../shared/learn-request.ts";

describe("expandLearnTurnText", () => {
    it("leaves ordinary messages alone, a line opening with /learn included", () => {
        expect(expandLearnTurnText("fix the tests")).toBe("fix the tests");
        expect(expandLearnTurnText("/learn x")).toBe("/learn x");
        expect(expandLearnTurnText("  /LEARN how I just deployed staging  ")).toBe("  /LEARN how I just deployed staging  ");
    });

    it("expands the save-run line into the authoring prompt", () => {
        const expanded = expandLearnTurnText(`${SAVE_RUN_AS_SKILL_LINE}\nthe REST client in ~/sdk`);
        expect(expanded.startsWith(LEARN_PROMPT_MARKER)).toBe(true);
        expect(expanded).toContain("the REST client in ~/sdk");
        expect(expanded).toContain("skill_manage");
        expect(expanded).toContain("current version untouched");
        expect(expanded).toContain("After an applied result, continue the requested work without another confirmation");
        expect(expanded).toContain("If review is pending, a create stays inactive");
        expect(expanded).toContain("end the turn and wait for the in-app decision");
        expect(expanded).toContain("Never claim success from the permission mode alone");
        expect(expanded).not.toContain("only STAGES");
        expect(expanded).not.toContain("stage it for their review");
        expect(expanded).toContain('source as the exact URL or folder');
        expect(expanded).toContain('action="update"');
        expect(expanded).toContain("explicitly asked to revise");
        expect(expanded).toContain("exact SKILL.md path listed for it");
        expect(expanded).toContain('action="patch" (one exact passage replaced)');
        expect(expanded).toContain("If one of your own learned skills already covers this topic, change it rather than adding a second");
        expect(expanded).toContain("leave an imported, library or shared skill alone unless the user explicitly asked to revise that named skill");
        expect(expanded).toContain('saying when to use the skill: "Use when writing meeting recaps."');
        expect(expanded).toContain("Rules the person stated stay in their own words: keep their list, their order and every required field exactly; never shorten, merge or paraphrase them.");
    });

    it("treats an empty request as 'what we just did'", () => {
        const expanded = buildLearnPrompt("");
        expect(expanded).toContain("workflow we just went through");
        expect(learnSource("")).toBe(`${LEARN_SOURCE_PREFIX}conversation`);
    });
});

describe("a run saved from the card, in plain words", () => {
    const request = "Goal: publish the release\nKeep the exact commands and note the failed ones as gotchas. Do not re-run anything.\n\n✓ git push — git push origin main\n";
    const plain = `${SAVE_RUN_AS_SKILL_LINE}\n${request}`;

    it("expands to the authoring prompt for the request below it", () => {
        expect(parseSaveRunRequest(plain)).toEqual({ request: request.trim() });
        expect(expandLearnTurnText(`  ${plain}  `)).toBe(buildLearnPrompt(request));
        expect(expandLearnTurnText(plain)).toContain("Goal: publish the release");
    });

    it("is the opening line or nothing: a message that merely quotes it later is ordinary chat", () => {
        const later = `About the card: ${SAVE_RUN_AS_SKILL_LINE}\n${request}`;
        expect(parseSaveRunRequest(later)).toBeNull();
        expect(expandLearnTurnText(later)).toBe(later);
        expect(expandLearnTurnText("Save the steps below")).toBe("Save the steps below");
        expect(parseSaveRunRequest("")).toBeNull();
    });
});
