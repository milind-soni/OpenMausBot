import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { phoneHalfProblem, phonesSection } from "./check-phone-half.mjs";

const TEMPLATE = readFileSync(new URL("../.github/pull_request_template.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const body = (answer: string) => TEMPLATE.replace(/(## Phones\n\n<!--[\s\S]*?-->)/, `$1\n${answer}`);

describe("the Phones section check", () => {
  it("leaves a PR alone when it changes nothing phones see", () => {
    expect(phoneHalfProblem(TEMPLATE, ["docs/ci.md", "server/cloud-power.ts", "electron/main.mjs"])).toBeNull();
  });

  it("fails the untouched template when a phone-facing path changed, and says what to write", () => {
    const problem = phoneHalfProblem(TEMPLATE, ["server/routes/status.ts"]);
    expect(problem).toContain("This PR changes server/routes/status.ts");
    expect(problem).toContain("Not needed: <why phones don't need this>");
    expect(phoneHalfProblem(null, ["packages/phone-protocol/src/index.ts"])).not.toBeNull();
    expect(phoneHalfProblem("## What changed\nstuff", ["companion/src/routes.ts"])).not.toBeNull();
  });

  it("takes a link, a follow-up or a reason", () => {
    for (const answer of [
      "Phone PR: https://github.com/SupaMaus/mausbot-mobile/pull/470",
      "Follow-up: plan usage card on phones, tracked in mausbot-mobile#471",
      "Not needed: desktop window layout only",
    ]) expect(phoneHalfProblem(body(answer), ["src/App.tsx"]), answer).toBeNull();
  });

  it("refuses a bare n/a", () => {
    expect(phoneHalfProblem(body("n/a"), ["src/App.tsx"])).toContain('"n/a" alone is not enough');
  });

  it("reads only the Phones section, without the template's comment", () => {
    expect(phonesSection("## Phones\n<!-- hint -->\nNot needed: copy only\n\n## Checklist\n- [ ] x")).toBe("Not needed: copy only");
    expect(phonesSection("## Phones\r\n\r\n## Checklist\r\n- [x] typecheck")).toBe("");
  });
});
