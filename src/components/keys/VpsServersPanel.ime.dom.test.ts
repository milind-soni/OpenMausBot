// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: unknown }> }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return { vps: { sshAlias: "my-vps", servers: [] } };
  }),
  useStore: () => ({
    state: { config: { vps: { sshAlias: "", servers: [] } } },
    dispatch: vi.fn(),
  }),
}));

const { VpsConnection } = await import("./VpsServersPanel");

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

describe("VpsServersPanel IME composition guard", () => {
  it("ignores Enter during IME composition on the default VPS input and submits on real Enter", async () => {
    await act(async () => {
      root.render(createElement(VpsConnection));
    });

    const defaultInput = host.querySelector<HTMLInputElement>("[data-key-input]")!;
    await act(async () => {
      setInputValue(defaultInput, "tokyo-vps");
    });

    for (const ev of [
      enterKeyEvent({ isComposing: true }),
      enterKeyEvent({ keyCode: 229 }),
    ]) {
      await act(async () => { defaultInput.dispatchEvent(ev); });
    }
    expect(server.calls).toEqual([]);

    await act(async () => { defaultInput.dispatchEvent(enterKeyEvent()); });
    expect(server.calls).toEqual([{
      path: "/api/config",
      body: { vps: { sshAlias: "tokyo-vps" } },
    }]);
  });

  it("ignores Enter during IME composition on the named server name and alias inputs, then submits on real Enter", async () => {
    await act(async () => {
      root.render(createElement(VpsConnection));
    });

    const [nameInput, aliasInput] = [...host.querySelectorAll<HTMLInputElement>('[data-vps-add] input[type="text"]')];
    await act(async () => {
      setInputValue(nameInput!, "Tokyo Lab");
      setInputValue(aliasInput!, "tokyo-lab");
    });

    for (const input of [nameInput!, aliasInput!]) {
      for (const ev of [
        enterKeyEvent({ isComposing: true }),
        enterKeyEvent({ keyCode: 229 }),
      ]) {
        await act(async () => { input.dispatchEvent(ev); });
      }
    }
    expect(server.calls).toEqual([]);

    await act(async () => { aliasInput!.dispatchEvent(enterKeyEvent()); });
    expect(server.calls).toEqual([{
      path: "/api/config",
      body: { vpsServers: [{ name: "Tokyo Lab", sshAlias: "tokyo-lab" }] },
    }]);
  });
});
