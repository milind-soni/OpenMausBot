import { runInNewContext } from "node:vm";
import { Window, type HTMLButtonElement, type HTMLInputElement } from "happy-dom";
import { expect, it } from "vitest";
import { stayCalculator } from "./result-template";

it("runs offline, recomputes ties and totals, and stops ranking incomplete or mismatched quotes", async () => {
  const window = new Window();
  const { document } = window;
  try {
    document.write(stayCalculator());
    runInNewContext(document.querySelector("script")!.textContent, { document });
    const output = () => document.querySelector("output")!.textContent;
    const click = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!.click();
    const change = (selector: string, value: string) => {
      const field = document.querySelector<HTMLInputElement>(selector)!;
      field.value = value;
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    expect(output()).toMatch(/Complete/);
    click("example");
    expect(output()).toMatch(/Casa Azul.*15,000/);
    const fee = "section:last-of-type label:last-child input";
    change("#guests", "7");
    expect(document.querySelector(".totals")?.textContent).toMatch(/5 × .*2,142.86.*2 × .*2,142.85/);
    change(fee, "3000");
    expect(output()).toMatch(/Tied.*Palm House/);
    change(fee, "");
    expect(output()).toMatch(/Complete/);
    expect(document.querySelector(".totals:not([hidden])")).toBeNull();
    change(fee, "0");
    expect(output()).toMatch(/Palm House.*12,000/);
    change("#departure", "2030-01-03");
    expect(output()).toMatch(/Check/);
    click("blank");
    expect(output()).toMatch(/Complete/);
    expect([...document.querySelectorAll("input")].every((field) => !field.value)).toBe(true);
  } finally {
    await window.happyDOM.close();
  }
});
