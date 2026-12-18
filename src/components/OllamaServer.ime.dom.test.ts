// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string) => {
    server.calls.push(path);
    return { status: { state: "not-running", url: "http://127.0.0.1:11434", models: [] } };
  }),
  useStore: () => ({
    state: { instances: [], config: {} },
    dispatch: vi.fn(),
    refreshInstances: vi.fn(),
    refreshModels: vi.fn(),
  }),
}));

const { OllamaServer } = await import("./OllamaServer");

let host: HTMLDivElement;
let root: Root;

function enterKeyEvent(opts: { isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  return ev;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  server.calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("OllamaServer IME composition guard", () => {
  it("ignores Enter during IME composition on the Ollama address field and checks on real Enter", async () => {
    await act(async () => {
      root.render(createElement(OllamaServer, { visible: true }));
    });
    expect(server.calls).toEqual(["/api/instances/ollama"]);
    server.calls.length = 0;

    const input = host.querySelector<HTMLInputElement>('input[type="url"]')!;
    await act(async () => {
      setInputValue(input, "http://127.0.0.1:11434");
    });

    for (const ev of [
      enterKeyEvent({ isComposing: true }),
      enterKeyEvent({ keyCode: 229 }),
    ]) {
      await act(async () => { input.dispatchEvent(ev); });
    }
    expect(server.calls).toEqual([]);

    await act(async () => { input.dispatchEvent(enterKeyEvent()); });
    expect(server.calls).toEqual(["/api/instances/ollama?url=http%3A%2F%2F127.0.0.1%3A11434"]);
  });
});
