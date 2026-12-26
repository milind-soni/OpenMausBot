// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => {
  const account = "0123456789abcdef0123456789abcdef";
  return {
    account,
    api: vi.fn(),
    config: {
      helpers: { own: { workersAi: false }, workersAiAccountId: account },
    } as Record<string, unknown>,
  };
});
const ACCOUNT = fixture.account;

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: vi.fn() }),
}));

const { WorkersAiKeyCard } = await import("./WorkersAiKeyCard");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  fixture.config = { helpers: { own: { workersAi: false }, workersAiAccountId: ACCOUNT } };
  fixture.api.mockReset();
  fixture.api.mockResolvedValue({ helpers: { own: { workersAi: true }, workersAiAccountId: ACCOUNT } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(createElement(WorkersAiKeyCard, { failureText: (result) => result.reason })));
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(input: HTMLInputElement, init: KeyboardEventInit) {
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
}

function tokenPuts() {
  return fixture.api.mock.calls.filter((call) => {
    if (call[0] !== "/api/config" || (call[1] as { method?: string } | undefined)?.method !== "PUT") return false;
    const body = JSON.parse((call[1] as { body: string }).body) as { decider?: { workersAiToken?: string } };
    return typeof body.decider?.workersAiToken === "string";
  });
}

const IME = [
  { name: "composition", init: { isComposing: true } },
  { name: "IME key code", init: { keyCode: 229 } },
];

describe("saving a Workers AI token with an input method", () => {
  it.each(IME)("does not save on the Enter that belongs to the $name", async ({ init }) => {
    await render();
    const input = host.querySelector<HTMLInputElement>('[data-testid="workers-ai-token"]')!;
    type(input, "sk-half");
    press(input, { key: "Enter", ...init });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tokenPuts()).toHaveLength(0);
    expect(input.value).toBe("sk-half");
  });

  it("still saves on a plain Enter", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>('[data-testid="workers-ai-token"]')!;
    type(input, "sk-half");
    press(input, { key: "Enter" });
    await vi.waitFor(() => expect(tokenPuts()).toHaveLength(1));
    expect(JSON.parse((tokenPuts()[0][1] as { body: string }).body)).toEqual({ decider: { workersAiToken: "sk-half" } });
  });
});
