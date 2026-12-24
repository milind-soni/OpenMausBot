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
    return {
      vps: {
        sshAlias: "eu-box",
        servers: [{ sshAlias: "eu-box", name: "EU Box", memoryGb: 8, cpus: 4 }],
      },
    };
  }),
  useStore: () => ({
    state: {
      config: {
        vps: {
          sshAlias: "default-box",
          servers: [{ sshAlias: "eu-box", name: "EU Box", memoryGb: 8, cpus: 4 }],
        },
      },
    },
    dispatch: vi.fn(),
  }),
}));

const { VpsServerEditor } = await import("./VpsServerEditor");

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

describe("VpsServerEditor IME composition guard", () => {
  it("ignores Enter during IME composition on both the server name and limit inputs, then submits on real Enter", async () => {
    await act(async () => {
      root.render(createElement(VpsServerEditor, { alias: "eu-box" }));
    });

    const inputs = [...host.querySelectorAll<HTMLInputElement>("input")];
    const nameInput = inputs.find((el) => el.type === "text")!;
    const memoryInput = inputs.find((el) => el.type === "number")!;

    await act(async () => {
      setInputValue(nameInput, "Tokyo Box");
    });

    for (const ev of [
      enterKeyEvent({ isComposing: true }),
      enterKeyEvent({ keyCode: 229 }),
    ]) {
      await act(async () => { nameInput.dispatchEvent(ev); });
    }
    expect(server.calls).toEqual([]);

    await act(async () => {
      setInputValue(memoryInput, "16");
    });

    for (const ev of [
      enterKeyEvent({ isComposing: true }),
      enterKeyEvent({ keyCode: 229 }),
    ]) {
      await act(async () => { memoryInput.dispatchEvent(ev); });
    }
    expect(server.calls).toEqual([]);

    await act(async () => { memoryInput.dispatchEvent(enterKeyEvent()); });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]).toEqual({
      path: "/api/config",
      body: {
        vpsServers: [{ name: "Tokyo Box", sshAlias: "eu-box", memoryGb: 16, cpus: 4 }],
      },
    });
  });
});
