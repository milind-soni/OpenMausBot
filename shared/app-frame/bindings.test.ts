import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { APP_BINDINGS_SOURCE, boundRuns } from "./bindings.ts";

const windows: Window[] = [];
afterEach(async () => { for (const window of windows.splice(0)) await window.happyDOM.close(); });

type Answer = { result?: unknown; checked: boolean };

function page(body: string) {
  const window = new Window();
  windows.push(window);
  window.document.body.innerHTML = body;
  const waiting: Array<{ answer(value: Answer): Promise<void>; fail(message: string): Promise<void> }> = [];
  const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  const run = vi.fn((_name: string, _args: Record<string, unknown>, _field?: string) => new Promise<Answer>((resolve, reject) => {
    waiting.push({ answer: (value) => { resolve(value); return settle(); }, fail: (message) => { reject(new Error(message)); return settle(); } });
  }));
  (new Function(`return (${APP_BINDINGS_SOURCE})`)() as (...given: unknown[]) => void)(window, window.document, run);
  const at = (selector: string) => window.document.querySelector(selector) as unknown as HTMLInputElement;
  const change = (selector: string, value: string) => { at(selector).value = value; at(selector).dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event); };
  return { window, run, waiting, at, change };
}

describe("controls bound to workflows", () => {
  it("runs the button's workflow with its fields, and says how it went where the page asks", async () => {
    const { run, waiting, at } = page(`<input name="w" type="number" value="4"><input id="h" type="range" value="5"><input name="lit" type="checkbox" checked>
      <button data-run="draw-room" data-with="w, h lit" data-args='{"unit":"m"}' data-into="#note" data-done="{area} m²">Draw</button><p id="note"></p>`);
    at("button").click();
    expect(run).toHaveBeenCalledWith("draw-room", { unit: "m", w: 4, h: 5, lit: true }, undefined);
    expect(at("#note").textContent).toBe("Working…");
    expect(at("button").getAttribute("aria-busy")).toBe("true");
    at("button").click();
    expect(run).toHaveBeenCalledTimes(1);
    await waiting[0]!.answer({ result: { area: 20 }, checked: true });
    expect(at("#note").textContent).toBe("20 m²");
    expect(at("#note").dataset.state).toBe("done");
    expect(at("button").hasAttribute("aria-busy")).toBe(false);
  });

  it("never shows a run nothing confirmed, or one that failed, as done", async () => {
    const { waiting, at, window } = page('<button data-run="save" data-into="#note">Save</button><p id="note"></p>');
    const states: string[] = [];
    window.document.addEventListener("mausbot:run", (event) => states.push((event as unknown as CustomEvent).detail.state));
    at("button").click();
    await waiting[0]!.answer({ checked: false });
    expect(at("#note").textContent).toBe("Done (not confirmed)");
    at("button").click();
    await waiting[1]!.fail("Studio Mac is offline.");
    expect(at("#note").textContent).toBe("Studio Mac is offline.");
    expect(states).toEqual(["working", "unchecked", "working", "failed"]);
  });

  it("says a failure on the control when the page gives it nowhere else", async () => {
    const { waiting, at } = page('<button data-run="save">Save</button>');
    at("button").click();
    await waiting[0]!.fail("It moved.");
    expect(at("button").title).toBe("It moved.");
  });

  it("sends every change of a field as that field's, and shows only the newest", async () => {
    const { run, waiting, at, change } = page('<input name="sun" type="range" min="0" max="100" value="1" data-run="set-light">');
    change("input", "20");
    change("input", "40");
    change("input", "60");
    expect(run.mock.calls.map(([, args]) => args)).toEqual([{ sun: 20 }, { sun: 40 }, { sun: 60 }]);
    expect(new Set(run.mock.calls.map(([, , field]) => field)).size).toBe(1);
    await waiting[0]!.answer({ checked: true });
    await waiting[1]!.fail("A newer value took its place.");
    expect(at("input").dataset.state).toBe("working");
    await waiting[2]!.answer({ checked: true });
    expect(at("input").dataset.state).toBe("done");
  });

  it("sends a whole form on submit, not on a click inside it", () => {
    const { run, at, window } = page('<form data-run="add-row"><input name="item" value="Paint"><input type="radio" name="kind" value="a"><input type="radio" name="kind" value="b" checked><button>Add</button></form>');
    at("input").click();
    expect(run).not.toHaveBeenCalled();
    at("form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
    expect(run).toHaveBeenCalledWith("add-row", { item: "Paint", kind: "b" }, undefined);
  });

  it("does not run without a field it needs, with one the browser calls invalid, or when the page took the click itself", () => {
    const { run, at } = page('<button id="a" data-run="x" data-with="gone" data-into="#note"></button><input name="n" type="number" required><button id="b" data-run="x" data-with="n"></button><button id="c" data-run="x"></button><p id="note"></p>');
    at("#a").click();
    expect(at("#note").textContent).toContain("needs a field called gone");
    at("#b").click();
    at("#c").addEventListener("click", (event) => event.preventDefault());
    at("#c").click();
    expect(run).not.toHaveBeenCalled();
  });

  it("works for a control added later", () => {
    const { run, window, at } = page("");
    window.document.body.innerHTML = '<div data-run="spin"><span>Spin</span></div>';
    at("span").click();
    expect(run).toHaveBeenCalledWith("spin", {}, undefined);
  });

  it("reads the workflows a page's markup binds", () => {
    expect(boundRuns(`<b data-run="draw-room"></b><i data-run='spin'></i><a data-run="draw-room"></a><u data-run="\${x}"></u><s data-runner="no"></s>`)).toEqual(["draw-room", "spin"]);
    expect(boundRuns(`<b data-run=draw-room>Draw</b><i DATA-RUN="spin"></i><u data-run="Bad Name"></u>`)).toEqual(["draw-room", "spin"]);
  });
});
