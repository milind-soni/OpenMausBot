// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { STANDING_HEADING } from "../../../shared/standing-rules";
import { RoutineStandingRules } from "./RoutineStandingRules";

it("shows the rules at the end of the instructions as a list, and edits, removes and adds them in that text", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let text = `Check the orders page.\n\n${STANDING_HEADING}\n- Always attach the sheet\n- Never post before 9`;
  function Form() {
    const [value, setValue] = useState(text);
    text = value;
    return createElement(RoutineStandingRules, { value, onChange: setValue });
  }
  const inputs = () => Array.from(host.querySelectorAll("input"));
  const type = (input: HTMLInputElement, value: string) => flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    flushSync(() => root.render(createElement(Form)));
    expect(inputs().map((input) => input.value)).toEqual(["Always attach the sheet", "Never post before 9", ""]);

    type(inputs()[1]!, "Never post before 10 ");
    expect(inputs()[1]!.value).toBe("Never post before 10 ");
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove rule 1"]')!.click());
    expect(text).toBe(`Check the orders page.\n\n${STANDING_HEADING}\n- Never post before 10 `);

    type(inputs()[1]!, " Reply in Hindi ");
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-label="Add a rule"]')!.click());
    expect(text).toBe(`Check the orders page.\n\n${STANDING_HEADING}\n- Never post before 10 \n- Reply in Hindi`);
    expect(inputs().at(-1)!.value).toBe("");

    type(inputs()[2]!, "Keep this rule");
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-label="Add a rule"]')!.click());
    flushSync(() => inputs()[0]!.focus());
    type(inputs()[0]!, "");
    const remove = host.querySelector<HTMLButtonElement>('button[aria-label="Remove rule 2"]')!;
    flushSync(() => remove.focus());
    flushSync(() => remove.click());
    flushSync(() => remove.blur());
    expect(inputs().map((input) => input.value)).toEqual(["Keep this rule", ""]);
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove rule 1"]')!.click());
    expect(text).toBe("Check the orders page.");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
