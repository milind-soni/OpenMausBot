import {it,expect} from "vitest";
import {mandatoryRules} from "./skill-rules.ts";

it("extracts mandatory bullets from an authorized skill without examples or surrounding prose",()=>{
  expect(mandatoryRules('## Must-list\n- Never use "keep"\n* Never use "ask"\n## Examples\n- Never use "downrank"')).toEqual(['Never use "keep"','Never use "ask"']);
  expect(mandatoryRules(null)).toEqual([]);
});
